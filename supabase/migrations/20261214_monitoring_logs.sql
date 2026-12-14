-- Phase 2B.1 local candidate. Existing trace tables and RPCs are unchanged.
begin;
set local lock_timeout = '5s';

create table public.monitoring_log_settings (
  project_id uuid primary key references public.monitoring_projects(id) on delete cascade,
  ingestion_enabled boolean not null default false,
  allow_messages boolean not null default false,
  message_allowlist text[] not null default array[]::text[] check (cardinality(message_allowlist) <= 50),
  retention_days integer not null default 7 check (retention_days between 1 and 7),
  minute_start timestamptz,
  minute_records integer not null default 0 check (minute_records between 0 and 600)
);

create table public.monitoring_logs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.monitoring_projects(id) on delete cascade,
  delivery_key text not null check (delivery_key ~ '^[a-f0-9]{64}$'),
  received_at timestamptz not null,
  expires_at timestamptz not null,
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  observed_at timestamptz check (isfinite(observed_at)),
  service_name text not null check (service_name ~ '^[A-Za-z][A-Za-z0-9_.-]{0,99}$'),
  environment text check (environment in ('development','staging','production','test')),
  service_version text check (service_version ~ '^[0-9]{1,5}[.][0-9]{1,5}[.][0-9]{1,5}$'),
  severity_number integer not null check (severity_number between 0 and 24),
  severity text generated always as ((array['UNKNOWN','TRACE','DEBUG','INFO','WARN','ERROR','FATAL'])[1 + (severity_number + 3) / 4]) stored,
  event_code text not null check (event_code ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  error_type text check (error_type in ('Error','TypeError','RangeError','TimeoutError','AbortError','ValidationError')),
  message text check (octet_length(message) <= 512 and message !~ '[[:cntrl:]]'),
  -- Receiver-approved fields only; an unexpected key fails the whole batch closed.
  attributes jsonb not null default '{}'::jsonb check (
    jsonb_typeof(attributes)='object' and octet_length(attributes::text) <= 512
    and attributes - array['route','method','status','duration_ms','attempt','job'] = '{}'::jsonb),
  trace_id text check (trace_id ~ '^[a-f0-9]{32}$' and trace_id <> repeat('0',32)),
  span_id text check (span_id is null or (trace_id is not null and span_id ~ '^[a-f0-9]{16}$' and span_id <> repeat('0',16))),
  unique(project_id, delivery_key)
);

create index monitoring_logs_history_idx on public.monitoring_logs(project_id, occurred_at desc, id desc);
create index monitoring_logs_trace_idx on public.monitoring_logs(project_id, trace_id, occurred_at desc, id desc) where trace_id is not null;
create index monitoring_logs_expiration_idx on public.monitoring_logs(expires_at, id);

alter table public.monitoring_log_settings enable row level security;
alter table public.monitoring_logs enable row level security;
revoke all on public.monitoring_log_settings, public.monitoring_logs from public, anon, authenticated, service_role;

