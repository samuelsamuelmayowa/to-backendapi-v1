'use strict';
// Required before Express and every database driver is loaded.
require('../../examples/monitoring-node/monitoring-preload.cjs');
const express=require('express');const app=express();
app.get('/operations',async(req,res,next)=>{try{
 const driver=process.env.TEST_DRIVER;
 if(driver==='mongodb'){
  const {MongoClient}=require('mongodb');const c=new MongoClient('mongodb://127.0.0.1:27018');await c.connect();try{const t=c.db('monitoring_test').collection('products');await t.insertOne({fixture:true});await t.find({fixture:true}).toArray();await t.updateMany({fixture:true},{$set:{updated:true}});await t.aggregate([{$match:{fixture:true}}]).toArray();await t.deleteMany({fixture:true});}finally{await c.close();}
 }else if(driver==='mongoose'){
  const m=require('mongoose');await m.connect('mongodb://127.0.0.1:27018/monitoring_test');try{const T=m.models.Product||m.model('Product',new m.Schema({fixture:Boolean}));await T.create({fixture:true});await T.find({fixture:true});await T.updateMany({fixture:true},{$set:{fixture:true}});await T.aggregate([{$match:{fixture:true}}]);await T.deleteMany({fixture:true});}finally{await m.disconnect();}
 }else if(driver==='pg'){
  const {Client}=require('pg');const c=new Client({host:'127.0.0.1',port:5433,user:'postgres',password:'local-test-only',database:'monitoring_test'});await c.connect();try{await c.query('SELECT $1::int',[1]);}finally{await c.end();}
 }else if(driver==='redis'){
  const c=require('redis').createClient({url:'redis://127.0.0.1:6380'});await c.connect();try{await c.set('monitoring-test','private-fixture');await c.get('monitoring-test');await c.del('monitoring-test');}finally{await c.quit();}
 }else{
  const name=driver==='mysql'?'mysql':'mysql2';const c=require(name).createConnection({host:'127.0.0.1',port:driver==='mariadb'?3308:3307,user:'root',password:'local-test-only',database:'monitoring_test'});
  try{await new Promise((resolve,reject)=>c.query('SELECT ?',[1],e=>e?reject(e):resolve()));}finally{c.end();}
 }
 res.json({ok:true});
}catch(e){next(e)}});
const server=app.listen(0,'127.0.0.1',()=>process.send?.({port:server.address().port}));
