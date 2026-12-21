// 只使用合成身份、内存目录和模拟时钟。禁止回落到真实网络或桌面命令。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as settle} from 'node:timers/promises';
import {createNasMainWorkspace,nasErrorText} from '../public/workbench/nas-main-workspace.js';
import {createNasApiClient,NasApiError} from '../public/workbench/nas-api-client.js';
import {createLazyWorkspace} from '../public/workbench/lazy-workspace.js';

const rows=Array.from({length:2570},(_,i)=>({shopId:'jonsbo',id:'fixture-'+i,parts:[],actualGoodsIds:[]}));
const replies={
 settings:{configured:true,main_editor:true,endpoint_id:'test'},
 me:{ok:true,uid:'operator',workspace_id:'test',shops:[{shop_id:'jonsbo',role:'operations'}],
  shop_capabilities:{jonsbo:{data_source:'jonsbo_live'}}},
 'workspace-index':{ok:true,data:{revision:'test',summaries:rows}},
 'workspace-catalog':{ok:true,data:{shopSettings:{jonsbo:{}},costSource:[],sourceCatalog:[]}}
};
const failure=(status,error)=>Response.json({ok:false,error},{status});
const timeout=()=>failure(504,'REQUEST_TIMEOUT');
const unavailable=()=>failure(503,'SERVICE_UNAVAILABLE');
const hang=({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));

function fixture(t,intercept,webLite=false){
 t.mock.timers.enable({apis:['setTimeout','Date'],now:0});
 const calls=[],progress=[],changes=[];
 const nativeRequest=async(path,options)=>{
  const key=path.split('?')[0].split('/').at(-1);
  const entry={key,path,...options,time:Date.now()};
  calls.push(entry);
  return intercept(entry)??Response.json(replies[key]);
 };
 const workspace=createNasMainWorkspace({nativeRequest,webLite,requestedShop:'jonsbo',detailCache:null,
  storage:{removeItem:key=>changes.push(key)},onStartupProgress:text=>progress.push(text)});
 const lazy=createLazyWorkspace({request:workspace.request});
 const start=()=>Promise.all([lazy.refresh(),workspace.request('/api/session')]).then(([head])=>head);
 const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
 const times=key=>calls.filter(call=>call.key===key).map(call=>call.time);
 return {workspace,calls,progress,changes,start,tick,times,lazy};
}

for(const [key,fail,duration] of [['me',hang,15000],['workspace-index',timeout,0],['workspace-catalog',unavailable,0]]){
 for(const count of [1,2])test('乔思伯 2570 套，'+key+' 在第 '+count+' 次重试恢复',async t=>{
  let remaining=count;
  const f=fixture(t,entry=>entry.key===key&&remaining-->0?fail(entry):null,key==='me');
  const result=f.start();
  await settle();
  for(let i=1;i<=count;i++){
   if(duration)await f.tick(duration);
   assert.match(f.progress.at(-1),new RegExp(i+' 秒后重试'));
   await f.tick(i*1000-1);
   assert.equal(f.times(key).length,i);
   await f.tick(1);
  }
  assert.equal((await result).summaries.length,2570);
  assert.deepEqual(f.times(key),[0,1000+duration,3000+2*duration].slice(0,count+1));
  assert.equal(f.calls.length,4+count);
  assert.ok(f.calls.every(call=>call.method==='GET'));
  assert.ok(f.calls.every(call=>Boolean(call.nasStartupRead)===(call.key!=='settings')));
 });
}

