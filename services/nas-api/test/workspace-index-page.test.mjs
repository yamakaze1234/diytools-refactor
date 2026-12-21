import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceIndexPage} from '../src/workspace-index-page.mjs';
import {createNasApiClient} from '../../../apps/desktop/public/workbench/nas-api-client.js';

const requestId='00000000-0000-0000-0000-000000000000',shop='intel',token='b'.repeat(64);
const args={requestId,shop,member:{workspaceId:'sandbox',uid:'viewer'},offset:0,snapshot:null};
const byteLength=data=>Buffer.byteLength(JSON.stringify({ok:true,data,request_id:requestId}));
const limit=4*1024*1024;
const meta={revision:'r1',preservesExplicitNumbering:true};
const row=(id,actualGoodsIds=[])=>({id,shopId:shop,parts:[],actualGoodsIds});
const page=(offset,summaries,next,override={})=>({...meta,summaries,
 indexPage:{format:'page-v1',shop,snapshot:token,offset,total:2,next},...override});
const reply=(data,status=200)=>Response.json(status===200?{ok:true,data}:{ok:false,error:data},{status});

test('索引分页按 UTF-8 和完整 HTTP 回执计入 4 MiB 上限',()=>{
 const entry={...row('a',['00042']),name:'中文配件',padding:''};
 const index={...meta,summaries:[entry]};
 const overhead=byteLength(workspaceIndexPage(index,args));
 entry.padding='x'.repeat(limit-overhead);
 assert.equal(byteLength(workspaceIndexPage(index,args)),limit);
 entry.padding+='x';
 assert.throws(()=>workspaceIndexPage(index,args),{code:'PAYLOAD_TOO_LARGE',status:413});
});

test('摘要绑定读取身份、业务版本和隐式货号变化',()=>{
 const rows=['a','b'].map(id=>({...row(id,['00042']),padding:'字'.repeat(800000)}));
 const index={...meta,summaries:rows};
 const first=workspaceIndexPage(index,args),snapshot=first.indexPage.snapshot;
 assert.equal(first.indexPage.next,1);
 assert.ok(byteLength(first)<limit);
 const last=workspaceIndexPage(index,{...args,offset:1,snapshot});
 assert.deepEqual(last.summaries,[rows[1]]);
 assert.equal(last.indexPage.next,null);
 const revised=[rows[0],{...rows[1],actualGoodsIds:[]}];
 for(const [alternate,scope] of [
  [{...index,summaries:revised},args],
  [{...index,revision:'r2'},args],
  [index,{...args,shop:'jonsbo'}],
  [index,{...args,member:{...args.member,uid:'another'}}],
  [index,{...args,member:{...args.member,workspaceId:'another'}}]
 ])assert.throws(()=>workspaceIndexPage(alternate,{...scope,offset:1,snapshot}),{code:'WORKSPACE_INDEX_CHANGED',status:409});
});

test('新客户端整份装配分页索引，保持前导零、20 位数字及空实际 BOM',async()=>{
 const requests=[];
 const first=row('a',['00042','12345678901234567890']),last=row('b');
 const client=createNasApiClient({nativeRequest:async(route,options)=>{
  assert.ok(options.headers['x-workbench-nas-owner']);
  const params=new URL(route,'https://fixture.invalid').searchParams;requests.push(params);
  return params.has('index_offset')?reply(page(1,[last],null)):reply(page(0,[first],1));
 }});
 client.bindIdentity('sandbox','viewer');
 assert.deepEqual(await client.workspaceIndex(),{...meta,summaries:[first,last]});
 assert.equal(requests[0].get('index_format'),'page-v1');
 assert.equal(requests[1].get('index_offset'),'1');
 assert.equal(requests[1].get('index_snapshot'),token);
});

test('旧端能力回退仅限首次 INVALID_REQUEST，保留缺字段语义',async()=>{
 const requests=[],legacy={revision:'r1',summaries:[{id:'a',parts:[]}]};
 const client=createNasApiClient({nativeRequest:async route=>{
  requests.push(route);
  return requests.length===1?reply('INVALID_REQUEST',400):reply(legacy);
 }});
 const index=await client.workspaceIndex();
 assert.deepEqual(index,legacy);
 assert.equal(Object.hasOwn(index.summaries[0],'actualGoodsIds'),false);
 assert.equal(requests[1],'/api/v1/operations/workspace-index?shop_id=intel');
 let tries=0;
 const forbidden=createNasApiClient({nativeRequest:async()=>{tries++;return reply('FORBIDDEN',403);}});
 await assert.rejects(forbidden.workspaceIndex(),{code:'FORBIDDEN'});
 assert.equal(tries,1);
});

test('混页、回退形状、缺少货号或不前进的分页结果均不发布',async()=>{
 const first=page(0,[row('a')],1),last=page(1,[row('b')],null);
 for(const bad of [
  {...last,indexPage:{...last.indexPage,snapshot:'a'.repeat(64)}},
  {...last,revision:'r2'}, {...last,indexPage:{...last.indexPage,shop:'jonsbo'}},
  {...last,indexPage:{...last.indexPage,offset:0}}, {...last,indexPage:{...last.indexPage,next:1}},
  {...last,summaries:[row('a')]}, {...last,summaries:[{id:'b',shopId:shop,parts:[]}]},
  {revision:meta.revision,summaries:[row('b')]}
 ]){
  let tries=0;
  const client=createNasApiClient({nativeRequest:async()=>reply(tries++===0?first:bad)});
  await assert.rejects(client.workspaceIndex(),{code:'INVALID_API_RESPONSE'});
  assert.equal(tries,2);
 }
});

test('索引分页期间取消或切换成员时放弃所有已读取页',async()=>{
 for(const reason of ['abort','member']){
  let begin,finish,called=0;
  const ready=new Promise(resolve=>{begin=resolve;});
  const inFlight=new Promise(resolve=>{finish=resolve;});
  const abort=new AbortController();
  const client=createNasApiClient({nativeRequest:async()=>{
   if(called++===0)return reply(page(0,[row('a')],1));
   begin();return inFlight;
  }});
  client.bindIdentity('sandbox','viewer');
  const reading=client.workspaceIndex({signal:abort.signal});
  const checked=assert.rejects(reading,reason==='abort'?{name:'AbortError'}:{code:'MEMBER_CHANGED'});
  await ready;
  if(reason==='abort')abort.abort();else client.bindIdentity('sandbox','another');
  finish(reply(page(1,[row('b')],null)));
  await checked;
 }
});

test('核对版本只传店铺和视图，拒绝缺失的摘要与跨账号响应',async()=>{
 let mode='ok';
 const client=createNasApiClient({shopId:'jonsbo',nativeRequest:async route=>{
  const params=new URL(route,'https://fixture.invalid').searchParams;
  assert.deepEqual(Object.fromEntries(params),{shop_id:'jonsbo',workspace_view:'revision'});
  if(mode==='switch')client.bindIdentity('sandbox','other');
  return reply({revision:mode==='invalid'?'':token});
 }});
 client.bindIdentity('sandbox','viewer');
 assert.deepEqual(await client.workspaceRevision(),{revision:token});
 mode='invalid';await assert.rejects(client.workspaceRevision(),{code:'INVALID_API_RESPONSE'});
 mode='switch';await assert.rejects(client.workspaceRevision(),{code:'MEMBER_CHANGED'});
});
