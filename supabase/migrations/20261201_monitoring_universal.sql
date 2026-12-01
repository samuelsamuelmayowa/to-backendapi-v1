-- Review and apply after 20261126; never run automatically. Existing RLS and retention remain in force.
begin;
set local lock_timeout='5s';
alter table public.monitoring_spans
 add column db_namespace text check(db_namespace is null or db_namespace ~ '^[A-Za-z_][A-Za-z0-9_.-]{0,62}$'),
 add column db_collection text check(db_collection is null or db_collection ~ '^[A-Za-z_][A-Za-z0-9_.-]{0,62}$'),
 add column db_layer text check(db_layer in ('logical','physical')),
 add column operation_status text check(operation_status in ('ok','error','unknown')),
 drop constraint monitoring_spans_kind_check,
 add constraint monitoring_spans_kind_check check(span_kind in ('SERVER','CLIENT','INTERNAL')),
 drop constraint monitoring_spans_dependency_check,
 add constraint monitoring_spans_dependency_check check (
    (http_method is not null and db_system is null and db_operation is null)
    or (span_kind in ('CLIENT','INTERNAL') and http_method is null and http_route is null and http_status is null
      and db_system is not null and db_operation is not null
      and db_system in ('mysql','postgresql','sqlite','redis','mongodb','mariadb')
      and db_operation in ('SELECT','INSERT','UPDATE','DELETE','CREATE','ALTER','DROP','BEGIN','COMMIT','ROLLBACK','GET','SET','DEL','FIND','FINDONE','AGGREGATE','COUNT','PING','EXECUTE','query')));
create or replace function public.monitoring_ingest_spans_v2(p_key_hash text,p_spans jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_key public.monitoring_project_keys%rowtype;
  v_stored integer;
  v_count integer;
  v_now timestamptz;
begin
  if pg_catalog.jsonb_typeof(p_spans) is distinct from 'array' then
    raise exception using errcode='22023',message='Expected span array';
  end if;
  if pg_catalog.jsonb_array_length(p_spans)>100 or pg_catalog.octet_length(p_spans::text)>262144 then
    raise exception using errcode='22023',message='Span batch exceeds limits';
  end if;
  if exists (select 1 from pg_catalog.jsonb_to_recordset(p_spans) as x(started_at timestamptz,span_name text)
    where x.span_name is null or x.started_at < pg_catalog.clock_timestamp()-interval '7 days'
      or x.started_at > pg_catalog.clock_timestamp()+interval '5 minutes') then
    raise exception using errcode='22023',message='Invalid advanced span';
  end if;
  -- Serialize with revocation; a key revoked before this lock is rejected.
  -- Empty/malformed hashes cannot match a key. Never use a client project ID.
  select k.* into v_key from public.monitoring_project_keys k
    where k.key_hash=p_key_hash and k.revoked_at is null for update;
  if not found then return pg_catalog.jsonb_build_object('error','invalid_key'); end if;
  -- All keys for a project serialize quota and timestamp updates together.
  perform 1 from public.monitoring_projects p where p.id=v_key.project_id for update;
  if not found then return pg_catalog.jsonb_build_object('error','invalid_key'); end if;
  -- Capture wall-clock time AFTER lock waits (not transaction start time).
  v_now:=pg_catalog.clock_timestamp();
  begin
    insert into public.monitoring_spans(project_id,received_at,started_at,service_name,trace_id,span_id,
      http_method,http_route,http_status,duration_ms,span_error,parent_span_id,span_kind,span_name,environment,service_version,db_system,db_operation,error_type,db_namespace,db_collection,db_layer,operation_status)
    select v_key.project_id,v_now,x.started_at,x.service_name,pg_catalog.lower(x.trace_id),pg_catalog.lower(x.span_id),
      x.http_method,x.http_route,x.http_status,x.duration_ms,coalesce(x.span_error,false),x.parent_span_id,x.span_kind,x.span_name,x.environment,x.service_version,x.db_system,x.db_operation,x.error_type,x.db_namespace,x.db_collection,x.db_layer,x.operation_status
    from pg_catalog.jsonb_to_recordset(p_spans) as x(started_at timestamptz,service_name text,trace_id text,
      span_id text,http_method text,http_route text,http_status integer,duration_ms numeric,span_error boolean,parent_span_id text,span_kind text,span_name text,environment text,service_version text,db_system text,db_operation text,error_type text,db_namespace text,db_collection text,db_layer text,operation_status text)
    on conflict(project_id,trace_id,span_id) do nothing;
    get diagnostics v_stored=row_count;
    if v_stored>0 then
      insert into public.monitoring_ingest_buckets as b(project_id,bucket_start,span_count)
        values(v_key.project_id,pg_catalog.date_trunc('minute',v_now),v_stored)
      on conflict(project_id,bucket_start) do update set span_count=b.span_count+excluded.span_count
        where b.span_count+excluded.span_count<=600
      returning span_count into v_count;
      if v_count is null then
        raise exception using errcode='P0001',message='monitoring_quota_exceeded';
      end if;
      update public.monitoring_projects set last_received_at=greatest(last_received_at,v_now) where id=v_key.project_id;
    end if;
    update public.monitoring_project_keys set last_used_at=v_now where id=v_key.id;
  exception when sqlstate 'P0001' then
    -- The subtransaction rolls back ALL span/quota/timestamp writes on failure.
    if sqlerrm='monitoring_quota_exceeded' then
      return pg_catalog.jsonb_build_object('error','quota_exceeded');
    end if;
    raise;
  end;
  return pg_catalog.jsonb_build_object('stored',v_stored);
end;
$$;


commit;