test('三次耗尽后手动重新载入，后续日常刷新不重试',async t=>{
 let fail=true;
 const f=fixture(t,e=>fail&&e.key==='workspace-catalog'?unavailable():null);
 const result=assert.rejects(f.start(),error=>{
  assert.match(nasErrorText(error,[],{loading:true}),/服务端暂时不可用.*重新载入/);
  assert.match(nasErrorText(error),/查询原回执/);
  return true;
 });
 await settle();await f.tick(1000);await f.tick(2000);await result;
 assert.deepEqual(f.times('workspace-catalog'),[0,1000,3000]);
 fail=false;
 assert.equal((await f.start()).summaries.length,2570);
 fail=true;
 await assert.rejects(f.lazy.refresh(),{code:'SERVICE_UNAVAILABLE'});
 await assert.rejects(f.workspace.refreshDependencies(),{code:'SERVICE_UNAVAILABLE'});
 assert.equal(f.times('workspace-catalog').length,6);
 assert.ok(f.calls.slice(-3).every(call=>!call.nasStartupRead));
});

for(const action of ['close','refresh'])for(const phase of ['等待','在途']){
 test(action+' 取消'+phase+'，旧世代不发布目录、不重绑身份',async t=>{
  let first=true,release;
  const f=fixture(t,e=>{
   if(!first||e.key!=='me')return;
   first=false;
   return phase==='等待'?timeout():new Promise(resolve=>{release=resolve;});
  });
  const previous=assert.rejects(f.start(),{name:'AbortError'});
  await settle();
  const signal=f.calls.at(-1).signal;
  const next=action==='close'?f.workspace.close():f.start();
  assert.equal(signal.aborted,true);
  release?.(failure(401,'UNAUTHENTICATED'));
  await previous;await next;await f.tick(60000);
  assert.equal(f.changes.length,action==='close'?0:1);
  assert.equal(f.times('me').length,action==='close'?1:2);
  assert.equal(f.lazy.index()?.summaries.length,action==='close'?undefined:2570);
  assert.equal(f.progress.length,phase==='等待'?1:0);
 });
}

test('目录失败时立即取消索引的在途请求或退避，不追加读取',async t=>{
 let indexSignal;
 const f=fixture(t,e=>{
  if(e.key==='workspace-index'){indexSignal=e.signal;return hang(e);}
  if(e.key==='workspace-catalog')return failure(403,'FORBIDDEN');
 });
 await assert.rejects(f.start(),{code:'FORBIDDEN'});
 assert.equal(indexSignal.aborted,true);
 await f.tick(60000);
 assert.equal(f.calls.length,4);
});

for(const [status,code] of [
 [401,'UNAUTHENTICATED'],[403,'MEMBER_CHANGED'],[403,'FORBIDDEN'],[409,'NAS_DEPLOYMENT_MISMATCH'],
 [503,'TLS_ERROR'],[503,'CERTIFICATE_ERROR'],[503,'RESPONSE_TOO_LARGE'],[413,'PAYLOAD_TOO_LARGE'],
 [400,'VALIDATION_FAILED'],[400,'INVALID_REQUEST'],[503,'INVALID_API_RESPONSE'],[503,'NETWORK_OR_RESPONSE_ERROR'],
 [503,'AUTH_UNAVAILABLE'],[502,'SERVICE_UNAVAILABLE'],[401,'REQUEST_TIMEOUT'],[503,'UNKNOWN_ERROR'],[0,'Exception']
])test('不重试 '+status+' '+code,async t=>{
 const f=fixture(t,e=>{
  if(e.key!=='me')return;
  if(!status)throw Error('unexpected');
  return failure(status,code);
 });
 await assert.rejects(f.start(),error=>{
  assert.equal(error.code,status?code:'NETWORK_OR_RESPONSE_ERROR');
  assert.doesNotMatch(nasErrorText(error,[],{loading:true}),/服务端未返回可读原因/);
  return true;
 });
 assert.deepEqual(f.times('me'),[0]);
 assert.deepEqual(f.progress,[]);
});

test('旧版仅在拒绝分页参数时切换一次协议，普通 400 立即失败',async t=>{
 const f=fixture(t,e=>e.key==='workspace-index'?failure(400,'INVALID_REQUEST'):null);
 await assert.rejects(f.start(),{code:'INVALID_REQUEST'});
 const reads=f.calls.filter(e=>e.key==='workspace-index');
 assert.equal(reads.length,2);
 assert.match(reads[0].path,/index_format=page-v1/);
 assert.doesNotMatch(reads[1].path,/index_format/);
 assert.deepEqual(f.progress,[]);
});

