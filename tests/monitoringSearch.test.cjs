'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { searchOptions, nextCursor } = require('../monitoring-search.cjs');
const { fixture, register } = require('./helpers/monitoringFixture');
test('search validation bounds retention and binds cursors to project, user and filters', () => {
  process.env.JWT_SECRET = 'isolated-search-test';
  const now = Date.now(), query = { start: new Date(now-3600000).toISOString(), end: new Date(now).toISOString(), service: 'api' };
  const options = searchOptions(query, 'project-a', 'owner-a', now);
  const cursor = nextCursor({ at: query.start, id: '11111111-1111-4111-8111-111111111111' }, options.scope);
  assert.ok(searchOptions({ ...query, cursor }, 'project-a', 'owner-a', now).cursor);
  for (const [project,owner,change] of [['project-b','owner-a',{}],['project-a','owner-b',{}],['project-a','owner-a',{service:'other'}],['project-a','owner-a',{limit:'100'}]]) {
    assert.throws(() => searchOptions({ ...query, ...change, cursor }, project, owner, now), /cursor/);
  }
  for (const patch of [{limit:'101'},{range:'all'},{endpoint:'/users?secret=1'},{trace_id:'0'.repeat(32)},{min_duration:'NaN'},{service:['a','b']},{sort:'sql'},{start:'2000-01-01'}]) {
    assert.throws(() => searchOptions({ ...query, ...patch }, 'a','b',now));
  }
  const expired = jwt.sign({ scope: options.scope }, process.env.JWT_SECRET, { audience:'monitoring-search', expiresIn:-1 });
  assert.throws(() => searchOptions({ ...query, cursor:expired },'project-a','owner-a',now), /cursor/);
});
test('historical API authorizes before RPC and signs database cursors', async t => {
  const f = await fixture(); t.after(f.close);
  const { project } = await register(f);
  const rpc = f.supabase.rpc.bind(f.supabase); const calls=[];
  f.supabase.rpc = (name,args) => {
    if(name !== 'monitoring_investigate_v1') return rpc(name,args);
    calls.push(args);
    return { abortSignal: async () => ({ data: { spans:[], next_cursor:{ at:new Date().toISOString(),id:project.id } } }) };
  };
  const path = `/api/monitoring/projects/${project.id}/search`;
  assert.equal((await f.request(path,{user:null})).status,401);
  assert.equal((await f.request(path,{user:'other'})).status,404);
  assert.equal(calls.length,0);
  assert.equal((await f.request(`${path}?limit=101`)).status,400);
  const response=await f.request(path); assert.equal(response.status,200);
  const result=await response.json(); assert.equal(typeof result.next_cursor,'string');
  assert.equal(calls[0].p_owner_user_id,'owner-a'); assert.equal(calls[0].p_project_id,project.id);
  assert.match(result.coverage,/sampling/);
});
