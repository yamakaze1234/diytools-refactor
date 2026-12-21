import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {traceNasRequest,markNasResponse,timeNasDatabase} from '../src/request-timing.mjs';

test('慢请求按并发上下文分离，忽略快速请求及敏感字段，每次只记录一次',async()=>{
 const records=[];
 async function simulate(path,duration,finished){
  let time=0;
  const res=new EventEmitter();
  await traceNasRequest({url:'/api/v1/'+path+'?shop_id=intel&secret=private'},res,async()=>{
   await timeNasDatabase('acquire',async()=>{time+=10;});
   await timeNasDatabase('query',async()=>{time+=duration;});
   if(finished){
    markNasResponse('synthetic','private');
    res.headersSent=true;res.statusCode=200;time+=50;res.emit('finish');
   }
   res.emit('close');
  },{now:()=>time,report:r=>records.push(r)});
 }
 await Promise.all([simulate('operations/workspace-index',1500,true),simulate('me',50,true),simulate('auth/login',200,false)]);
 assert.equal(records.length,2);
 assert.equal(JSON.stringify(records).includes('private'),false);
 const {at,...index}=records.find(r=>r.route==='index');
 assert.ok(Number.isFinite(Date.parse(at)));
 assert.deepEqual(index,{shop:'intel',event:'nas_slow_request',route:'index',queryMs:1500,maxQueryMs:1500,queries:1,acquireMs:10,bytes:7,requestId:'synthetic',readyMs:1510,totalMs:1560,flushMs:50,status:200,finished:true});
 assert.equal(records.find(r=>r.route==='login').finished,false);
});
