-- ADMINISTRATOR READ-ONLY PACK. Run in the confirmed production project's SQL
-- editor. This does NOT apply migrations, reload a cache, inspect credentials,
-- read customer telemetry, or establish backup/recovery availability.
begin read only;
set local statement_timeout = '15s';
set local lock_timeout = '3s';

select current_database() database_name, current_user audit_actor,
  current_setting('server_version') server_version,
  current_setting('transaction_read_only') read_only;

-- Match the dashboard project reference to Render's SUPABASE_URL privately.
-- PostgreSQL's generic database_name alone is NOT a Supabase project identity.
select e.name, c.oid is not null present, c.relrowsecurity rls_enabled,
  c.relforcerowsecurity rls_forced, c.reltuples estimated_rows,
  case when c.oid is not null then pg_total_relation_size(c.oid) end total_bytes
from (values ('monitoring_projects'),('monitoring_project_keys'),
  ('monitoring_spans'),('monitoring_ingest_buckets')) e(name)
left join pg_class c on c.oid=to_regclass('public.'||e.name);

select column_name,data_type,is_nullable,column_default
from information_schema.columns where table_schema='public'
  and table_name='monitoring_spans' order by ordinal_position;
select e.column_name, c.column_name is not null present
from (values ('parent_span_id'),('span_kind'),('span_name'),('environment'),
  ('service_version'),('db_system'),('db_operation'),('error_type'),
  ('db_namespace'),('db_collection'),('db_layer'),('operation_status')) e(column_name)
left join information_schema.columns c on c.table_schema='public'
  and c.table_name='monitoring_spans' and c.column_name=e.column_name;

select e.signature,p.oid is not null present,pg_get_userbyid(p.proowner) owner,
  p.prosecdef security_definer,p.proconfig settings,p.proacl acl,
  case when p.oid is not null then pg_get_function_arguments(p.oid) end named_arguments,
  case when p.oid is not null then pg_get_function_result(p.oid) end result_type,
  case when p.oid is not null then pg_get_functiondef(p.oid) end definition
from (values
  ('monitoring_create_project_key(uuid,text,text,text)'),
  ('monitoring_ingest_spans(text,jsonb)'),('monitoring_prune_expired()'),
  ('monitoring_ingest_spans_v2(text,jsonb)'),
  ('monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)')
) e(signature) left join pg_proc p on p.oid=to_regprocedure('public.'||e.signature);

-- Catch overloads or named-argument drift that PostgREST may not resolve.
select p.oid::regprocedure signature,pg_get_function_arguments(p.oid) named_arguments
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.proname in ('monitoring_ingest_spans_v2','monitoring_investigate_v1');

select p.oid::regprocedure signature,r.rolname,
  has_function_privilege(r.oid,p.oid,'EXECUTE') can_execute
from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join pg_roles r
where n.nspname='public' and p.proname like 'monitoring_%'
  and r.rolname in ('anon','authenticated','service_role') order by 1,2;
select p.oid::regprocedure signature,
  case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end grantee,
  a.privilege_type,a.is_grantable
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
where n.nspname='public' and p.proname like 'monitoring_%' order by 1,2;

select table_name,grantee,privilege_type from information_schema.role_table_grants
where table_schema='public' and table_name like 'monitoring_%' order by 1,2,3;
select table_name,column_name,grantee,privilege_type from information_schema.column_privileges
where table_schema='public' and table_name like 'monitoring_%' order by 1,2,3,4;
select tablename,policyname,roles,cmd,qual,with_check from pg_policies
where schemaname='public' and tablename like 'monitoring_%';
select conname,convalidated,pg_get_constraintdef(oid) definition from pg_constraint
where conrelid=to_regclass('public.monitoring_spans') order by conname;

select t.relname table_name,c.relname index_name,i.indisvalid,i.indisready,
  pg_get_indexdef(i.indexrelid) definition
from pg_index i join pg_class c on c.oid=i.indexrelid
join pg_class t on t.oid=i.indrelid join pg_namespace n on n.oid=t.relnamespace
where n.nspname='public' and t.relname like 'monitoring_%' order by 1,2;
select e.name,to_regclass('public.'||e.name) is not null present
from (values ('monitoring_spans_search_idx'),('monitoring_spans_service_search_idx'),
  ('monitoring_spans_endpoint_search_idx'),('monitoring_spans_trace_time_idx'),
  ('monitoring_spans_retention_idx')) e(name);

-- Migration history is not guaranteed: SQL-editor/manual deployments may leave
-- no ledger. Catalog definitions remain authoritative. Only these version/name
-- fields are emitted; never print stored migration statements or unrelated rows.
do $$
declare entry record; seen integer := 0;
begin
  if to_regclass('supabase_migrations.schema_migrations') is null then
    raise notice 'Monitoring migration ledger unavailable; inspect catalog and administrator deployment records.';
  else
    for entry in execute $query$
      select to_jsonb(m)->>'version' version,to_jsonb(m)->>'name' name
      from supabase_migrations.schema_migrations m
      where to_jsonb(m)->>'version' in ('20261124','20261125','20261126','20261201','20261206',
        '20261124000000','20261125000000','20261126000000','20261201000000','20261206000000')
         or to_jsonb(m)->>'name' in ('monitoring_v1','monitoring_ingestion','monitoring_dependencies','monitoring_universal','monitoring_investigation')
      order by 1
    $query$ loop
      seen := seen+1;
      raise notice 'Monitoring migration record: version=% name=%',entry.version,entry.name;
    end loop;
    if seen=0 then raise notice 'No matching Monitoring ledger records; this alone does not prove migrations were not applied.'; end if;
  end if;
end $$;

-- No NOTIFY or mutating RPC is executed. Compare this catalog evidence with the
-- read-only PostgREST checker to distinguish absent objects from cache problems.
rollback;
