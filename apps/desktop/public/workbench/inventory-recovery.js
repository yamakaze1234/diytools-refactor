// 改前资料与保存队列分离。每个计划仅写一次快照，确认后另存轻量回执索引。
import {assertStockOwner,stockProgress,stockLinkState} from './inventory-plan.js';
// 仅新建待执行任务。保存结束后通过独立的计划锁串行续建，不占用业务保存锁。
export function createStockRunner({vault,owner,tools,store,changed,lock=globalThis.navigator?.locks,stepMs=45000}){
 const running=new Map();
 const stop=id=>running.get(id)?.abort();
 const stopAll=()=>{for(const ctrl of running.values())ctrl.abort();};
 const execute=async(ticket,abandon=false)=>{
  const {planId:id,recordId,owner:scope}=ticket;
  if(!scope||owner()!==scope||running.has(id))return;
  const controller=new AbortController(),signal=controller.signal;
  running.set(id,controller);
  const active=()=>!signal.aborted&&running.get(id)===controller&&owner()===scope&&!expired(ticket);
  const run=async held=>{
   if(!held||owner()!==scope)return;
   const history=store(scope,ticket.shopId),record=await history.get(recordId);
   if(owner()!==scope||signal.aborted)return;
   if(!record?.stockPending||record.stockOwner!==scope||record.nasPlanId!==id||record.stockTicket?.proofDigest!==ticket.proofDigest)return;
   const total=record.stockTotal;
   const update=async fields=>{
    if(!await history.update(recordId,fields))throw Error('换图进度记录失败');
    if(owner()===scope)changed();
   };
   if(abandon){
    await vault.remove(ticket);
    await update({stockTicket:null,stockPending:false,stockNotice:'已放弃未生成的任务，已建项保留'});return;
   }
   let rows=record.stockReport||[];
   try{
    const api=tools();
    if(!api?.captureBatchBasis||!api.linkSavedBatch)throw Error('当前工作区没有换图权限或入口');
    if(expired(ticket))throw Error('改前快照已过期，请人工核对');
    const plan=await vault.restore(ticket,owner(),api.captureBatchBasis);
    if(!active())throw Error('已停止');
    await update({stockNotice:'正在生成待执行任务',...stockLinkState(rows,total)});
    const step=fn=>boundedStockStep(stepSignal=>{if(!active())throw Error('操作已停止');return fn(stepSignal);},signal,stepMs);
    const checkpoint=async completed=>{
     if(!active())throw Error('操作已停止');
     const byId=new Map(rows.map(r=>[r.pid,r]));
     for(const row of completed)byId.set(row.pid,row);
     rows=[...byId.values()];
     await update(stockLinkState(rows,total));
    };
    const result=await api.linkSavedBatch(plan,active,null,{signal,step,checkpoint});
    if(!active())throw Error('已停止');
    const ids=new Set(plan.batches.flatMap(b=>b.body.changes.map(c=>c.document.productId)));
    if(!result?.report||result.report.length!==total||!result.report.every(r=>ids.delete(r.pid))||ids.size)throw Error('换图报告不完整');
    rows=result.report.map(r=>r.status==='跳过'||r.status==='待查'||(['关联','已有'].includes(r.status)&&result.productIds?.includes(r.pid))?r:
     {...r,status:'待查',reason:'未确认任务落盘'});
    const pending=rows.some(r=>r.status==='待查');
    await update({...stockLinkState(rows,total),stockNotice:pending?'异常链接待核对，仅续建缺失项':'换图核对完成，未执行换图',
     stockPending:pending,stockTicket:pending?ticket:null});
    if(!pending)await vault.remove(ticket).catch(()=>update({stockNotice:'已核对，改前资料清理失败，将在到期时清理'}));
   }catch(error){
    const note=!active()&&!expired(ticket)?'已停止，保留已生成的任务':error.message;
    await update({...stockLinkState(rows,total),stockNotice:'换图待核对 · '+note});
   }
  };
  try{
   if(lock)await lock.request('stock-link:'+id,{ifAvailable:true},run);
   else await run(true);
  }finally{running.delete(id);if(owner()===scope)changed();}
 };
 return {execute,stop,stopAll,busy:id=>running.has(id)};
}

