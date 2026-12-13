'use strict';
const { createHash } = require('node:crypto');
const { databaseReport, aggregateDatabase } = require('./database-insights.cjs');
const key = r => `${r.project_id}:${r.trace_id}:${r.span_id}`;

function relatedRequest(row, index) {
  let parent=row.parent_span_id; const seen=new Set([row.span_id]);
  while(parent && !seen.has(parent)) {
    seen.add(parent);const ancestor=index.get(key({...row,span_id:parent}));
    if(!ancestor) return null;
    if(ancestor.span_kind==='SERVER' && ancestor.http_method) return ancestor;
    parent=ancestor.parent_span_id;
  }
  return null;
}
function category(row) {
  const failed=row.span_error || row.operation_status==='error';
  if(row.db_system && failed) return 'database_failure';
  if(row.span_kind==='CLIENT' && row.http_method && (failed || row.http_status>=400)) return 'dependency_failure';
  if(row.span_kind==='SERVER') {
    if(row.http_status===401) return 'authentication_failure';
    if(row.http_status===403) return 'authorization_failure';
    if(row.http_status>=400 && row.http_status<500) return 'http_client_error';
    if(row.http_status>=500) return 'http_server_error';
  }
  if(row.error_type) return 'recorded_exception';
  return failed ? 'recorded_failure' : null;
}
function errorReport(rows, context=rows) {
  const index=new Map(context.map(r=>[key(r),r]));const groups=new Map();let occurrences=0;
  for(const row of rows) {
    const type=category(row);if(!type) continue;
    occurrences++;
    const request=row.span_kind==='SERVER'?row:relatedRequest(row,index);
    const route=request?.http_route || null, method=request?.http_method || null;
    const identity=[type,row.service_name,method,route,row.http_status,row.db_system,row.db_operation,row.error_type];
    const fingerprint=createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0,24);
    let group=groups.get(fingerprint);
    if(!group) {group={fingerprint,category:type,service:row.service_name,method,endpoint:route,http_status:row.http_status,
      database:row.db_system,operation:row.db_operation,exception_type:row.error_type,count:0,
      first_seen_at:row.started_at,last_seen_at:row.started_at,traces:[],versions:[]};groups.set(fingerprint,group);}
    group.count++;
    if(row.started_at<group.first_seen_at) group.first_seen_at=row.started_at;
    if(row.started_at>group.last_seen_at) group.last_seen_at=row.started_at;
    if(!group.traces.includes(row.trace_id) && group.traces.length<20) group.traces.push(row.trace_id);
    if(row.service_version && !group.versions.includes(row.service_version) && group.versions.length<20) group.versions.push(row.service_version);
  }
  return {occurrences,groups:[...groups.values()].sort((a,b)=>b.count-a.count || a.fingerprint.localeCompare(b.fingerprint)),
    messages_available:false,stacks_available:false,scope:'Groups describe recorded error evidence in this bounded sample. One span counts once; a request may contain several failed operations. No error messages or stacks are collected.'};
}
function observabilityReport(rows,threshold=500,context=rows) {
  const report=databaseReport(rows,threshold);const index=new Map(context.map(r=>[key(r),r]));
  const physical=report.physical.map(row=>{
    const request=relatedRequest(row,index);
    return {...row,related_endpoint:request?.http_route || null,related_method:request?.http_method || null,
      request_span_id:request?.span_id || null,correlation:request?'verified_parent_chain':'parent_chain_unavailable'};
  });
  const endpoints=new Map();const buckets=new Map();
  for(const row of physical) {
    if(row.related_endpoint) {const name=`${row.related_method} ${row.related_endpoint}`;if(!endpoints.has(name)) endpoints.set(name,[]);endpoints.get(name).push(row);}
    const at=new Date(Math.floor(Date.parse(row.started_at)/3600000)*3600000).toISOString();
    if(!buckets.has(at)) buckets.set(at,[]);buckets.get(at).push(row);
  }
  return {database:{...report,physical:undefined,slowest:[...physical].sort((a,b)=>b.duration_ms-a.duration_ms).slice(0,20),
    unresolved_parent_operations:physical.filter(r=>!r.request_span_id).length,
    endpoints:[...endpoints].map(([name,values])=>({name,...aggregateDatabase(values,threshold),traces:[...new Set(values.map(r=>r.trace_id))].slice(0,20)})),
    trends:[...buckets].sort(([a],[b])=>a.localeCompare(b)).map(([at,values])=>({at,...aggregateDatabase(values,threshold)}))},
    errors:errorReport(rows,context)};
}
module.exports={observabilityReport,errorReport,relatedRequest};
