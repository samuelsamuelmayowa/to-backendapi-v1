-- Run before and after the approved Phase 2A migration in the confirmed project.
-- Save both results privately. This script reads catalog data and aggregate counts only.
begin read only;
set local lock_timeout = '2s';
set local statement_timeout = '8s';

select current_setting('server_version') as postgres_version,
       pg_relation_size('public.monitoring_spans') as heap_bytes,
       pg_total_relation_size('public.monitoring_spans') as total_bytes,
       to_regclass('supabase_migrations.schema_migrations') as migration_ledger;

-- Compare definitions before/after. Only dependency_check should change.
select conname, convalidated, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.monitoring_spans'::regclass
  and conname in ('monitoring_spans_dependency_check','monitoring_spans_name_check',
                  'monitoring_spans_kind_check','monitoring_spans_parent_check')
order by conname;

select attname, attnotnull
from pg_attribute
where attrelid = 'public.monitoring_spans'::regclass and not attisdropped
  and attname in ('span_kind','span_name','http_method','http_route','http_status',
                  'db_system','db_operation','db_namespace','db_collection','db_layer')
order by attname;

-- Expect zero false and zero unknown verdicts. Unknown is reported separately
-- because PostgreSQL CHECK rejects false and accepts unknown.
select count(*) as retained_rows,
       count(*) filter (where candidate is false) as would_reject,
       count(*) filter (where candidate is null) as unknown_verdicts
from public.monitoring_spans
cross join lateral (values (
    (http_method is not null and db_system is null and db_operation is null)
    or (span_kind in ('CLIENT','INTERNAL') and http_method is null and http_route is null and http_status is null
      and db_system is not null and db_operation is not null
      and db_system in ('mysql','postgresql','sqlite','redis','mongodb','mariadb')
      and db_operation in ('SELECT','INSERT','UPDATE','DELETE','CREATE','ALTER','DROP','BEGIN','COMMIT','ROLLBACK','GET','SET','DEL','FIND','FINDONE','AGGREGATE','COUNT','PING','EXECUTE','query','INSERTONE','INSERTMANY','UPDATEONE','UPDATEMANY','DELETEONE','DELETEMANY','REPLACEONE','COUNTDOCUMENTS','ESTIMATEDDOCUMENTCOUNT','HGET','HSET','LPUSH','LRANGE','EXPIRE','TTL','MGET','MSET'))
    or (span_kind='INTERNAL' and http_method is null and http_route is null and http_status is null
      and db_system is null and db_operation is null and db_namespace is null and db_collection is null
      and db_layer is null and span_name is not distinct from 'Internal operation')
)) as verdict(candidate);

select mode, granted, count(*) as lock_count
from pg_locks
where locktype = 'relation' and relation = 'public.monitoring_spans'::regclass
  and pid is distinct from pg_backend_pid()
group by mode, granted
order by mode, granted;

select c.relname, c.relrowsecurity, c.relforcerowsecurity,
       md5(coalesce(c.relacl::text, '')) as acl_digest,
       (select count(*) from pg_policy pol where pol.polrelid = c.oid) as policy_count,
       has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') as authenticated_select
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('monitoring_projects',
    'monitoring_project_keys','monitoring_spans','monitoring_ingest_buckets')
order by c.relname;

select p.oid::regprocedure as function_signature, p.prosecdef as security_definer,
       md5(pg_get_functiondef(p.oid)) as definition_digest,
       md5(coalesce(p.proacl::text, '')) as acl_digest,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_execute
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in
  ('monitoring_create_project_key','monitoring_ingest_spans','monitoring_ingest_spans_v2',
   'monitoring_investigate_v1','monitoring_prune_expired')
order by p.oid::regprocedure::text;

select indexrelid::regclass as span_index, indisvalid, indisready
from pg_index where indrelid = 'public.monitoring_spans'::regclass
order by indexrelid::regclass::text;

rollback;

-- Run separately if the ledger exists. Confirm the old two by records or by
-- documented manual application plus matching catalog. After release record
-- only the exact approved new migration via the team's ledger workflow.
-- select version, name from supabase_migrations.schema_migrations
-- where version in ('20261201','20261206','20261213') order by version;
