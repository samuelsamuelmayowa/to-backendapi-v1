'use strict';
// Explicit loopback-only integration app. Never load a business .env or app.
const express=require('express');const http=require('node:http');
const {Client}=require('pg');
const api=require('../../examples/monitoring-node/node_modules/@opentelemetry/api');
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.PHASE2_DEPENDENCY_URL||''))throw new Error('Loopback dependency required');
const app=express();
app.get('/ok',(req,res)=>res.json({controlledTest:true}));
app.get('/failure',(req,res)=>res.status(500).json({controlledTest:true}));
app.get('/slow',(req,res)=>setTimeout(()=>res.json({controlledTest:true}),250));
app.get('/deep',async(req,res)=>{
  try {
    await api.trace.getTracer('phase2a-local').startActiveSpan('PRIVATE_OPERATION_NAME',async span=>{
      const client=new Client({host:'127.0.0.1',port:Number(process.env.PHASE2_DB_PORT),user:'postgres',password:process.env.PHASE2_DB_PASSWORD,database:'postgres'});
      try {
        await client.connect();await client.query('SELECT $1::integer /* PRIVATE_QUERY */',[1]);
        const fetched=await fetch(process.env.PHASE2_DEPENDENCY_URL+'/failed');await fetched.arrayBuffer();
        await new Promise((resolve,reject)=>http.get(process.env.PHASE2_DEPENDENCY_URL+'/ok',response=>{response.resume();response.on('end',resolve)}).on('error',reject));
        span.recordException(new TypeError('PRIVATE_EXCEPTION_MESSAGE'));span.setStatus({code:2,message:'PRIVATE_ERROR_MESSAGE'});
      } finally {await client.end();span.end();}
    });
    res.json({controlledTest:true});
  } catch {res.status(500).json({controlledTest:true,failed:true});}
});
const server=app.listen(0,'127.0.0.1',()=>console.log(`Phase2A port=${server.address().port}`));
process.on('SIGTERM',()=>server.close());

// The parent closes this pipe after consuming all HTTP responses. Closing
// keep-alives lets beforeExit flush and shut down the instrumented producer.
process.stdin.once('end',()=>{server.close();server.closeIdleConnections();});
process.stdin.resume();
