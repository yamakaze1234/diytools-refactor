import {createNasApiClient,nasShopIds,nasWorkbenchEndpoint} from './nas-api-client.js';
import {readSalesRecoveryRecord,SALES_PROTOCOL,salesRecoveryLockKey,salesRecoveryOutcome,salesRecoveryStorageKey} from './sales-recovery-record.js';

const shopLabels={intel:'英特尔',gigabyte:'技嘉',jonsbo:'乔思伯'};
const statusText={
 prepared:'服务端仍在等待原操作收尾。确认撤销后，维护表将按原文件指纹恢复。',
 complete:'服务端已提交原操作，可以核验维护表并结清本机记录。',
 rejected:'服务端已拒绝原操作，可以核验并恢复原维护表。',
 canceled:'服务端已撤销原操作，可以核验并恢复原维护表。',
};
const unknown='暂未确认原操作状态，原操作号和维护表已保留。请使用原账号连接原 NAS 后重查。';

// 从原生会话确定范围，无需编辑器身份、配置目录或店铺切换。
export async function createStartupSalesRecovery({nativeRequest,storage,locks,settleSheet}){
 const response=await nativeRequest('/sales-recovery-context',{method:'GET'});
 if(!response.ok)return null;
 const {endpoint_id:endpoint,deployment_id:deployment,actor}=await response.json();
 if(typeof endpoint!=='string'||!endpoint||deployment!==null&&typeof deployment!=='string'||
  !Array.isArray(actor)||actor.length!==2||!actor.every(value=>typeof value==='string'&&value))return null;
 const byShop=new Map(nasShopIds.map(shop=>{
  const scope=JSON.stringify([nasWorkbenchEndpoint(endpoint,shop),JSON.stringify(actor)]);
  return [shop,{scope,key:salesRecoveryStorageKey({scope,deployment,shop,actor})}];
 }));
 const shops=()=>nasShopIds.filter(shop=>storage.getItem(byShop.get(shop).key)!=null);
 function withRecord(shop,operation,run){
  const location=byShop.get(shop);
  if(!location)throw Error('原操作的店铺无法核验。');
  if(!locks)throw Error('无法取得跨窗口销售同步锁，请重新打开桌面工作台。');
  return locks.request(salesRecoveryLockKey(location.scope,shop),async()=>{
   const record=readSalesRecoveryRecord(storage,location.key);
   if(!record)throw Error('此店没有本人待核对的本机原操作。');
   if(record.body.protocol!==SALES_PROTOCOL)throw Error('该记录由旧协议生成，请用原运营账号核对历史回执。原记录已保留。');
   const id=record.body.operation_id;
   if(operation&&operation!==id)throw Error('另一窗口已更新本机记录，请重新查询原操作。');
   const client=createNasApiClient({nativeRequest,shopId:shop});
   client.bindIdentity(...actor);
   async function outcome(cancel){
    try{return salesRecoveryOutcome(await client.salesRecovery(id,cancel),shop,id);}
    catch(error){
     if(error.status===401||error.code==='MEMBER_CHANGED')throw Error('登录状态已失效或账号已切换。请重新打开桌面工作台并用原账号登录，原记录已保留。');
     if(error.code==='NAS_DEPLOYMENT_MISMATCH')throw Error('当前 NAS 部署与原操作不一致，原记录已保留。');
     throw Error(unknown);
    }
   }
   return run(id,outcome,location);
  });
 }
 return {
  shops,
  query:shop=>withRecord(shop,null,async(id,outcome)=>({shop,id,status:await outcome(false)})),
  settle(ticket){
   const {shop,id,status}=ticket;
   return withRecord(shop,id,async(_id,outcome,{key})=>{
    let latest=await outcome(false);
    // 用户已在恢复页看到待收尾状态并明确点击撤销，才允许发送 POST。
    if(latest==='prepared'&&status==='prepared')latest=await outcome(true);
    if(latest==='prepared')throw Error('原操作仍待收尾，请重新查询并确认。原记录已保留。');
    const settled=await settleSheet({shop,operationId:id,action:latest==='complete'?'commit':'rollback',expectedActor:actor});
    if(settled?.pending!==false)throw Error('维护表尚未确认结清，本机原操作已保留。');
    if(readSalesRecoveryRecord(storage,key)?.body.operation_id!==id)
     throw Error('另一窗口已更新本机记录，请重新查询。');
    storage.removeItem(key);
    return latest;
   });
  },
 };
}

export function mountStartupSalesRecovery(anchor,recovery){
 const doc=anchor.ownerDocument;
 const entry=doc.createElement('button');
 entry.type='button';
 entry.className='startup-sales-recovery-entry';
 entry.textContent='恢复原销售同步';
 const dialog=doc.createElement('dialog');
 dialog.className='startup-sales-recovery-dialog';
 dialog.setAttribute('aria-labelledby','startup-sales-recovery-title');
 dialog.innerHTML=`<section>
  <h2 id="startup-sales-recovery-title">恢复原销售同步</h2>
  <label class="field">原操作店铺<select></select></label>
  <p role="status" aria-live="polite"></p>
  <div class="actions"><button type="button" data-query>查询原操作</button>
  <button type="button" data-apply class="primary" hidden></button><button type="button" data-close>关闭</button></div>
 </section>`;
 const select=dialog.querySelector('select'),notice=dialog.querySelector('[role="status"]');
 const query=dialog.querySelector('[data-query]'),apply=dialog.querySelector('[data-apply]'),close=dialog.querySelector('[data-close]');
 let ticket=null,busy=false;
 function refreshEntry(){entry.hidden=!recovery.shops().length;}
 function refreshOptions(){
  const selected=select.value;
  select.replaceChildren(...recovery.shops().map(shop=>new Option(shopLabels[shop],shop)));
  if([...select.options].some(option=>option.value===selected))select.value=selected;
  query.disabled=!select.value;
 }
 function reset(){
  ticket=null;apply.hidden=true;
  notice.textContent=select.value?'':'当前账号和 NAS 连接没有本人待核对的原操作。';
 }
 async function showResult(run){
  if(busy)return;
  busy=true;query.disabled=select.disabled=apply.disabled=close.disabled=true;
  try{await run();}
  catch(error){ticket=null;apply.hidden=true;notice.textContent=error?.message||String(error);}
  finally{busy=false;query.disabled=!select.value;select.disabled=apply.disabled=close.disabled=false;}
 }
 entry.onclick=()=>{refreshOptions();reset();dialog.showModal();};
 select.onchange=reset;
 query.onclick=()=>void showResult(async()=>{
  reset();
  ticket=await recovery.query(select.value);
  notice.textContent=statusText[ticket.status];
  apply.textContent=ticket.status==='prepared'?'确认撤销原操作':'按回执核验维护表';
  apply.hidden=false;
 });
 apply.onclick=()=>void showResult(async()=>{
  if(!ticket)return;
  const outcome=await recovery.settle(ticket);
  refreshOptions();reset();
  notice.textContent=outcome==='complete'?'原销售操作和维护表已核验完成。':'已按原操作回执恢复维护表。';
 });
 close.onclick=()=>dialog.close();
 dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
 dialog.addEventListener('close',refreshEntry);
 doc.defaultView.addEventListener('storage',refreshEntry);
 refreshEntry();
 anchor.before(entry,dialog);
}
