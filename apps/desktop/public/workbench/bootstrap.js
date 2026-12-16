/** 工作台启动入口：等待宿主桥接完成，再加载主界面，避免请求落到未准备好的本地接口。 */
import {observeEmptyErrors} from './ui-feedback.js';
observeEmptyErrors(document.body);
// The React host installs the local Tauri adapter before any workbench module runs.
/** 初始化桥接和工作台模块；启动失败时在页面提供可见错误。 */
async function start(){
 const params=new URLSearchParams(location.search),nas=params.get('workspace')==='nas';
 const message=document.querySelector('#login-message');
 let retry;
 function offerSalesRecovery(anchor){
  if(!nas||params.get('mode')==='web-lite'||!anchor||!window.workbenchLiteMaintenance)return;
  // 登录已由宿主完成。恢复入口独立于编辑器的启动和店铺授权。
  void import('./startup-sales-recovery.js').then(async ({createStartupSalesRecovery,mountStartupSalesRecovery})=>{
   const recovery=await createStartupSalesRecovery({
    nativeRequest:(path,options)=>fetch('/api/native-nas'+path,options),
    storage:localStorage,locks:navigator.locks,
    settleSheet:args=>window.workbenchLiteMaintenance('lite_maintenance_sales_settle',args),
   });
   if(recovery&&!window.workbenchStartupCancelled)mountStartupSalesRecovery(anchor,recovery);
  }).catch(error=>console.warn('销售同步恢复入口未能载入',error));
 }
 if(nas){
  document.querySelector('#login-title').textContent='正在打开 NAS 工作台';
  document.querySelector('#login-screen .hint').textContent='正在获取账号权限和店铺资料。';
  window.workbenchStartupProgress=text=>{if(!window.workbenchStartupCancelled)message.textContent=text;};
  window.workbenchStartupProgress('正在连接 NAS…');
  window.parent.postMessage({type:'workbench-loading'},location.origin);
  // 只重载工作台子页面，保留宿主登录状态；新文档拥有独立的请求和计时器。
  retry=document.createElement('button');
  retry.type='button';retry.textContent='重新载入';
  retry.onclick=()=>{
   retry.disabled=true;
   window.cancelWorkbenchStartup?.();
   window.workbenchStartupCancelled=true;
   location.reload();
  };
  message.after(retry);
 }
 try{
  if(window.parent===window||typeof window.parent.installWorkbenchBridge!=='function')throw Error('请从 DIY Tools 桌面工作台打开此页面');
  await window.parent.installWorkbenchBridge(window);
  if(window.workbenchStartupCancelled)return;
  await import('./app.js');
  if(window.workbenchStartupCancelled)return;
  if(!window.workbenchReady)throw Error(document.querySelector('#editor .error')?.textContent||'本机工作台载入失败');
  document.body.classList.remove('login-required');
  window.parent.postMessage({type:'workbench-ready'},location.origin);
  offerSalesRecovery(document.querySelector('#desktop-host-actions'));
  let previous=null;
  const check=()=>{const dirty=Boolean(window.workbenchHasPendingChanges?.());if(dirty!==previous){previous=dirty;window.parent.postMessage({type:'workbench-dirty',dirty},location.origin);}};
  check();setInterval(check,250);
 }catch(error){
  if(window.workbenchStartupCancelled)return;
  message.textContent=error.message;
  window.parent.postMessage({type:'workbench-error',message:error.message},location.origin);
  offerSalesRecovery(retry);
 }
}
start();
