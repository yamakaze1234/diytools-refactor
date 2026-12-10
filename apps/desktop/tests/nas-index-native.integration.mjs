// 真实 Rust 原生响应上限回归。使用回环 TLS、合成三店数据和独立验收宿主。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {resolve,join} from 'node:path';
import {createInterface} from 'node:readline';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {matchSidebarSearch} from '../public/workbench/sidebar-search.js';

const [fixture,out,exe,tlsKey,mode]=process.argv.slice(2);
if(!fixture||!out||!exe||!tlsKey)throw Error('需要合成 fixture、隔离验收目录、Rust 宿主和回环私钥');
const isolated=resolve(out);
await mkdir(join(isolated,'workbench-assets'),{recursive:true});
await mkdir(join(isolated,'uploads'),{recursive:true});
await writeFile(join(isolated,'source.json'),JSON.stringify({dataVersion:3,revision:0,configs:[],templates:[],logs:[],
 costSource:[],sourceCatalog:[],caseGallery:[],shopSettings:{}}),{flag:'wx'}).catch(error=>{if(error.code!=='EEXIST')throw error;});
const token=randomUUID(),pageLimit=4*1024*1024,nativeLimit=64*1024*1024,indexPath='/api/v1/operations/workspace-index';
const authority='https://127.0.0.1',qs='?shop_id=intel',actor=[fixtureWorkspace,fixtureActor];
const api=await startSourceAcceptance({fixture,root:join(isolated,'uploads'),authenticate:async header=>{
 assert.equal(header,'Bearer '+token);
 return {workspaceId:fixtureWorkspace,uid:fixtureActor};
}});
let host,server,legacyServer=false,changePart=false,boundaryBytes=0;
const wires=[];
try{
 const pending=[];
 host=spawn(exe,[],{windowsHide:true,stdio:['pipe','pipe','inherit'],
  env:{...process.env,DIYTOOLS_REVIEW_DIRECTORY:isolated}});
 host.stdin.on('error',error=>{while(pending.length)pending.shift().reject(error);});
 createInterface({input:host.stdout}).on('line',line=>pending.shift()?.resolve(JSON.parse(line)));
 const exited=new Promise(resolve=>host.once('exit',code=>{
  while(pending.length)pending.shift().reject(Error('原生验收宿主退出 '+code));
  resolve(code);
 }));
 const native=command=>new Promise((resolve,reject)=>{
  pending.push({resolve,reject});
  host.stdin.write(JSON.stringify(command)+'\n',error=>{if(error)reject(error);});
 });
 server=createServer({key:await readFile(tlsKey),cert:await readFile(join(isolated,'test-cert.pem'))},async(req,res)=>{
  try{
   const url=new URL(req.url,authority),isIndex=url.pathname===indexPath;
   if(isIndex&&legacyServer&&url.searchParams.has('index_format')){
    wires.push({status:400,legacy:true});
    res.writeHead(400,{'content-type':'application/json','x-workbench-deployment':fixtureDeployment});
    res.end(JSON.stringify({ok:false,error:'INVALID_REQUEST'}));
    return;
   }
   if(isIndex&&changePart&&Number(url.searchParams.get('index_offset'))>0){
    changePart=false;
    // 模拟同业务 revision 下的历史数据修正。分页必须识别摘要自身变化并拒绝拼接。
    await api.db.query("UPDATE intel_live.parts SET goodsid='00000000000000000071' WHERE configuration_id='budget-1' AND part_kind='actual' AND position=1");
   }
   if(isIndex&&boundaryBytes){
    const empty=JSON.stringify({ok:true,data:''});
    const text=JSON.stringify({ok:true,data:'a'.repeat(boundaryBytes-Buffer.byteLength(empty))});
    wires.push({status:200,bytes:Buffer.byteLength(text),boundary:true});
    res.writeHead(200,{'content-type':'application/json','x-workbench-deployment':fixtureDeployment});
    res.end(text);
    return;
   }
   const proxied=await fetch(api.url+req.url,{headers:{authorization:req.headers.authorization??'',
    'x-workbench-deployment':req.headers['x-workbench-deployment']??''}});
   const bytes=Buffer.from(await proxied.arrayBuffer());
   if(isIndex)wires.push({status:proxied.status,bytes:bytes.length,offset:Number(url.searchParams.get('index_offset')),
    paged:url.searchParams.has('index_format')});
   res.writeHead(proxied.status,{'content-type':'application/json','x-workbench-deployment':fixtureDeployment});
   res.end(bytes);
  }catch(error){res.writeHead(500);res.end(JSON.stringify({ok:false,error:'TEST_PROXY_ERROR'}));console.error(error);}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const base=authority+':'+server.address().port+'/';
 const raw=async (route,expectedActor=actor)=>{
  const value=await native({probe:'nas-index',base,route,expectedActor,token});
  return new Response(value.body,{status:value.status});
 };
 const client=createNasApiClient({nativeRequest:(path,options)=>{
  const owner=options.headers['x-workbench-nas-owner'];
  return raw(path,owner?JSON.parse(decodeURIComponent(owner)):null);
 }});
 client.bindIdentity(...actor);
 await api.db.exec("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel','budget-link')");
 for(const [from,to] of [[1,1500],[1501,3000],[3001,3500],...(mode==='baseline'?[]:[[3501,7999]])]){
  await api.db.query("INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,fields,design) "+
   "SELECT 'budget-'||n,'intel','budget-link','合成配置 '||n,'','',n+100,'{\"product\":\"合成预算链接\",\"productCategory\":\"测试\"}','{}' FROM generate_series($1::int,$2::int) n",[from,to]);
  await api.db.query("INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,attrs) "+
   "SELECT 'budget-'||n,kind,i,'line-'||i,'CPU',CASE WHEN i=1 AND n=1 AND kind='actual' THEN '00042' "+
   "WHEN i=1 AND n=3500 AND kind='actual' THEN '12345678901234567890' WHEN i=1 AND n=7999 AND kind='actual' THEN '98765432109876543210' "+
   "WHEN i=1 AND n=3499 AND kind='display' THEN '55555' ELSE '123456789012345678'||i END,'合成配件 '||i,1,'{}' "+
   "FROM generate_series($1::int,$2::int) n CROSS JOIN generate_series(1,8) i CROSS JOIN (VALUES('display'),('actual')) t(kind) "+
   "WHERE NOT (n=3499 AND kind='actual')",[from,to]);
  const start=wires.length,legacy=await raw(indexPath+qs,null);
  if(mode==='baseline'){
   const expected=to===3500?503:200;
   assert.equal(legacy.status,expected);
   console.log(JSON.stringify({baseline:true,rows:to+1,nativeStatus:legacy.status,wire:wires.at(-1)}));
   continue;
  }
  // 新原生端也能读超过单页预算的旧协议整份索引；旧协议仍省略实际货号。
  if(to===7999)assert(wires.at(-1).bytes>pageLimit);
  assert.equal(legacy.status,200);
  const {data:oldHead}=await legacy.json();
  assert.equal(oldHead.summaries.length,to+1);
  assert(oldHead.summaries.every(row=>!Object.hasOwn(row,'actualGoodsIds')));
  const head=await client.workspaceIndex(),measured=wires.slice(start);
  assert.deepEqual({...head,summaries:head.summaries.map(({actualGoodsIds,...row})=>row)},oldHead);
  assert.equal(head.summaries.length,to+1);
  assert(head.summaries.every(row=>Array.isArray(row.actualGoodsIds)));
  assert(measured.slice(1).every(wire=>wire.paged&&wire.bytes<=pageLimit));
  const ids=new Set(head.summaries.map(row=>row.id));assert.equal(ids.size,to+1);
  const fakeGroup=[{name:'合成',configs:head.summaries}];
  const matches=goods=>matchSidebarSearch(fakeGroup,goods).configs.map(row=>row.id);
  assert.deepEqual(matches('00042'),['budget-1']);
  if(to>=3500){
   assert.deepEqual(matches('12345678901234567890'),['budget-3500']);
   assert.deepEqual(matches('55555'),[]);
   assert.deepEqual(head.summaries.find(row=>row.id==='budget-3499').actualGoodsIds,[]);
  }
  if(to===7999)assert.deepEqual(matches('98765432109876543210'),['budget-7999']);
  console.log(JSON.stringify({rows:to+1,nativeLegacyStatus:legacy.status,revision:head.revision,wire:measured}));
  if(to===1500){
   legacyServer=true;
   const fallback=await client.workspaceIndex();
   assert.equal(fallback.revision,head.revision);
   assert(fallback.summaries.every(row=>!Object.hasOwn(row,'actualGoodsIds')));
   assert.equal(wires.at(-2).status,400);
   legacyServer=false;
   console.log(JSON.stringify({compatibility:'new-client-old-service',revision:fallback.revision,rows:fallback.summaries.length}));
  }
  if(to===3500){
   const first=await (await raw(indexPath+qs+'&index_format=page-v1')).json();
   assert(first.data.indexPage.next>0);
   const {snapshot,next}=first.data.indexPage;
   const wrongShop=await raw(indexPath+'?shop_id=gigabyte&index_format=page-v1&index_offset='+next+'&index_snapshot='+snapshot);
   assert.equal(wrongShop.status,409);
   const badMember=await raw(indexPath+qs+'&index_format=page-v1',[fixtureWorkspace,'another-member']);
   assert.equal(badMember.status,403);
   changePart=true;
   await assert.rejects(client.workspaceIndex(),{status:409,code:'WORKSPACE_INDEX_CHANGED'});
   assert.equal(changePart,false);
   const nextHead=await client.workspaceIndex();
   assert.equal(nextHead.revision,head.revision);
   assert(nextHead.summaries.find(row=>row.id==='budget-1').actualGoodsIds.includes('00000000000000000071'));
   console.log(JSON.stringify({snapshotChanged:409,wrongShop:409,wrongIdentity:403,unchangedBusinessRevision:nextHead.revision}));
   await api.db.query("UPDATE intel_live.parts SET goodsid='00042' WHERE configuration_id='budget-1' AND part_kind='actual' AND position=1");
  }
 }
 if(mode!=='baseline'){
  for(boundaryBytes of [nativeLimit,nativeLimit+1]){
   const response=await raw(indexPath+qs);
   const body=await response.json();
   if(boundaryBytes===nativeLimit){
    assert.equal(response.status,200);
    assert.equal(Buffer.byteLength(JSON.stringify(body)),boundaryBytes);
   }else{
    assert.equal(response.status,503);
    assert.deepEqual(body,{ok:false,error:'RESPONSE_TOO_LARGE',details:{limitBytes:nativeLimit}});
   }
   console.log(JSON.stringify({nativeBoundaryBytes:boundaryBytes,status:response.status}));
  }
 }
 host.stdin.end();
 assert.equal(await exited,0);
}finally{
 host?.stdin.end();
 if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
 await api.close();
}
