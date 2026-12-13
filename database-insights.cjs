'use strict';
// Statistics describe a bounded, newest-first subset of stored CLIENT spans.
function aggregateDatabase(rows, threshold = 500) {
  const durations = rows.map(r => r.duration_ms).filter(v => Number.isFinite(v) && v >= 0).sort((a,b) => a-b);
  const percentile = p => {
    if (!durations.length) return null;
    const index = (durations.length - 1) * p, lower = Math.floor(index);
    return durations[lower] + (durations[Math.ceil(index)] - durations[lower]) * (index - lower);
  };
  const errors = rows.filter(r => r.span_error === true || r.operation_status === 'error').length;
  return { count: rows.length, duration_sample_size: durations.length,
    maximum_ms: durations.length ? durations[durations.length-1] : null,
    average_ms: durations.length ? durations.reduce((a,b) => a+b,0)/durations.length : null,
    p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99),
    recorded_error_count: errors, recorded_error_rate: rows.length ? errors / rows.length : null,
    unknown_outcome_count: rows.filter(r=>!r.span_error && r.operation_status !== 'error' && r.operation_status !== 'ok').length, slow_count: durations.filter(v => v > threshold).length,
    insufficient_data: durations.length < 100 };
}
module.exports = { aggregateDatabase };

// Count leaf physical operations. Keep logical spans separately; never discard stored evidence.
function classifyDatabase(rows) {
 const key=r=>[r.project_id,r.trace_id,r.service_name,r.span_id].join(':');
 const index=new Map(rows.map(r=>[key(r),r]));
 const database=rows.filter(r=>r.db_system && ['CLIENT','INTERNAL'].includes(r.span_kind));
 const ancestors=new Set();
 for(const row of database.filter(r=>r.db_layer !== 'logical' && r.span_kind !== 'INTERNAL')) {
  let parent=row.parent_span_id; const seen=new Set([row.span_id]);
  while(parent && !seen.has(parent)) {
   seen.add(parent); const ancestor=index.get(key({...row,span_id:parent}));
   if(!ancestor) break;
   if(ancestor.db_system===row.db_system) ancestors.add(key(ancestor));
   parent=ancestor.parent_span_id;
  }
 }
 return {physical:database.filter(r=>r.db_layer !== 'logical' && r.span_kind !== 'INTERNAL' && !ancestors.has(key(r))),logical:database.filter(r=>r.db_layer==='logical' || r.span_kind==='INTERNAL')};
}
function databaseReport(rows, threshold=500) {
 const {physical,logical}=classifyDatabase(rows);
 const group=field=>Object.entries(physical.reduce((groups,r)=>{const name=r[field] || 'unknown'; (groups[name] ||= []).push(r);return groups;},Object.create(null))).map(([name,values])=>({name,...aggregateDatabase(values,threshold)}));
 return {...aggregateDatabase(physical,threshold), logical_count:logical.length, stored_database_spans:rows.filter(r=>r.db_system).length,
  systems:group('db_system'), collections:group('db_collection'), operations:group('db_operation'),
  slowest:[...physical].sort((a,b)=>(b.duration_ms||0)-(a.duration_ms||0)).slice(0,20),physical};
}
module.exports.classifyDatabase=classifyDatabase;
module.exports.databaseReport=databaseReport;
