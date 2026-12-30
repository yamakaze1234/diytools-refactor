/** ERP 同步按钮入口：将可用操作绑定到宿主提供的同步流程。 */
import {formatStockTime} from './cq360-inventory.js';
import {bindCostSync} from './cost-sync-ui.js';
import {bindSqlSync} from './sql-sync-ui.js';

// 顶部进入成本来源选择，原公司数据库流程保留独立入口。
/** 连接顶部 ERP 操作与统一反馈，不在控件层自行保存业务数据。 */
export function bindErpSync(api){
 const button=document.querySelector('#erp-sync'),last=document.querySelector('#erp-last');
 const refresh=async()=>{try{let status;if(api.nas)status=await api.erpStatus();else{const response=await fetch('/api/erp-sync/status');status=await response.json();if(!response.ok)throw Error(status.error||'ERP 状态读取失败');}const success=status.lastSuccess;last.textContent=success?.stockUpdatedAt?(api.company?'ERP 库存 ':'SQL 库存 ')+new Date(success.stockUpdatedAt).toLocaleString('zh-CN'):success?.updatedAt?'上次同步 '+new Date(success.updatedAt).toLocaleString('zh-CN'):'库存 / ERP 尚未同步';last.title=last.textContent;}catch{last.textContent='库存 / ERP 尚未同步';last.title='公司数据库尚未完成同步';}};
 // 同一窗口上下分区，所有读取和应用共用互斥锁，避免预览互相覆盖。
 const dialog=document.querySelector('#dialog');let owner=null;
 // 标题在读取、保留预览和确认期间始终存在，两个时间只在这里显示。
 const stockIntro=api.formal?
  '<p class="erp-stock-times"><span>公司库存同步时间：</span><span id="erp-company-time"></span><span>工作台库存同步时间：</span><span id="erp-workbench-time"></span></p>':
  '<p>'+(api.readonly?'按授权读取公司库存，和本机配置样本核对。':'更新公司库存与 ERP 成本，保留核算成本。')+'</p>';
 const renderTimes=()=>{
  if(!api.formal||!dialog.querySelector('.erp-stock-times'))return;
  const times=api.companySyncTimes?.read();
  dialog.querySelector('#erp-company-time').textContent=api.company?(times?.company??'暂无记录'):'原 ERP SQL 未提供';
 };
 // 每次打开和确认成功后向服务端取时间。关闭重开或请求乱序时，旧响应不能覆盖新值。
 let clockRequest=0;
 const refreshStockTime=async()=>{
  if(!api.formal)return;
  const label=dialog.querySelector('#erp-workbench-time');
  if(!label)return;
  const token=++clockRequest;
  label.textContent='读取中…';
  let stamp;
  try{stamp=await api.readStockSyncTime();}catch{}
  if(token===clockRequest&&label.isConnected)label.textContent=formatStockTime(stamp);
 };
 const sectionApi=id=>({...api,inline:true,root:()=>document.querySelector('#'+id),
  canStart:()=>!owner||owner===id,
  busy:value=>{owner=value?id:null;if(!value&&id==='erp-stock-content')renderTimes();for(const node of dialog.querySelectorAll('.erp-sync-block'))node.disabled=value||!!(api.readonly&&node.id==='erp-cost-content');const close=dialog.querySelector('.dialog-title .close');if(close)close.disabled=value;},
  openDialog:(_title,html)=>{const root=document.querySelector('#'+id);if(root)root.innerHTML=html;},
 });
 dialog.addEventListener('cancel',event=>{if(owner)event.preventDefault();});
 const sql=bindSqlSync({...sectionApi('erp-stock-content'),receive:async result=>{const accepted=await api.receive(result);if(result?.committed)void refreshStockTime();await refresh();return accepted;}});
 const costs=bindCostSync(sectionApi('erp-cost-content'));
 const setup=()=>{
  if(owner)return;
  api.openDialog('ERP 同步',`<div id="erp-inline-shell" class="erp-sync-stack"><section><header class="erp-sync-heading"><h3>ERP 库存同步</h3>${stockIntro}</header><fieldset class="erp-sync-block" id="erp-stock-content"></fieldset></section><section><header class="erp-sync-heading"><h3>${api.readonly?'核算成本来源':'核算成本更新'}</h3><p>${api.readonly?'核算价沿用主机成本表及已设置的人工价。':'选择 Excel 表格，按 goods_id 更新。'}</p></header><fieldset class="erp-sync-block" id="erp-cost-content">${api.readonly?'':'<p>正在读取成本来源…</p>'}</fieldset></section></div>`);
  renderTimes();
  void refreshStockTime();
  sql.setup();
  if(!api.readonly)costs.setup();
  if(api.readonly)dialog.querySelector('#erp-cost-content').disabled=true;
 };
 button.disabled=false;button.title='ERP 库存同步与核算成本更新';button.onclick=setup;
 refresh();
 return {setup,refresh};
}
