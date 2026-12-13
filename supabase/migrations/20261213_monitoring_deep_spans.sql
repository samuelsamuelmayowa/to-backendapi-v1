-- NEW LOCAL CANDIDATE. Requires 20261201 universal schema. Administrator approval
-- required before production. Enable MONITORING_DEEP_SPANS_ENABLED only afterward.
-- No columns, data changes, grants, RLS changes, or ingestion RPC replacement.
begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
alter table public.monitoring_spans
  drop constraint monitoring_spans_dependency_check,
  add constraint monitoring_spans_dependency_check check (
    (http_method is not null and db_system is null and db_operation is null)
    or (span_kind in ('CLIENT','INTERNAL') and http_method is null and http_route is null and http_status is null
      and db_system is not null and db_operation is not null
      and db_system in ('mysql','postgresql','sqlite','redis','mongodb','mariadb')
      and db_operation in ('SELECT','INSERT','UPDATE','DELETE','CREATE','ALTER','DROP','BEGIN','COMMIT','ROLLBACK','GET','SET','DEL','FIND','FINDONE','AGGREGATE','COUNT','PING','EXECUTE','query','INSERTONE','INSERTMANY','UPDATEONE','UPDATEMANY','DELETEONE','DELETEMANY','REPLACEONE','COUNTDOCUMENTS','ESTIMATEDDOCUMENTCOUNT','HGET','HSET','LPUSH','LRANGE','EXPIRE','TTL','MGET','MSET'))
    or (span_kind='INTERNAL' and http_method is null and http_route is null and http_status is null
      and db_system is null and db_operation is null and db_namespace is null and db_collection is null
      and db_layer is null and span_name is not distinct from 'Internal operation')
  );
commit;
