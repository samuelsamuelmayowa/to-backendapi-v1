'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const runnerRoot = process.env.LINUX_RUNNER_ROOT || process.cwd();
const base = process.env.RUNNER_SMOKE_URL || 'http://127.0.0.1:8090';
const { WebSocket } = require(path.join(runnerRoot,'node_modules/ws'));
const { createDocker } = require(path.join(runnerRoot,'linux-runner/docker'));
const { createWorkspaceManager } = require(path.join(runnerRoot,'linux-runner/workspaces'));
const env = Object.fromEntries(fs.readFileSync('/etc/to-linux-runner.env','utf8').trim().split('\n').map(line => { const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)]; }));
const docker=createDocker();
const manager=createWorkspaceManager({docker,env:{...env,LINUX_HOME_MB:'64'}});
const id = name => crypto.createHash('sha256').update('to-linux-deployment-smoke-'+name).digest('hex');
const first=id('a'),second=id('b');
(async()=>{
 try {
  await manager.ensure(first); await manager.ensure(second);
  await assert.rejects(manager.ensure(id('capacity')),error=>error.statusCode===429);
  console.log('PASS: Two-session capacity enforced.');
  const config=await docker.request('GET','/containers/to-linux-'+first+'/json');
  assert.equal(config.HostConfig.Runtime,'runsc');assert.equal(config.Config.User,'1000:1000');assert.equal(config.HostConfig.NetworkMode,'none');assert.equal(config.HostConfig.ReadonlyRootfs,true);
  console.log('PASS: gVisor, non-root user, network isolation and read-only root verified.');
  await docker.capture('to-linux-'+first,['bash','-lc','printf "persistent-student-a\\n" > /home/student/runner-smoke.txt']);
  const a=await manager.files(first,'/home/student/runner-smoke.txt');assert.equal(a.text,'persistent-student-a\n');
  const b=await manager.files(second,'/home/student');assert.ok(!b.entries.some(entry=>entry.name==='runner-smoke.txt'));
  console.log('PASS: Student home volumes are separate.');
  const quota=await docker.capture('to-linux-'+first,['bash','-lc','if dd if=/dev/zero of=/home/student/runner-quota-test.bin bs=1M count=65 status=none 2>/dev/null; then echo QUOTA_FAILED; else echo QUOTA_ENFORCED; fi; rm -f -- /home/student/runner-quota-test.bin']);
  assert.match(quota,/QUOTA_ENFORCED/);assert.ok(!quota.includes('QUOTA_FAILED'));
  console.log('PASS: Real writes above the configured disk quota are rejected.');
  await manager.stop(first);await manager.ensure(first);assert.equal((await manager.files(first,'/home/student/runner-smoke.txt')).text,'persistent-student-a\n');
  console.log('PASS: Saved file survives container stop/start.');
  const response=await fetch(base+'/workspaces/'+first+'/connect',{method:'POST',headers:{Authorization:'Bearer '+env.LINUX_RUNNER_SECRET}});assert.equal(response.status,200);
  const session=await response.json();const ticket=new URL(session.terminalUrl).search;
  await new Promise((resolve,reject)=>{
   const client=new WebSocket(base.replace(/^http/,'ws')+'/terminal'+ticket,{origin:'https://www.to-analytics.com'});
   let output='';const timeout=setTimeout(()=>{client.terminate();reject(new Error('Terminal smoke test timed out.'));},20000);
   client.on('message',(raw,binary)=>{
    if(!binary){if(JSON.parse(raw.toString()).type==='ready')client.send(JSON.stringify({type:'input',data:"printf 'RUNNER_WS_OK\\n'\r"}));return;}
    output+=raw.toString();if(output.includes('\r\nRUNNER_WS_OK\r\n')){clearTimeout(timeout);client.close();resolve();}
   });client.on('error',error=>{clearTimeout(timeout);reject(error);});
  });
  console.log('PASS: Authenticated WebSocket terminal executes a Bash command.');
 } finally { await manager.stop(first); await manager.stop(second); }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
