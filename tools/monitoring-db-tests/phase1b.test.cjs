'use strict';
// All SQL/HTTP destinations are generated loopback fixtures; no .env is loaded.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('pg');
const { fixture, register, fakeSupabase } = require('../../tests/helpers/monitoringFixture');

test('Phase 1B: candidate migrations preserve data; real HTTP OTel persists and supports historical APIs', { timeout: 360000 }, async t => {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const root = path.resolve(__dirname, '../..');
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  const dataRoot = path.join(__dirname, '.data'); await fs.mkdir(dataRoot, { recursive: true });
  const databaseDir = await fs.mkdtemp(path.join(dataRoot, 'phase1b-'));
  const password = randomBytes(24).toString('hex');
  const database = new EmbeddedPostgres({databaseDir,user:'postgres',password,port,persistent:true,
    initdbFlags:['--encoding=UTF8','--no-locale'],postgresFlags:['-h','127.0.0.1'],onLog(){},onError(){}});
  let started=false, admin, service, child;
  t.after(async()=>{
    if (child && child.exitCode===null && child.signalCode===null) {
      const exited = new Promise(resolve => child.once('exit',resolve)); child.kill(); await exited;
    }
    await Promise.allSettled([admin?.end(),service?.end()]);
    if(started) await database.stop();
  });
  await database.initialise(); await database.start(); started=true;
  const config={host:'127.0.0.1',port,user:'postgres',password,database:'postgres',connectionTimeoutMillis:5000,query_timeout:12000};
  admin=new Client(config);await admin.connect();
  await admin.query('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role;');
  const migrate=async name=>admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
  for(const file of ['20261124_monitoring_v1.sql','20261125_monitoring_ingestion.sql','20261126_monitoring_dependencies.sql']) await migrate(file);

  // Registration/management projection is the existing fixture adapter; ingestion
  // and investigation RPCs below execute actual PostgreSQL with service_role.
  const storage=fakeSupabase(); const f=await fixture({storage,advancedTraces:true});t.after(f.close);
  const {project,secret}=await register(f);
  const otherId=randomUUID();
  storage.rows.monitoring_projects.push({id:otherId,owner_user_id:'other-owner',name:'Other local test'});
  for(const row of storage.rows.monitoring_projects) await admin.query('insert into public.monitoring_projects(id,owner_user_id,name) values($1,$2,$3)',[row.id,row.owner_user_id,row.name]);
  for(const row of storage.rows.monitoring_project_keys) await admin.query('insert into public.monitoring_project_keys(id,project_id,key_hash,key_prefix) values($1,$2,$3,$4)',[row.id,row.project_id,row.key_hash,row.key_prefix]);
  const marker=randomUUID();
  await admin.query("insert into public.monitoring_spans(id,project_id,started_at,service_name,trace_id,span_id,http_method,http_route,http_status,duration_ms) values($1,$2,now(),'preexisting',repeat('a',32),repeat('a',16),'GET','/retained',200,1)",[marker,project.id]);
  const before=await admin.query('select * from public.monitoring_spans where id=$1',[marker]);
  const aclBefore=(await admin.query("select proacl::text from pg_proc where oid='public.monitoring_ingest_spans_v2(text,jsonb)'::regprocedure")).rows;
  for(const file of ['20261201_monitoring_universal.sql','20261206_monitoring_investigation.sql']) await migrate(file);
  assert.deepEqual((await admin.query('select id,project_id,trace_id,span_id,duration_ms from public.monitoring_spans where id=$1',[marker])).rows,
    before.rows.map(({id,project_id,trace_id,span_id,duration_ms})=>({id,project_id,trace_id,span_id,duration_ms})));
  assert.deepEqual((await admin.query("select proacl::text from pg_proc where oid='public.monitoring_ingest_spans_v2(text,jsonb)'::regprocedure")).rows,aclBefore);
  const audit = await admin.query(await fs.readFile(path.join(root,'supabase/monitoring-phase1b-readiness.sql'),'utf8'));
  assert.ok(audit.some(result=>result.rows.some(row=>row.read_only==='on')));
  // Pack ends with ROLLBACK. Also validate its optional-ledger-present branch.
  await admin.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text,name text);');
  await admin.query("insert into supabase_migrations.schema_migrations values('20261201','monitoring_universal')");
  await admin.query(await fs.readFile(path.join(root,'supabase/monitoring-phase1b-readiness.sql'),'utf8'));
  for(const role of ['anon','authenticated']) assert.equal((await admin.query("select has_function_privilege($1,'public.monitoring_investigate_v1(uuid,text,jsonb,integer,jsonb,text)','execute') allowed",[role])).rows[0].allowed,false);
  assert.equal((await admin.query("select relrowsecurity from pg_class where oid='public.monitoring_spans'::regclass")).rows[0].relrowsecurity,true);
  service=new Client(config);await service.connect();await service.query('set role service_role');
  const originalRpc=storage.rpc.bind(storage);
  storage.rpc=(name,args)=>{
    if(name==='monitoring_investigate_v1')return {abortSignal:async()=>({data:(await service.query('select public.monitoring_investigate_v1($1,$2,$3,$4,$5,$6) result',[args.p_project_id,args.p_owner_user_id,args.p_filters,args.p_limit,args.p_cursor,args.p_mode])).rows[0].result})};
    if(name==='monitoring_ingest_spans_v2')return (async()=>{
      const data=(await service.query('select public.monitoring_ingest_spans_v2($1,$2) result',[args.p_key_hash,JSON.stringify(args.p_spans)])).rows[0].result;
      storage.rows.monitoring_spans=(await service.query('select * from public.monitoring_spans')).rows;
      return {data};
    })();
    return originalRpc(name,args);
  };
  const env={};for(const name of ['PATH','Path','SystemRoot','COMSPEC','PATHEXT','WINDIR','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA'])if(process.env[name])env[name]=process.env[name];
  Object.assign(env,{OTEL_SERVICE_NAME:'phase1b-http-test',OTEL_DEPLOYMENT_ENVIRONMENT:'test',OTEL_TRACES_EXPORTER:'otlp',
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL:'http/json',OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:f.root+'/otlp/v1/traces',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS:'x-to-project-key='+secret,OTEL_METRICS_EXPORTER:'none',OTEL_LOGS_EXPORTER:'none',
    OTEL_NODE_ENABLED_INSTRUMENTATIONS:'http,express',OTEL_NODE_RESOURCE_DETECTORS:'env'});
  child=spawn(process.execPath,['--require',path.join(root,'examples/monitoring-node/monitoring-preload.cjs'),path.join(__dirname,'phase1b-http-app.cjs')],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  child.stderr.resume();
  const appPort=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Controlled HTTP app did not start')),90000);let output='';
    child.stdout.on('data',chunk=>{output+=String(chunk);const match=output.match(/Phase1B port=(\d+)/);if(match){clearTimeout(timer);resolve(Number(match[1]));}});
    child.once('error',()=>{clearTimeout(timer);reject(new Error('Controlled app spawn failed'));});
    child.once('exit',()=>{clearTimeout(timer);reject(new Error('Controlled app exited before readiness'));});
  });
  for(const [route,status] of [['ok',200],['failure',500],['slow',200]]){
    const response=await fetch(`http://127.0.0.1:${appPort}/${route}`);assert.equal(response.status,status);await response.arrayBuffer();
  }
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){
    const count=await service.query("select count(*)::integer n from public.monitoring_spans where project_id=$1 and service_name='phase1b-http-test'",[project.id]);
    if(count.rows[0].n===3)break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const base=`/api/monitoring/projects/${project.id}`;
  const filters='service=phase1b-http-test&environment=test&range=1h';
  const response=await f.request(`${base}/performance?${filters}`);assert.equal(response.status,200);
  const report=await response.json();assert.equal(report.summary.requests,3);assert.equal(report.summary.successful,2);assert.equal(report.summary.server_errors,1);
  assert.deepEqual(report.endpoints.map(e=>e.http_route).sort(),['/failure','/ok','/slow']);
  assert.ok(report.endpoints.find(e=>e.http_route==='/slow').average_ms>=200);
  const search=await(await f.request(`${base}/search?${filters}`)).json();assert.equal(search.spans.length,3);
  for(const span of search.spans){assert.match(span.trace_id,/^[0-9a-f]{32}$/);assert.match(span.span_id,/^[0-9a-f]{16}$/);assert.ok(span.duration_ms>=0);assert.equal(span.environment,'test');}
  assert.equal(search.spans.find(s=>s.http_route==='/failure').http_status,500);
  const trace=await(await f.request(`${base}/search?trace_id=${search.spans[0].trace_id}&range=1h`)).json();assert.equal(trace.spans.length,1);
  assert.equal((await(await f.request(`${base}/performance?service=phase1b-http-test&environment=production`)).json()).summary.requests,0);
  assert.equal((await(await f.request(`${base}/performance?service=not-received`)).json()).summary.requests,0);
  assert.equal((await f.request(`${base}/performance?${filters}`,{user:'other-owner'})).status,404);
  assert.equal((await f.request(`${base}/search`,{user:null})).status,401);
  assert.deepEqual((await service.query('select public.monitoring_investigate_v1($1,$2,$3,1,null,$4) result',[project.id,'other-owner',{start:new Date(Date.now()-3600000).toISOString(),end:new Date().toISOString()},'search'])).rows[0].result,{error:'not_found'});
  assert.equal((await f.request('/otlp/v1/traces',{user:null,method:'POST',body:{resourceSpans:[]},headers:{'x-to-project-key':'to_live_'+'z'.repeat(43)}})).status,401);
  t.diagnostic('Real HTTP success/500/250ms-delay spans; official safe exporter; actual loopback PostgreSQL persistence and RPCs. Management projection uses the fixture adapter, not hosted PostgREST. Zero production requests.');
});
