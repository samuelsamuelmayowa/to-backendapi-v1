const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
fs.copyFileSync(path.resolve(__dirname,'../../examples/monitoring-node/monitoring-preload.cjs'),path.join(__dirname,'monitoring-preload.cjs'));
process.env.OTEL_SDK_DISABLED='true';process.env.OTEL_SERVICE_NAME='safe-test';
const {sanitizeSpan,partitionSpans}=require('./monitoring-preload.cjs');
const span=()=>({kind:2,name:'private_DO_NOT_EXPORT',attributes:{'db.system.name':'mongodb','db.operation.name':'find','db.query.text':'DO_NOT_EXPORT','db.collection.name':'DO_NOT_EXPORT','db.namespace':'DO_NOT_EXPORT','server.address':'DO_NOT_EXPORT','url.full':'DO_NOT_EXPORT'},events:[{name:'exception',attributes:{'exception.type':'PrivateError','exception.message':'DO_NOT_EXPORT'}}],links:[{attributes:{secret:'DO_NOT_EXPORT'}}],resource:{attributes:{secret:'DO_NOT_EXPORT'}},status:{code:2,message:'DO_NOT_EXPORT'},spanContext:()=>({traceId:'a'.repeat(32),spanId:'b'.repeat(16),traceFlags:1,traceState:'DO_NOT_EXPORT'}),startTime:[1,0],endTime:[1,1000],duration:[0,1000],ended:true});
test('privacy exporter rejects query contents, identifiers, records, credentials, events and raw errors before ingestion',()=>{
 const safe=sanitizeSpan(span());assert.equal(safe.kind,2);assert.equal(safe.attributes['db.operation.name'],'FIND');assert.equal(safe.attributes['error.type'],'Error');assert.equal(safe.status.code,2);assert.ok(!JSON.stringify(safe).includes('DO_NOT_EXPORT'));assert.ok(!JSON.stringify(safe.spanContext()).includes('DO_NOT_EXPORT'));
 const original=span();original.attributes['db.operation.name']='find private';assert.equal(sanitizeSpan(original).name,'mongodb query');
 original.kind=0;assert.equal(sanitizeSpan(original),null);
});
test('normalizes safe HTTP metadata and preserves timing/context without query strings',()=>{
 const original=span();original.kind=1;original.attributes={'http.request.method':'GET','http.route':'/users/123','http.response.status_code':304,'http.url':'https://secret.invalid/?token=DO_NOT_EXPORT'};
 const safe=sanitizeSpan(original);assert.equal(safe.attributes['http.route'],'/users/:id');assert.equal(safe.attributes['http.response.status_code'],304);assert.deepEqual(safe.startTime,original.startTime);assert.ok(!JSON.stringify(safe).includes('DO_NOT_EXPORT'));
});
test('downloadable preload is identical to tested canonical source',()=>{
 assert.equal(fs.readFileSync(path.resolve(__dirname,'../../examples/monitoring-node/monitoring-preload.cjs'),'utf8'),fs.readFileSync(path.resolve(__dirname,'../../../to-monitoring/public/monitoring-preload.cjs'),'utf8'));
});

test('safe spans share a resource so larger OTLP batches do not exceed receiver resource limits',()=>{
 const [spans]=partitionSpans(Array.from({length:30},span));
 assert.equal(new Set(spans.map(item=>item.resource)).size,1);
 assert.deepEqual(spans[0].resource.attributes,{'service.name':'safe-test'});
});

test('deep INTERNAL collection is explicit, keeps only generic labels and sanitizes exception types',()=>{
 const previous=process.env.MONITORING_DEEP_SPANS_ENABLED;
 process.env.MONITORING_DEEP_SPANS_ENABLED='true';
 try{
  const original=span();original.kind=0;original.attributes={'private.record':'DO_NOT_EXPORT'};
  const safe=sanitizeSpan(original);assert.equal(safe.name,'Internal operation');assert.equal(safe.attributes['error.type'],'Error');
  assert.ok(!JSON.stringify(safe).includes('DO_NOT_EXPORT'));
 }finally{if(previous===undefined)delete process.env.MONITORING_DEEP_SPANS_ENABLED;else process.env.MONITORING_DEEP_SPANS_ENABLED=previous;}
});
test('transport retries a transient partition, reports terminal rejection and still sends later partitions', {timeout:60000}, async t => {
 const http=require('node:http');
 const {OTLPTraceExporter}=require('./node_modules/@opentelemetry/exporter-trace-otlp-http');
 const {createSafeExporter}=require('./monitoring-preload.cjs');
 const receipts=[];
 const server=http.createServer(async (request,response)=>{
  let payload='';
  for await(const chunk of request) payload+=chunk;
  receipts.push(payload);
  response.writeHead([503,200,413,200][receipts.length-1] ?? 500,{'content-type':'application/json'});
  response.end('{}');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const exporter=createSafeExporter(new OTLPTraceExporter({url:`http://127.0.0.1:${server.address().port}/v1/traces`,timeoutMillis:20000}));
 t.after(()=>exporter.shutdown());
 const input=Array.from({length:21},(_,index)=>({
  ...span(),
  resource:{attributes:{'service.name':'worker-'+index}},
  spanContext:()=>({traceId:'a'.repeat(32),spanId:(index+1).toString(16).padStart(16,'0'),traceFlags:1}),
 }));
 const result=await new Promise(resolve=>exporter.export(input,resolve));
 assert.notEqual(result.code,0);
 assert.equal(receipts.length,4);
 assert.equal(receipts[1],receipts[0],'retry must preserve the exact span identifiers and payload');
 const groups=receipts.map(body=>JSON.parse(body).resourceSpans);
 assert.deepEqual(groups.map(resources=>resources.length),[10,10,10,1]);
 const services=groups.flatMap((resources,index)=>index===1?[]:resources.map(item=>item.resource.attributes.find(attr=>attr.key==='service.name').value.stringValue));
 assert.deepEqual(services,input.map(item=>item.resource.attributes['service.name']));
 assert.ok(!receipts.join('').includes('DO_NOT_EXPORT'));
});
