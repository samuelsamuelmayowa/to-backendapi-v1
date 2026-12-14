-- NEW LOCAL CANDIDATE. Requires 20261201. Optional: only needed before enabling
-- MONITORING_DEPENDENCY_NAMES_ENABLED. Additive; existing ingestion is unchanged.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
alter table public.monitoring_spans
  add column peer_name text,
  add constraint monitoring_spans_peer_check check (peer_name is null
    or (span_kind='CLIENT' and http_method is not null and peer_name ~ '^[a-z0-9-]{1,24}(\.[a-z0-9-]{1,24}){0,7}$')) not valid;

-- v2 keeps authentication, quota and deduplication. This wrapper only labels
-- HTTP client spans that the same authenticated project has just sent.
create function public.monitoring_ingest_spans_v3(p_key_hash text, p_spans jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_result jsonb; v_project uuid;
begin
  v_result := public.monitoring_ingest_spans_v2(p_key_hash, p_spans);
  if coalesce((v_result->>'stored')::integer,0) = 0 then return v_result; end if;
  select k.project_id into v_project from public.monitoring_project_keys k
    where k.key_hash=p_key_hash and k.revoked_at is null;
  update public.monitoring_spans s set peer_name=x.peer_name
    from pg_catalog.jsonb_to_recordset(p_spans) as x(trace_id text,span_id text,peer_name text)
    where x.peer_name is not null and s.project_id=v_project and s.trace_id=pg_catalog.lower(x.trace_id)
      and s.span_id=pg_catalog.lower(x.span_id) and s.peer_name is null
      and s.span_kind='CLIENT' and s.http_method is not null;
  return v_result;
end;
$$;
revoke all on function public.monitoring_ingest_spans_v3(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.monitoring_ingest_spans_v3(text,jsonb) to service_role;
commit;
