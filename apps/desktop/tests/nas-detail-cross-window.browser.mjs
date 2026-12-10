// 验证同一 Edge profile 的在途旧正文、落盘围栏与关窗重开。
import assert from 'node:assert/strict';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const [fixture,out]=process.argv.slice(2);
const origin=new URL(process.env.REACT_TEST_URL??'http://127.0.0.1:5298').origin;
if(!fixture||!out||new URL(origin).hostname!=='127.0.0.1')throw Error('需要隔离 fixture、输出目录和回环 Web 地址');
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(out,'cache-edge-profile-'));
const id='fixture-overlap',scope=['detail-cross-window',fixtureWorkspace,fixtureActor,'intel'];
const api=await startSourceAcceptance({fixture,root:join(out,'cache-uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
let context,lateStarted,release,held=false,oldIndex;
const reads=[];
const started=new Promise(resolve=>{lateStarted=resolve;});
const gate=new Promise(resolve=>{release=resolve;});
async function open(){
 context=await chromium.launchPersistentContext(profile,{channel:'msedge',headless:true});
 await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.fallback():route.abort());
 await context.route('**/detail-test',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>隔离详情缓存</title>'}));
}
async function page(label){
 const tab=await context.newPage();
 await tab.exposeFunction('nasTestSend',async(path,options)=>{
  if(path==='/settings')return {status:200,body:JSON.stringify({configured:true,main_editor:true,endpoint_id:scope[0],deployment_id:fixtureDeployment})};
  if(label==='D'&&path.includes('/workspace-index'))return {status:200,body:oldIndex};
  const response=await fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
  const body=await response.text();
  if(label==='A'&&path.includes('/workspace-index'))oldIndex=body;
  if(path.startsWith('/api/v1/operations/configurations/'+id)&&(!options?.method||options.method==='GET')){
   reads.push([label,JSON.parse(body).data?.version]);
   if(label==='A'&&!held){held=true;lateStarted();await gate;}
  }
  return {status:response.status,body};
 });
 await tab.goto(origin+'/detail-test');
 await tab.evaluate(async()=>{
  const {createNasMainWorkspace}=await import('/workbench/nas-main-workspace.js');
  const {createNasDetailCache}=await import('/workbench/nas-detail-cache.js');
  const {createNasDraftStorage}=await import('/workbench/nas-draft-storage.js');
  window.testCache=createNasDetailCache();
  window.testWorkspace=createNasMainWorkspace({nativeRequest:async(path,options)=>{
   const {status,body}=await window.nasTestSend(path,{method:options?.method,headers:Object.fromEntries(new Headers(options?.headers)),body:options?.body});
   return new Response(body,{status});
  },storage:localStorage,draftStorage:createNasDraftStorage(),requestedShop:'intel'});
  window.testHead=await testWorkspace.request('/api/workspace/index');
 });
 return tab;
}
const load=tab=>tab.evaluate(async id=>{
 const callbacks=[];let row;
 await testWorkspace.loadPriceDetails([id],{revision:testHead.revision,onRow(value){
  row=value;callbacks.push(value.name);testWorkspace.attach(value);
 }});
 return {row,callbacks,base:testWorkspace.configurationVersion(id)};
},id);
const disk=tab=>tab.evaluate(([scope,id])=>testCache.get(scope,id),[scope,id]);
try{
 await api.db.query('UPDATE intel_live.configurations SET version=9 WHERE configuration_id=$1',[id]);
 await open();
 const a=await page('A'),pending=load(a);
 await started;
 const b=await page('B'),before=await load(b);
 assert.equal(before.base,'9');
 const name='窗口 B 已保存的配置';
 const receipt=await b.evaluate(async({row,name})=>{
  const edit={...row,name};testWorkspace.stage(edit);return testWorkspace.submit(edit);
 },{row:before.row,name});
 assert.equal(receipt.version,'10');
 await api.db.exec(`UPDATE intel_live.costs SET version=version+1,erp=erp+4 WHERE goodsid='100001';
  UPDATE intel_live.sources SET version=version+1,attrs=attrs||'{"deletedAt":"2026-12-10T00:00:00Z"}' WHERE source_id='fixture-local';`);
 await b.evaluate(async()=>{window.testHead=await testWorkspace.request('/api/workspace/index');});
 const fresh=await load(b),latest=await disk(b);
 assert.equal(fresh.base,'10');
 assert.equal(latest?.source_archives['fixture-local'],true);
 assert.equal(latest.version,'10');
 // 接受滞后索引时，目录对账仍须保留 B 已持久化的 v10。
 const stale=await page('D');
 assert.deepEqual(await disk(stale),latest);
 release();
 const after=await pending;
 assert.equal(after.base,'10');
 assert.deepEqual(after.callbacks,[name]);
 assert.deepEqual(reads.filter(([label])=>label==='A'),[['A','9'],['A','10']]);
 assert.deepEqual(await disk(a),latest);
 await context.close();context=null;
 await open();
 const c=await page('C'),reopened=await load(c);
 assert.deepEqual(await disk(c),latest);
 assert.equal(reopened.base,'10');
 assert.deepEqual(reopened.callbacks,[name]);
 assert.ok(!reads.some(([label])=>label==='C'));
 console.log(JSON.stringify({passed:true,reads,lateBase:after.base,diskVersion:latest.version,reopenedBase:reopened.base}));
}finally{release();await context?.close();await api.close();}
