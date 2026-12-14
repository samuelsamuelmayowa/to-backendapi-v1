'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const net=require('node:net');
const {randomUUID,randomBytes}=require('node:crypto');
const {Client}=require('pg');
const {stopDisposablePostgres}=require('./stop-disposable-postgres.cjs');
const {fixture,register,fakeSupabase}=require('../../tests/helpers/monitoringFixture');
const {parseOtlpLogs,sanitizeMessage}=require('../../monitoring-logs.cjs');

const payload=(...logRecords)=>({resourceLogs:[{scopeLogs:[{logRecords}]}]});
test('invalid log shapes are rejected and free text is stripped by default',()=>{
  for(const row of [{severityNumber:25},{spanId:'a'.repeat(16)},{timeUnixNano:'10'}]) {
    assert.throws(()=>parseOtlpLogs(payload(row)),{status:400});
  }
  assert.throws(()=>parseOtlpLogs(payload(...Array(101).fill({}))),{status:413});
  const [log]=parseOtlpLogs(payload({body:{stringValue:'Worker ready'}}));
  assert.equal(log.message,null);
  assert.equal(log.severity,'UNKNOWN');
  for(const text of ['Authorization: Bearer x','password=abc','postgres://username:password@db','a@example.com','4111111111111111','<img>']) assert.equal(sanitizeMessage(text),null);
});
test('real loopback OTLP exporter and Winston ingest into PostgreSQL securely', {timeout:240000}, async t=>{
  const {default:EmbeddedPostgres}=await import('embedded-postgres');
  const socket=net.createServer();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  const root=path.join(__dirname,'.data');
  await fs.mkdir(root,{recursive:true});
  const databaseDir=await fs.mkdtemp(path.join(root,'logs-'));
  const password=randomBytes(24).toString('hex');
  const db=new EmbeddedPostgres({databaseDir,user:'postgres',password,port,persistent:true,initdbFlags:['--encoding=UTF8','--no-locale','--no-sync'],postgresFlags:['-h','127.0.0.1'],onLog(){},onError(){}});
  let started=false,admin,service,f,monitor,manager;
  t.after(async()=>{
    try {await monitor?.shutdown();} finally {
      manager?.disable(); await f?.close(); await Promise.allSettled([admin?.end(),service?.end()]);
      if(started) await stopDisposablePostgres(db);
    }
  });
  await db.initialise(); await db.start(); started=true;
  const cfg={host:'127.0.0.1',port,user:'postgres',password,database:'postgres',connectionTimeoutMillis:5000};
  admin=new Client(cfg); await admin.connect();
  await admin.query('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role');
  for(const name of ['20261124_monitoring_v1.sql','20261125_monitoring_ingestion.sql','20261214_monitoring_logs.sql']){
    await admin.query(await fs.readFile(path.resolve(__dirname,'../../supabase/migrations',name),'utf8'));
  }
  assert.deepEqual((await admin.query("select relrowsecurity rls,has_table_privilege('authenticated',oid,'select') allowed from pg_class where oid='public.monitoring_logs'::regclass")).rows,[{rls:true,allowed:false}]);
  service=new Client(cfg); await service.connect(); await service.query('set role service_role');
  const receipts=[],dbErrors=[];
  const storage=fakeSupabase(),fallback=storage.rpc.bind(storage);
  storage.rpc=(name,args)=>{
    if(name==='monitoring_ingest_logs_v1') return service.query('select public.monitoring_ingest_logs_v1($1,$2) result',[args.p_key_hash,JSON.stringify(args.p_logs)]).then(r=>({data:r.rows[0].result}),error=>{dbErrors.push({code:error.code,message:error.message});return {error};});
    if(name==='monitoring_search_logs_v1') return {abortSignal:async()=>{
      const r=await service.query('select public.monitoring_search_logs_v1($1,$2,$3,$4,$5) result',
        [args.p_project_id,args.p_owner,JSON.stringify(args.p_filters),args.p_limit,args.p_cursor&&JSON.stringify(args.p_cursor)]);
      return {data:r.rows[0].result};
    }};
    return fallback(name,args);
  };
  f=await fixture({storage,logExplorer:true,logIngestion:true,logMessages:true,onExport:(body,status)=>{
    if(!body.resourceLogs) return;
    try{parseOtlpLogs(body,{allowMessages:true});receipts.push({status});}
    catch(e){receipts.push({status,parse:e.message});}
  }});
  const {project,secret}=await register(f), other=await register(f);
  for(const row of storage.rows.monitoring_projects) await admin.query('insert into public.monitoring_projects(id,owner_user_id,name) values($1,$2,$3)',[row.id,row.owner_user_id,row.name]);
  for(const row of storage.rows.monitoring_project_keys) await admin.query('insert into public.monitoring_project_keys(id,project_id,key_hash,key_prefix) values($1,$2,$3,$4)',[row.id,row.project_id,row.key_hash,row.key_prefix]);
  const ingest=(body,key=secret)=>f.request('/otlp/v1/logs',{method:'POST',user:null,body,headers:{'x-to-project-key':key}});
  assert.equal((await ingest(payload())).status,403);
  await admin.query("insert into public.monitoring_log_settings(project_id,ingestion_enabled,allow_messages,message_allowlist) values($1,true,true,array['Worker failed']),($2,true,false,array[]::text[])",[project.id,other.project.id]);

  assert.equal((await ingest(payload())).status,200,JSON.stringify({receipts,dbErrors}));
  const example=path.resolve(__dirname,'../../examples/monitoring-node');
  const {createMonitoringLogger,winstonTransport}=require(path.join(example,'monitoring-logs.cjs'));
  const api=require(path.join(example,'node_modules/@opentelemetry/api'));
  const {AsyncLocalStorageContextManager}=require(path.join(example,'node_modules/@opentelemetry/context-async-hooks'));
  const {TracerProvider}=require(path.join(example,'node_modules/@opentelemetry/sdk-trace'));
  manager=new AsyncLocalStorageContextManager().enable();
  api.context.setGlobalContextManager(manager);
  monitor=createMonitoringLogger({url:f.root+'/otlp/v1/logs',key:secret,service:'local-worker',environment:'test',version:'1.2.3',includeMessages:true});
  const winston=require('winston').createLogger({transports:[winstonTransport(require('winston-transport'),monitor)]});
  const traceId=new TracerProvider().getTracer('local-test').startActiveSpan('work',span=>{
    winston.error('Worker failed',{eventCode:'worker.failed',errorType:'TypeError',token:'DO_NOT_EXPORT_PRIVATE'});
    const id=span.spanContext().traceId; span.end(); return id;
  });
  winston.warn('password=DO_NOT_EXPORT_PRIVATE',{eventCode:'worker.warning'});
  monitor.emit({eventCode:'worker.ready',level:'info',message:'Unapproved body'});
  await monitor.flush();
  const stored=(await admin.query('select * from public.monitoring_logs where project_id=$1',[project.id])).rows;
  assert.equal(stored.length,3,JSON.stringify({receipts,dbErrors}));
  assert.equal(stored.find(row=>row.event_code==='worker.failed').trace_id,traceId);
  assert.equal(stored.find(row=>row.event_code==='worker.failed').message,'Worker failed');
  assert.equal(stored.find(row=>row.event_code==='worker.warning').message,null);
  assert.equal(stored.find(row=>row.event_code==='worker.ready').message,null);
  assert.ok(!JSON.stringify(stored).includes('DO_NOT_EXPORT_PRIVATE'));

  const event={severityNumber:9,eventName:'worker.ready',timeUnixNano:String(BigInt(Date.now())*1_000_000n),attributes:[{key:'monitoring.event_id',value:{stringValue:randomUUID()}}]};
  const batch=payload(event);
  const first=await ingest(batch); assert.equal(first.status,200); assert.equal(first.headers.get('x-to-stored-logs'),'1');
  assert.equal((await ingest(batch)).headers.get('x-to-duplicate-logs'),'1');
  assert.equal((await ingest(batch,other.secret)).status,200);
  assert.equal((await ingest(payload({severityNumber:300}))).status,400);
  const base='/api/monitoring/projects/'+project.id+'/logs';
  assert.equal((await f.request(base,{user:'owner-b'})).status,404);
  assert.equal((await f.request(base,{user:null})).status,401);
  const page=await(await f.request(base+'?limit=2')).json();
  assert.equal(page.summary.total,4); assert.equal(page.rows.length,2); assert.ok(page.next_cursor);
  const more=await(await f.request(base+'?limit=2&cursor='+encodeURIComponent(page.next_cursor))).json();
  assert.equal(new Set([...page.rows,...more.rows].map(r=>r.id)).size,4);
  assert.equal((await f.request(base+'?limit=2&severity=WARN&cursor='+encodeURIComponent(page.next_cursor))).status,400);
  const match=await(await f.request(base+'?trace_id='+traceId+'&q='+encodeURIComponent('"Worker failed"'))).json();
  assert.equal(match.summary.total,1);
  await admin.query("update public.monitoring_log_settings set minute_records=600,minute_start=date_trunc('minute',clock_timestamp()) where project_id=$1",[project.id]);
  assert.equal((await ingest(batch)).status,429);
  await admin.query('update public.monitoring_project_keys set revoked_at=now() where project_id=$1',[project.id]);
  assert.equal((await ingest(batch)).status,401);
  await admin.query("update public.monitoring_logs set expires_at=now()-interval '1 second' where project_id=$1",[other.project.id]);
  assert.equal((await service.query('select public.monitoring_prune_logs_v1() count')).rows[0].count,1);
  t.diagnostic('Real exporter, HTTP ingestion and PostgreSQL. Fixture adapter issues local sessions and registrations.');
});
