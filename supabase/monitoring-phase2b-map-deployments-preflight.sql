-- Phase 2B.2 / 2B.3 read-only preflight and post-migration verification.
-- Before 20261215 and 20261216: "projects", "project_keys" and "ingest_v2" must
-- be present, the others null. After: every column is non-null, anon and
-- authenticated are false everywhere, and only backend_execute is true.
begin read only;
set local statement_timeout = '8s';
select current_setting('server_version') as server_version,
       to_regclass('public.monitoring_projects') as projects,
       to_regclass('public.monitoring_project_keys') as project_keys,
       to_regprocedure('public.monitoring_ingest_spans_v2(text,jsonb)') as ingest_v2,
       to_regprocedure('public.monitoring_ingest_spans_v3(text,jsonb)') as ingest_v3,
       to_regclass('public.monitoring_deployments') as deployments;
select attname as column_name from pg_attribute
where attrelid=to_regclass('public.monitoring_spans') and attname='peer_name' and not attisdropped;
select c.relname,c.relrowsecurity,
       has_table_privilege('anon',c.oid,'SELECT') as anon_read,
       has_table_privilege('authenticated',c.oid,'SELECT') as authenticated_read,
       has_table_privilege('service_role',c.oid,'SELECT') as backend_direct_read
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relname='monitoring_deployments';
select p.oid::regprocedure as signature,p.prosecdef,p.proconfig,
       has_function_privilege('anon',p.oid,'EXECUTE') as anon_execute,
       has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_execute,
       has_function_privilege('service_role',p.oid,'EXECUTE') as backend_execute
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname in ('monitoring_ingest_spans_v3','monitoring_record_deployment_v1','monitoring_deployments_v1','monitoring_prune_deployments_v1')
order by p.proname;
select idx.indexrelid::regclass as index_name,idx.indisvalid,idx.indisready
from pg_index idx where idx.indrelid=to_regclass('public.monitoring_deployments')
order by idx.indexrelid::regclass::text;
rollback;
