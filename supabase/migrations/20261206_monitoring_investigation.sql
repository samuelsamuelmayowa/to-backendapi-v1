-- Review and apply after 20261126 (20261201 universal metadata is optional).
-- Additive; no telemetry, retention, shared grants, or Analytics tables changed.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
create index monitoring_spans_search_idx on public.monitoring_spans(project_id,started_at desc,id desc);
create index monitoring_spans_service_search_idx on public.monitoring_spans(project_id,service_name,started_at desc,id desc);
create index monitoring_spans_endpoint_search_idx on public.monitoring_spans(project_id,http_route,http_method,started_at desc,id desc) where span_kind='SERVER';

create function public.monitoring_investigate_v1(
  p_project_id uuid,p_owner_user_id text,p_filters jsonb,p_limit integer default 50,
  p_cursor jsonb default null,p_mode text default 'search'
) returns jsonb language plpgsql security invoker set search_path = '' set statement_timeout = '10s'
as $$
declare v_start timestamptz; v_end timestamptz; v_result jsonb;
begin
  if not exists(select 1 from public.monitoring_projects where id=p_project_id and owner_user_id=p_owner_user_id) then
    return pg_catalog.jsonb_build_object('error','not_found');
  end if;
  v_start := (p_filters->>'start')::timestamptz;
  v_end := (p_filters->>'end')::timestamptz;
  if v_start is null or v_end is null or not pg_catalog.isfinite(v_start) or not pg_catalog.isfinite(v_end)
    or v_start>=v_end or v_end-v_start>interval '7 days' or v_start<pg_catalog.clock_timestamp()-interval '7 days 1 minute'
    or v_end>pg_catalog.clock_timestamp()+interval '5 minutes'
    or p_limit is null or p_limit<1 or p_limit>100 or p_mode not in ('search','performance') then
    raise exception using errcode='22023',message='Invalid investigation window or limit';
  end if;
  with eligible as not materialized (
    select s.id,s.received_at,s.started_at,s.service_name,s.trace_id,s.span_id,s.parent_span_id,s.span_kind,s.span_name,
      s.environment,s.service_version,s.http_method,s.http_route,s.http_status,s.duration_ms,s.span_error,s.db_system,s.db_operation,s.error_type
    from public.monitoring_spans s where s.project_id=p_project_id
      and s.started_at>=v_start and s.started_at<v_end
      and (case when p_mode='search' and p_filters ? 'trace_id' then s.trace_id=p_filters->>'trace_id' else s.span_kind='SERVER' end)
      and (not p_filters ? 'service' or s.service_name=p_filters->>'service')
      and (not p_filters ? 'endpoint' or s.http_route=p_filters->>'endpoint')
      and (not p_filters ? 'method' or s.http_method=p_filters->>'method')
      and (not p_filters ? 'environment' or s.environment=p_filters->>'environment')
      and (not p_filters ? 'span_id' or s.span_id=p_filters->>'span_id')
      and (not p_filters ? 'trace_id' or s.trace_id=p_filters->>'trace_id')
      and (not p_filters ? 'min_duration' or s.duration_ms>=(p_filters->>'min_duration')::numeric)
      and (not p_filters ? 'status' or case p_filters->>'status'
        when 'error' then s.span_error when 'unknown' then s.http_status is null
        else s.http_status/100=(pg_catalog.left(p_filters->>'status',1))::integer end)
  ), page as (
    select * from eligible where p_cursor is null or (started_at,id)<((p_cursor->>'at')::timestamptz,(p_cursor->>'id')::uuid)
    order by started_at desc,id desc limit p_limit+1
  ), shown as (select * from page order by started_at desc,id desc limit p_limit),
  summary as (
    select pg_catalog.count(*) requests,pg_catalog.avg(duration_ms) average_ms,
      pg_catalog.percentile_cont(0.5) within group(order by duration_ms) p50_ms,
      pg_catalog.percentile_cont(0.95) within group(order by duration_ms) p95_ms,
      pg_catalog.percentile_cont(0.99) within group(order by duration_ms) p99_ms,
      pg_catalog.max(duration_ms) maximum_ms,
      pg_catalog.count(*) filter(where http_status between 200 and 399) successful,
      pg_catalog.count(*) filter(where http_status between 400 and 499) client_errors,
      pg_catalog.count(*) filter(where http_status>=500) server_errors,
      pg_catalog.count(*) filter(where http_status is null) unknown_status,
      pg_catalog.count(*) filter(where span_error) flagged_errors,
      pg_catalog.count(*)*60.0/extract(epoch from v_end-v_start) requests_per_minute,
      pg_catalog.count(*) filter(where http_status>=500)::numeric/nullif(pg_catalog.count(*),0) server_error_rate
    from eligible
  ), endpoints as (
    select service_name,http_method,http_route,pg_catalog.count(*) requests,pg_catalog.avg(duration_ms) average_ms,
      pg_catalog.percentile_cont(0.95) within group(order by duration_ms) p95_ms,
      pg_catalog.percentile_cont(0.99) within group(order by duration_ms) p99_ms,pg_catalog.max(duration_ms) maximum_ms,
      pg_catalog.count(*) filter(where http_status>=500) server_errors,
      pg_catalog.max(started_at) last_seen_at from eligible group by service_name,http_method,http_route
  ), trends as (
    select pg_catalog.to_timestamp(pg_catalog.floor(extract(epoch from started_at)/
      greatest(60,extract(epoch from v_end-v_start)/60))*greatest(60,extract(epoch from v_end-v_start)/60)) at,
      pg_catalog.count(*) requests,pg_catalog.avg(duration_ms) average_ms,
      pg_catalog.percentile_cont(0.95) within group(order by duration_ms) p95_ms,
      pg_catalog.count(*) filter(where http_status>=500) server_errors from eligible group by 1
  ) select case when p_mode='search' then pg_catalog.jsonb_build_object(
    'spans',coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(s) order by started_at desc,id desc) from shown s),'[]'::jsonb),
    'next_cursor',case when (select pg_catalog.count(*) from page)>p_limit then
      (select pg_catalog.jsonb_build_object('at',started_at,'id',id) from shown order by started_at,id limit 1) else null end)
  else pg_catalog.jsonb_build_object('summary',(select pg_catalog.to_jsonb(s) from summary s),
    'endpoints',coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e)) from
      (select * from endpoints order by requests desc,service_name,http_method,http_route nulls last limit 100) e),'[]'::jsonb),
    'endpoint_count',(select pg_catalog.count(*) from endpoints),
    'trends',coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t) order by at) from trends t),'[]'::jsonb)) end into v_result;
  return v_result;
end;
$$;
-- Remove inherited default EXECUTE grants for this new function only.
do $$ declare r record; begin
  for r in select distinct a.grantee,roles.rolname from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
    left join pg_catalog.pg_roles roles on roles.oid=a.grantee
    where p.oid='public.monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)'::regprocedure and a.grantee<>p.proowner
  loop execute pg_catalog.format('revoke all on function public.monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text) from %s',
    case when r.grantee=0 then 'PUBLIC' else pg_catalog.quote_ident(r.rolname) end); end loop;
end $$;
grant execute on function public.monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text) to service_role;
commit;

