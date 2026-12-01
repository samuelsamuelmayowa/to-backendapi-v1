'use strict';
const {test}=require('node:test'); const assert=require('node:assert/strict');
const {parseAdvancedSpans}=require('../advanced-otlp-parser.cjs');
const {databaseReport}=require('../database-insights.cjs');
const attr=(key,value)=>({key,value:{stringValue:value}});
test('current and legacy database metadata is opt-in, bounded and excludes private content',()=>{
 for(const system of ['mongodb','mysql','postgresql','mariadb','redis']) for(const modern of [true,false]) {
  const now=Date.now();const span={kind:3,traceId:'a'.repeat(32),spanId:'b'.repeat(16),startTimeUnixNano:String(BigInt(now)*1000000n),endTimeUnixNano:String(BigInt(now+1)*1000000n),status:{code:1},attributes:[attr(modern?'db.system.name':'db.system',system),attr(modern?'db.namespace':'db.name','catalog'),attr(modern?'db.collection.name':'db.sql.table','products'),attr('db.operation','find'),attr('db.statement','PRIVATE'),attr('db.connection_string','PRIVATE')]};
  const body={resourceSpans:[{scopeSpans:[{spans:[span]}]}]};
  assert.equal(parseAdvancedSpans(body,'p',now)[0].db_collection,null);
  const row=parseAdvancedSpans(body,'p',now,{allowDatabaseNames:true})[0];
  assert.equal(row.db_system,system);assert.equal(row.db_namespace,'catalog');assert.equal(row.db_collection,'products');assert.equal(row.operation_status,'ok');assert.ok(!JSON.stringify(row).includes('PRIVATE'));
 }
});
test('logical ODM and nested driver spans preserve evidence but count only physical leaves within project and trace',()=>{
 const base={project_id:'p',trace_id:'t',service_name:'api',db_system:'mongodb',duration_ms:10,span_kind:'CLIENT'};
 const rows=[{...base,span_id:'a',db_layer:'logical',span_kind:'INTERNAL'},{...base,span_id:'b',parent_span_id:'a'},{...base,span_id:'c',parent_span_id:'b',duration_ms:5},{...base,project_id:'other',span_id:'b',duration_ms:7}];
 const report=databaseReport(rows);assert.equal(report.count,2);assert.equal(report.logical_count,1);assert.equal(report.maximum_ms,7);assert.equal(rows.length,4);
 const cycle=databaseReport([{...base,span_id:'a',parent_span_id:'b'},{...base,span_id:'b',parent_span_id:'a'}]); assert.ok(Number.isFinite(cycle.count));
});