create function public.monitoring_ingest_logs_v1(p_key_hash text, p_logs jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '8s'
as $$
declare
  v_project uuid;
  v_settings public.monitoring_log_settings%rowtype;
  v_now timestamptz;
  v_minute timestamptz;
  v_input integer;
  v_stored integer;
  v_count bigint;
  v_bytes bigint;
begin
  if jsonb_typeof(p_logs) is distinct from 'array' then
    raise exception using errcode='22023', message='Expected log array';
  end if;
  v_input := jsonb_array_length(p_logs);
  if v_input > 100 or octet_length(p_logs::text) > 262144 then
    raise exception using errcode='22023', message='Log batch exceeds limits';
  end if;

  -- Use a separate settings lock for the log budget. Existing trace budget is independent.
  select k.project_id into v_project from public.monitoring_project_keys k
    where k.key_hash = p_key_hash and k.revoked_at is null for share;
  if not found then return jsonb_build_object('error','invalid_key'); end if;
  select s.* into v_settings from public.monitoring_log_settings s
    where s.project_id = v_project and s.ingestion_enabled for update;
  if not found then return jsonb_build_object('error','logs_disabled'); end if;
  v_now := clock_timestamp();
  v_minute := date_trunc('minute',v_now);
  if v_settings.minute_start = v_minute and v_settings.minute_records + v_input > 600 then
    return jsonb_build_object('error','rate_exceeded');
  end if;
  if exists (select 1 from jsonb_to_recordset(p_logs) as x(occurred_at timestamptz, observed_at timestamptz)
    where x.occurred_at is null or x.occurred_at not between v_now - interval '7 days' and v_now + interval '5 minutes'
       or (x.observed_at is not null and x.observed_at not between v_now - interval '7 days' and v_now + interval '5 minutes')) then
    raise exception using errcode='22023', message='Invalid log timestamp';
  end if;

  update public.monitoring_log_settings set minute_start=v_minute,
    minute_records=(case when v_settings.minute_start=v_minute then v_settings.minute_records else 0 end)+v_input
    where project_id=v_project;

  begin
    insert into public.monitoring_logs(project_id,delivery_key,received_at,expires_at,occurred_at,observed_at,
        service_name,environment,service_version,severity_number,event_code,error_type,message,attributes,trace_id,span_id)
    select v_project,x.delivery_key,v_now,v_now+make_interval(days=>v_settings.retention_days),x.occurred_at,x.observed_at,
        x.service_name,x.environment,x.service_version,x.severity_number,x.event_code,x.error_type,
        case when v_settings.allow_messages and x.message = any(v_settings.message_allowlist) then x.message end,
        coalesce(x.attributes,'{}'::jsonb),x.trace_id,x.span_id
    from jsonb_to_recordset(p_logs) as x(delivery_key text,occurred_at timestamptz,observed_at timestamptz,
        service_name text,environment text,service_version text,severity_number integer,event_code text,error_type text,
        message text,attributes jsonb,trace_id text,span_id text)
    on conflict(project_id,delivery_key) do nothing;
    get diagnostics v_stored = row_count;
    if v_stored > 0 then
      select count(*), coalesce(sum(octet_length(to_jsonb(l)::text)),0) into v_count,v_bytes
        from public.monitoring_logs l where l.project_id=v_project;
      if v_count > 30000 or v_bytes > 16777216 then
        raise exception using errcode='P0001', message='monitoring_log_storage_limit';
      end if;
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm='monitoring_log_storage_limit' then return jsonb_build_object('error','storage_exceeded'); end if;
    raise;
  end;
  return jsonb_build_object('stored',v_stored,'duplicates',v_input-v_stored);
end;
$$;

create function public.monitoring_search_logs_v1(
  p_project_id uuid, p_owner text, p_filters jsonb, p_limit integer, p_cursor jsonb
)
returns jsonb language plpgsql stable security definer set search_path = '' set statement_timeout = '8s'
as $$
declare
  v_start timestamptz := (p_filters->>'start')::timestamptz;
  v_end timestamptz := (p_filters->>'end')::timestamptz;
  v_limit integer := least(greatest(coalesce(p_limit,50),1),100);
  v_bucket text;
  v_result jsonb;
begin
  if not exists(select 1 from public.monitoring_projects p where p.id=p_project_id and p.owner_user_id=p_owner) then
    return jsonb_build_object('error','not_found');
  end if;
  if v_start is null or v_end is null or v_start >= v_end or v_end-v_start > interval '7 days'
    or v_start < statement_timestamp()-interval '7 days 11 minutes' or v_end > statement_timestamp()+interval '1 minute' then
    raise exception using errcode='22023', message='Invalid log time window';
  end if;
  v_bucket := case when v_end-v_start <= interval '1 hour' then 'minute'
                   when v_end-v_start <= interval '24 hours' then 'hour' else 'day' end;
  with available as materialized (
    select l.id,l.occurred_at,l.received_at,l.observed_at,l.service_name,l.environment,l.service_version,
      l.severity_number,l.severity,l.event_code,l.error_type,l.message,l.attributes,l.trace_id,l.span_id
    from public.monitoring_logs l
    where l.project_id=p_project_id and l.expires_at > statement_timestamp()
      and l.occurred_at between v_start and v_end and l.received_at <= v_end
  ), matched as materialized (
    select * from available l where
      (p_filters->>'service' is null or l.service_name=p_filters->>'service')
      and (p_filters->>'environment' is null or l.environment=p_filters->>'environment')
      and (p_filters->>'version' is null or l.service_version=p_filters->>'version')
      and (p_filters->>'severity' is null or l.severity=p_filters->>'severity')
      and (p_filters->>'trace_id' is null or l.trace_id=p_filters->>'trace_id')
      and (p_filters->>'event_code' is null or l.event_code=p_filters->>'event_code')
      and (p_filters->>'error_type' is null or l.error_type=p_filters->>'error_type')
      and not exists (
        select 1 from jsonb_array_elements_text(coalesce(p_filters->'terms','[]'::jsonb)) term
        where strpos(lower(concat_ws(' ',l.message,l.event_code,l.error_type,l.service_name,l.attributes->>'route',l.attributes->>'job')),lower(term))=0
      )
  ), candidate as (
    select * from matched l
    where p_cursor is null or (l.occurred_at,l.id)<((p_cursor->>'at')::timestamptz,(p_cursor->>'id')::uuid)
    order by l.occurred_at desc,l.id desc limit v_limit+1
  ), page as (
    select * from candidate order by occurred_at desc,id desc limit v_limit
  )
  select jsonb_build_object(
    'retention_days',coalesce((select s.retention_days from public.monitoring_log_settings s where s.project_id=p_project_id),7),
    'configured',coalesce((select s.ingestion_enabled from public.monitoring_log_settings s where s.project_id=p_project_id),false),
    'latest_received_at',(select max(received_at) from public.monitoring_logs l where l.project_id=p_project_id and l.expires_at > statement_timestamp()),
    'available',(select count(*) from available),
    'storage',(select jsonb_build_object('retained_rows',count(*),'projected_bytes',
      coalesce(sum(octet_length(to_jsonb(l)::text)),0),'row_limit',30000,'byte_limit',16777216)
      from public.monitoring_logs l where l.project_id=p_project_id),
    'summary',(select jsonb_build_object('total',count(*),'warnings',count(*) filter(where severity='WARN'),
      'errors',count(*) filter(where severity_number>=17),'unknown',count(*) filter(where severity_number=0)) from matched),
    'bucket',v_bucket,
    'trends',coalesce((select jsonb_agg(to_jsonb(t) order by t.at) from (
      select date_trunc(v_bucket,occurred_at,'UTC') at,count(*) count from matched group by 1
    ) t),'[]'::jsonb),
    'services',coalesce((select jsonb_agg(to_jsonb(s) order by s.count desc,s.service_name) from (
      select service_name,count(*) count from matched group by 1 order by 2 desc,1 limit 5
    ) s),'[]'::jsonb),
    'rows',coalesce((select jsonb_agg(to_jsonb(r) order by r.occurred_at desc,r.id desc) from page r),'[]'::jsonb),
    'next_cursor',case when (select count(*) from candidate)>v_limit
      then (select jsonb_build_object('at',occurred_at,'id',id) from page order by occurred_at,id limit 1) end
  ) into v_result;
  return v_result;
end;
$$;

-- Owner-controlled switch. Message collection stays an administrator decision.
-- Null arguments read the current settings without changing them.
create function public.monitoring_log_settings_v1(
  p_project_id uuid, p_owner text, p_enabled boolean default null, p_retention_days integer default null
)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '8s'
as $$
declare v_settings public.monitoring_log_settings%rowtype;
begin
  if not exists(select 1 from public.monitoring_projects p where p.id=p_project_id and p.owner_user_id=p_owner) then
    return jsonb_build_object('error','not_found');
  end if;
  if p_enabled is not null or p_retention_days is not null then
    insert into public.monitoring_log_settings as s(project_id,ingestion_enabled,retention_days)
      values(p_project_id,coalesce(p_enabled,false),coalesce(p_retention_days,7))
    on conflict(project_id) do update set ingestion_enabled=coalesce(p_enabled,s.ingestion_enabled),
      retention_days=coalesce(p_retention_days,s.retention_days);
    -- A shorter period applies to stored logs too; a longer one never revives them.
    if p_retention_days is not null then
      update public.monitoring_logs l set expires_at=l.received_at+make_interval(days=>p_retention_days)
        where l.project_id=p_project_id and l.expires_at>l.received_at+make_interval(days=>p_retention_days);
    end if;
  end if;
  select * into v_settings from public.monitoring_log_settings s where s.project_id=p_project_id;
  return jsonb_build_object('ingestion_enabled',coalesce(v_settings.ingestion_enabled,false),
    'retention_days',coalesce(v_settings.retention_days,7),'messages_allowed',coalesce(v_settings.allow_messages,false));
end;
$$;

create function public.monitoring_prune_logs_v1()
returns integer language sql security definer set search_path = '' set statement_timeout = '8s'
as $$
  with expired as (
    select id from public.monitoring_logs where expires_at<=statement_timestamp()
      order by expires_at,id limit 10000 for update skip locked
  ), removed as (
    delete from public.monitoring_logs l using expired where l.id=expired.id returning l.id
  )
  select count(*)::integer from removed;
$$;

revoke all on function public.monitoring_ingest_logs_v1(text,jsonb),
  public.monitoring_search_logs_v1(uuid,text,jsonb,integer,jsonb),
  public.monitoring_log_settings_v1(uuid,text,boolean,integer),
  public.monitoring_prune_logs_v1() from public,anon,authenticated,service_role;
grant execute on function public.monitoring_ingest_logs_v1(text,jsonb),
  public.monitoring_search_logs_v1(uuid,text,jsonb,integer,jsonb),
  public.monitoring_log_settings_v1(uuid,text,boolean,integer),
  public.monitoring_prune_logs_v1() to service_role;
commit;