export const STOCK_TTL=7*24*60*60*1000;
export const expired=(intent,now=Date.now())=>!Number.isSafeInteger(intent?.expires)||intent.expires<=now||intent.expires>now+STOCK_TTL;
const keyOf=i=>[i.expires,i.owner,i.planId];
const digest=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(data))))).join('.');
export function stockVault(driver=globalThis.indexedDB,now=Date.now){
 let opening,timer;
 const open=()=>opening??=new Promise((resolve,reject)=>{
  const request=driver.open('diy-stock-before-v1',1);
  request.onupgradeneeded=()=>{for(const name of ['before','proof'])request.result.createObjectStore(name);};
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error);
 }).catch(error=>{opening=null;throw error;});
 async function tx(write,action){
  const db=await open();
  return new Promise((resolve,reject)=>{
   const t=db.transaction(['before','proof'],write?'readwrite':'readonly');
   let result;
   t.onabort=()=>reject(t.error||Error('库存改前资料存储失败'));
   t.oncomplete=()=>resolve(result?.result);
   try{result=action(t.objectStore('before'),t.objectStore('proof'));}catch(error){t.abort();reject(error);}
  });
 }
 async function sweep(){
  const next=await tx(true,(b,p)=>{
   const result={},req=b.openKeyCursor();
   req.onsuccess=()=>{
    const c=req.result;if(!c)return;
    if(c.key[0]>now()){result.result=c.key[0];return;}
    b.delete(c.key);p.delete(c.key);c.continue();
   };
   return result;
  });
  clearTimeout(timer);
  if(next){timer=setTimeout(()=>sweep().catch(()=>{}),Math.max(1,next-now()));timer.unref?.();}
 }
 const remove=i=>tx(true,(b,p)=>{b.delete(keyOf(i));p.delete(keyOf(i));});
 async function save(plan,basis){
  const i=plan.stockIntent;
  i.expires=now()+STOCK_TTL;
  // 仅保留关联校验必需的身份、版本和操作号。出图仍从实时已保存配置读取。
  const bodies=plan.batches.map(({body})=>({operation_id:body.operation_id,change_source:body.change_source,
   changes:body.changes.map(({id,action,expected_version,document:d})=>({id,action,expected_version,
    document:Object.fromEntries(['id','shopId','productId','spu','skuId','archived','deletedAt','productDraft','emptyLinkDraft','isTemplate','productCategory'].map(k=>[k,d[k]]))}))}));
  const data={basis,bodies};
  i.beforeDigest=await digest([keyOf(i),i.recordId,data]);
  await tx(true,b=>b.add(data,keyOf(i)));
  await sweep();
 }
 async function handoff(plan){
  const i=plan.stockIntent;
  if(!stockProgress(plan).complete||i.action!=='replace')throw Error('保存回执尚未齐全');
  if(expired(i,now()))return false;
  const results=plan.batches.map(({result:r})=>({shop_id:r.shop_id,operation_id:r.operation_id,kind:r.kind,
   changes:r.changes.map(({configuration_id,version,operation_id,shop_id,archived,purged})=>({configuration_id,version,operation_id,shop_id,archived,purged}))}));
  i.proofDigest=await digest([i.beforeDigest,results]);
  const source=await tx(false,b=>b.get(keyOf(i)));
  if(!source||i.beforeDigest!==await digest([keyOf(i),i.recordId,source]))return false;
  if(!source.bodies.every((b,n)=>b.operation_id===plan.batches[n]?.body.operation_id&&
   b.changes.every((c,j)=>{const raw=plan.batches[n].body.changes[j];return raw?.id===c.id&&raw.expected_version===c.expected_version&&
    Object.keys(c.document).every(k=>raw.document[k]===c.document[k]);})))return false;
  return tx(true,(b,p)=>{
   const k=keyOf(i),req=b.getKey(k),out={result:false};
   req.onsuccess=()=>{if(req.result){p.put(results,k);out.result=true;}};
   return out;
  });
 }
 async function restore(intent,owner,capture){
  if(!owner||owner!==intent.owner||intent.action!=='replace')throw Error('账号归属不符');
  if(expired(intent,now())){await sweep();throw Error('改前快照已过期，请人工核对');}
  const data=await tx(false,b=>b.get(keyOf(intent))),results=await tx(false,(_,p)=>p.get(keyOf(intent)));
  if(!data||!results||intent.beforeDigest!==await digest([keyOf(intent),intent.recordId,data])||
    intent.proofDigest!==await digest([intent.beforeDigest,results]))throw Error('改前资料或保存回执缺失、已变化，请人工核对');
  const {basis,bodies}=data,versions=new Map(basis.before.map(c=>[c.id,c.nasVersion]));
  const plan={id:intent.planId,stockIntent:intent,kind:'configurations',total:basis.before.length,
   batches:bodies.map((body,n)=>({body,result:results[n],status:'done'}))};
  assertStockOwner(plan,owner);
  plan.replaceBasis=capture(plan,intent.shopId,basis.before,c=>c,id=>versions.get(id),'replace');
  if(!plan.replaceBasis||JSON.stringify(plan.replaceBasis)!==JSON.stringify(basis))throw Error('原计划换图基线不符');
  return plan;
 }
 return {save,handoff,restore,remove,sweep};
}

// 限制单次只读或绘图等待。超时后只放弃本次返回值，后台迟到的计算没有任务写入入口。
export function boundedStockStep(task,signal,milliseconds=45000){
 return new Promise((resolve,reject)=>{
  // 单链超时只取消本次绘制，不影响下一链。原生编码已开始时在回调边界丢弃结果。
  const ctrl=new AbortController();
  let closed=false;
  const end=(fn,value)=>{if(closed)return;closed=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);if(fn===reject)ctrl.abort(value);fn(value);};
  const stop=()=>end(reject,Error('已停止生成'));
  const timer=setTimeout(()=>end(reject,Error('当前链接等待超时，待核对')),milliseconds);
  if(signal?.aborted)return stop();
  signal?.addEventListener('abort',stop,{once:true});
  Promise.resolve().then(()=>{ctrl.signal.throwIfAborted();return task(ctrl.signal);}).then(v=>end(resolve,v),e=>end(reject,e));
 });
}
