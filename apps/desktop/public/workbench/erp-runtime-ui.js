/** 组件安装入口只调用原生签名通道；个人先行版在通道离线时仍可使用现有组件。 */
export const runtimeBannerHtml='<div class="erp-runtime-banner" data-runtime-banner hidden><span role="status"></span><button type="button" class="primary" hidden></button></div>';
export function bindRuntimeBanner(root,refreshSession,onAvailability=()=>{},{sync=false,blockOutdated=false}={}){
 const native=window.workbenchErpRuntime;
 if(!native)return;
 const banner=root.querySelector('[data-runtime-banner]'),button=banner.querySelector('button'),label=banner.querySelector('span');
 let revision=0,required=false,updated=false;
 const attached=()=>banner.isConnected&&root.closest('dialog')?.open;
 function draw(info){
  const missing=info.status==='missing',outdated=info.status==='outdated',offline=info.status==='unavailable';
  onAvailability(!required&&!missing&&(!offline||info.hasLocal)&&!(blockOutdated&&outdated),info.status);
  banner.hidden=!(required||missing||outdated||offline&&!info.hasLocal||sync&&updated);
  button.hidden=!(required||missing||outdated);
  button.disabled=false;button.textContent=missing?'一键安装组件':required?'重新检查并一键更新':'一键更新组件';
  if(sync){
   const blocking=blockOutdated?'，已暂停三店同步':'';
   label.textContent=missing?'本机缺少 ERP 组件'+blocking+'。':required||outdated
    ?'本机 ERP 组件版本过旧'+blocking+'。旧组件可能把无公司大库记录的商品成本写空、库存写为未知。'
    :updated?'ERP 组件已更新，可以重新读取同步预览。':info.message||'组件通道暂时不可用，请稍后再试。';
   banner.dataset.status=missing||required||outdated?'warning':updated?'ready':'unavailable';
  }else label.textContent=missing?'本机缺少 ERP 匹配组件，请安装后登录。':outdated?'ERP 匹配组件有可用更新。':info.message||'组件通道暂时不可用，请稍后再试。';
 }
 async function check(){
  const token=++revision;
  try{const info=await native('check');if(attached()&&revision===token)draw(info);}
  catch{if(attached()&&revision===token){banner.hidden=false;button.hidden=!required;label.textContent='暂时无法检查 ERP 组件版本。';onAvailability(!required);}}
 }
 async function installed(){
  if(!attached()){window.removeEventListener('erp-runtime-installed',installed);return;}
  await Promise.all([check(),refreshSession()]);
 }
 window.addEventListener('erp-runtime-installed',installed);
 root.closest('dialog')?.addEventListener('close',()=>window.removeEventListener('erp-runtime-installed',installed),{once:true});
 button.onclick=async()=>{
  if(button.disabled)return;
  ++revision;button.disabled=true;banner.setAttribute('aria-busy','true');label.textContent='正在下载、核验并安装 ERP 组件…';
  try{
   const info=await native('install');
   if(info.status==='ready'){required=false;updated=true;}
   if(attached())draw(info);
   if(info.status==='ready')window.dispatchEvent(new Event('erp-runtime-installed'));
  }catch(error){
   if(attached())label.textContent=typeof error==='string'?error:error?.message||'组件安装失败，请重试。';
  }finally{if(attached()){button.disabled=false;banner.removeAttribute('aria-busy');}}
 };
 // 字段校验和 NAS 拒绝也可触发更新入口，覆盖通道离线漏检。
 if(blockOutdated)onAvailability(false);
 void check();
 return {requireUpdate(){if(attached()){required=true;updated=false;draw({status:'outdated',hasLocal:true});}}};
}
