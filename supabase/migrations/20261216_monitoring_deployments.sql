-- NEW LOCAL CANDIDATE. Requires 20261124 and 20261206. Administrator approval is
-- required before production. Additive: no telemetry, key or Analytics table changes.
-- Enable MONITORING_DEPLOYMENTS_ENABLED only after this migration.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.monitoring_deployments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.monitoring_projects(id) on delete cascade,
  deployment_id text not null check(deployment_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$'),
  service_name text not null check(service_name ~ '^[A-Za-z][A-Za-z0-9_.-]{0,99}$'),
  environment text not null check(environment in ('development','staging','production','test')),
  version text check(version ~ '^\d{1,5}\.\d{1,5}\.\d{1,5}(-[A-Za-z0-9.]{1,20})?$'),
  commit_sha text check(commit_sha ~ '^[0-9a-f]{7,40}$'),
  status text not null check(status in ('started','succeeded','failed','rolled_back')),
  source text not null default 'api' check(source ~ '^[a-z][a-z0-9_-]{0,30}$'),
  started_at timestamptz not null,
  finished_at timestamptz,
  received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(project_id,service_name,environment,deployment_id),
  check(finished_at is null or finished_at>=started_at),
  check((status='started') = (finished_at is null))
);
create index monitoring_deployments_history_idx on public.monitoring_deployments(project_id,started_at desc,id desc);
create index monitoring_deployments_retention_idx on public.monitoring_deployments(started_at);
alter table public.monitoring_deployments enable row level security;
revoke all on public.monitoring_deployments from public,anon,authenticated,service_role;

