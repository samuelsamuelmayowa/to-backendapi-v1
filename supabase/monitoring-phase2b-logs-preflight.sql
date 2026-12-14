-- Phase 2B.1 read-only preflight and post-migration verification.
begin read only;
set local statement_timeout = '8s';
select current_setting('server_version') as server_version,
       to_regclass('public.monitoring_projects') as projects,
       to_regclass('public.monitoring_project_keys') as project_keys,
       to_regclass('public.monitoring_logs') as logs,
       to_regclass('public.monitoring_log_settings') as log_settings;
select c.relname,c.relrowsecurity,
       has_table_privilege('anon',c.oid,'SELECT') as anon_read,
       has_table_privilege('authenticated',c.oid,'SELECT') as authenticated_read
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relname in ('monitoring_logs','monitoring_log_settings')
order by c.relname;
select p.oid::regprocedure as signature,p.prosecdef,p.proconfig,
       has_function_privilege('anon',p.oid,'EXECUTE') as anon_execute,
       has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated_execute,
       has_function_privilege('service_role',p.oid,'EXECUTE') as backend_execute
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname in ('monitoring_ingest_logs_v1','monitoring_search_logs_v1','monitoring_log_settings_v1','monitoring_prune_logs_v1')
order by p.proname;
select idx.indexrelid::regclass as index_name,idx.indisvalid,idx.indisready
from pg_index idx where idx.indrelid=to_regclass('public.monitoring_logs')
order by idx.indexrelid::regclass::text;
rollback;