test('保存、批量、销售同步、图片上传及非启动读各仅一次',async()=>{
 for(const fail of [timeout,unavailable]){
  const calls=[];
  const api=createNasApiClient({nativeRequest:async path=>{calls.push(path);return fail();}});
  for(const send of [()=>api.save('replace','id',{}),()=>api.workspaceWrite('configurations',{}),
   ()=>api.workspaceWrite('costs',{}),()=>api.salesPublish({}),()=>api.uploadImage({})]){
   await assert.rejects(send(),{code:'SAVE_STATUS_UNKNOWN'});
  }
  for(const read of [()=>api.me(),()=>api.workspaceIndex(),()=>api.workspaceCatalog(),()=>api.costSyncSnapshot()])
   await assert.rejects(read(),NasApiError);
  assert.equal(calls.length,9);
  assert.equal(new Set(calls).size,9);
 }
});

test('2570 套分页只重读失败的第二页，完整快照通过前不发布',async t=>{
 const offsets=[];
 const f=fixture(t,e=>{
  if(e.key!=='workspace-index')return;
  const offset=Number(new URL(e.path,'https://fixture.invalid').searchParams.get('index_offset'));
  offsets.push(offset);
  if([1,3,4].includes(offsets.length))return timeout();
  const next=offset===0?1500:null;
  return Response.json({ok:true,data:{revision:'1',summaries:rows.slice(offset,next??rows.length),
   indexPage:{format:'page-v1',shop:'jonsbo',snapshot:'a'.repeat(64),total:rows.length,offset,next}}});
 });
 const result=f.start();
 await settle();
 assert.equal(f.lazy.index(),null);
 await f.tick(1000);await f.tick(1000);await f.tick(2000);
 assert.equal((await result).summaries.length,2570);
 assert.deepEqual(offsets,[0,0,1500,1500,1500]);
 assert.deepEqual(f.times('workspace-index'),[0,1000,1000,2000,4000]);
});

// 首页协商不多占尝试，也不能重置已经使用的退避次数。补测第二次才切换协议。
for(const statuses of [[504,504,400,504],[504,504,400,200],[400,504,504,200],[400,504,504,504],[504,400,504,200]]){
 test('首页协议共用预算 '+statuses.join(','),async t=>{
  const reads=[];
  const f=fixture(t,e=>{
   if(e.key!=='workspace-index')return;
   reads.push(e);
   const status=statuses[reads.length-1]??504;
   return status===400?failure(400,'INVALID_REQUEST'):status===504?timeout():null;
  });
  const outcome=f.start().catch(error=>error);
  await settle();
  // 多推进一轮时钟，旧逻辑会在这里多发两次请求。
  for(const ms of [1000,2000,1000,2000])await f.tick(ms);
  const result=await outcome;
  const fallback=statuses.indexOf(400),times=[0,1000,3000];
  times.splice(fallback,0,times[fallback]);
  const path='/api/v1/operations/workspace-index?shop_id=jonsbo';
  t.diagnostic(JSON.stringify({times:f.times('workspace-index'),progress:f.progress}));
  assert.deepEqual(f.times('workspace-index'),times);
  assert.deepEqual(reads.map(r=>[r.method,r.path]),statuses.map((_,i)=>['GET',path+(i<=fallback?'&index_format=page-v1':'')]));
  assert.deepEqual(f.progress,[
   '配置索引读取超时，1 秒后重试（2/3）…','正在重新读取配置索引（2/3）…',
   '配置索引读取超时，2 秒后重试（3/3）…','正在重新读取配置索引（3/3）…'
  ]);
  if(statuses.at(-1)===200)assert.equal(result.summaries.length,2570);
  else{
   assert.equal(result.code,'REQUEST_TIMEOUT');
   assert.equal(result.status,504);
   assert.equal(f.lazy.index(),null);
  }
 });
}