-- Idempotent recording. The project comes only from the key. Repeating an event
-- changes nothing; a late "started" never reopens a finished deployment.
create function public.monitoring_record_deployment_v1(p_key_hash text, p_event jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '8s'
as $$
declare
  v_project uuid; v_key uuid; v_now timestamptz; v_row public.monitoring_deployments%rowtype;
  v_started timestamptz := (p_event->>'started_at')::timestamptz;
  v_finished timestamptz := (p_event->>'finished_at')::timestamptz;
  v_status text := p_event->>'status';
begin
  select k.project_id,k.id into v_project,v_key from public.monitoring_project_keys k
    where k.key_hash=p_key_hash and k.revoked_at is null for update;
  if not found then return jsonb_build_object('error','invalid_key'); end if;
  perform 1 from public.monitoring_projects p where p.id=v_project for update;
  v_now := clock_timestamp();
  if v_started is null or not isfinite(v_started) or v_started<v_now-interval '90 days' or v_started>v_now+interval '5 minutes'
    or v_finished>v_now+interval '5 minutes' then
    raise exception using errcode='22023',message='Invalid deployment time';
  end if;
  select * into v_row from public.monitoring_deployments d where d.project_id=v_project
    and d.service_name=p_event->>'service' and d.environment=p_event->>'environment' and d.deployment_id=p_event->>'deployment_id';
  if not found then
    if (select count(*) from public.monitoring_deployments d where d.project_id=v_project and d.received_at>v_now-interval '1 hour')>=60
      or (select count(*) from public.monitoring_deployments d where d.project_id=v_project)>=2000 then
      return jsonb_build_object('error','quota_exceeded');
    end if;
    insert into public.monitoring_deployments(project_id,deployment_id,service_name,environment,version,commit_sha,status,source,started_at,finished_at,received_at,updated_at)
      values(v_project,p_event->>'deployment_id',p_event->>'service',p_event->>'environment',p_event->>'version',p_event->>'commit',
        v_status,coalesce(p_event->>'source','api'),v_started,v_finished,v_now,v_now) returning * into v_row;
    update public.monitoring_project_keys set last_used_at=v_now where id=v_key;
    return jsonb_build_object('result','recorded','id',v_row.id);
  end if;
  -- One identifier always means one release.
  if (p_event->>'version' is not null and v_row.version is not null and v_row.version<>p_event->>'version')
    or (p_event->>'commit' is not null and v_row.commit_sha is not null and v_row.commit_sha<>p_event->>'commit') then
    return jsonb_build_object('error','conflict');
  end if;
  if v_status='started' or v_status=v_row.status or (v_row.status<>'started' and v_status<>'rolled_back') then
    return jsonb_build_object('result','unchanged','id',v_row.id);
  end if;
  update public.monitoring_deployments set status=v_status,
    -- A rollback keeps the time the original release finished.
    finished_at=case when v_row.status='started' then greatest(v_finished,v_row.started_at) else v_row.finished_at end,
    version=coalesce(v_row.version,p_event->>'version'),commit_sha=coalesce(v_row.commit_sha,p_event->>'commit'),updated_at=v_now
    where id=v_row.id;
  update public.monitoring_project_keys set last_used_at=v_now where id=v_key;
  return jsonb_build_object('result','updated','id',v_row.id);
end;
$$;

-- Owner-scoped history. An id or an overlap window narrows the same query.
create function public.monitoring_deployments_v1(p_project_id uuid, p_owner text, p_filters jsonb, p_limit integer default 50, p_cursor jsonb default null)
returns jsonb language plpgsql stable security definer set search_path = '' set statement_timeout = '8s'
as $$
declare v_result jsonb;
begin
  if not exists(select 1 from public.monitoring_projects p where p.id=p_project_id and p.owner_user_id=p_owner) then
    return jsonb_build_object('error','not_found');
  end if;
  if p_limit is null or p_limit<1 or p_limit>100 then raise exception using errcode='22023',message='Invalid limit'; end if;
  with eligible as (
    select d.id,d.deployment_id,d.service_name,d.environment,d.version,d.commit_sha,d.status,d.source,d.started_at,d.finished_at,d.updated_at
    from public.monitoring_deployments d where d.project_id=p_project_id and d.started_at>now()-interval '90 days'
      and (not p_filters ? 'id' or d.id=(p_filters->>'id')::uuid)
      and (not p_filters ? 'start' or coalesce(d.finished_at,now())>=(p_filters->>'start')::timestamptz)
      and (not p_filters ? 'end' or d.started_at<=(p_filters->>'end')::timestamptz)
      and (not p_filters ? 'service' or d.service_name=p_filters->>'service')
      and (not p_filters ? 'environment' or d.environment=p_filters->>'environment')
      and (not p_filters ? 'status' or d.status=p_filters->>'status')
  ), page as (
    select * from eligible where p_cursor is null or (started_at,id)<((p_cursor->>'at')::timestamptz,(p_cursor->>'id')::uuid)
    order by started_at desc,id desc limit p_limit+1
  ), shown as (select * from page order by started_at desc,id desc limit p_limit)
  select jsonb_build_object(
    'rows',coalesce((select jsonb_agg(to_jsonb(s) order by s.started_at desc,s.id desc) from shown s),'[]'::jsonb),
    'total',(select count(*) from eligible),
    'available',exists(select 1 from public.monitoring_deployments d where d.project_id=p_project_id and d.started_at>now()-interval '90 days'),
    'next_cursor',case when (select count(*) from page)>p_limit then
      (select jsonb_build_object('at',started_at,'id',id) from shown order by started_at,id limit 1) end) into v_result;
  return v_result;
end;
$$;

create function public.monitoring_prune_deployments_v1()
returns integer language sql security definer set search_path = '' set statement_timeout = '8s'
as $$
  with removed as (delete from public.monitoring_deployments where id in (
    select id from public.monitoring_deployments where started_at<=now()-interval '90 days' order by started_at limit 2000 for update skip locked
  ) returning id) select count(*)::integer from removed;
$$;

revoke all on function public.monitoring_record_deployment_v1(text,jsonb),
  public.monitoring_deployments_v1(uuid,text,jsonb,integer,jsonb),
  public.monitoring_prune_deployments_v1() from public,anon,authenticated,service_role;
grant execute on function public.monitoring_record_deployment_v1(text,jsonb),
  public.monitoring_deployments_v1(uuid,text,jsonb,integer,jsonb),
  public.monitoring_prune_deployments_v1() to service_role;
commit;
