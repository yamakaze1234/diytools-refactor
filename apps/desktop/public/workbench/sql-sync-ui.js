/** 公司 SQL 只读同步界面：管理本机连接资料、生成更新预览，并在确认后应用。 */
import {bindRuntimeBanner,runtimeBannerHtml} from './erp-runtime-ui.js';
import {isOutdatedErp,outdatedErpMessage} from './erp-sync.js';
import {erpPriceFilters,erpPreviewRows,filterErpPreview} from './erp-preview-filters.js';

const esc=value=>String(value??'未知').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const savedConnectionMessage='已保存本机加密连接；留空密码即可直接读取。';
const companyDiffLabels=['最终可销','待入可销','ERP 单价成本'];
const stockNumber=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:20});
const costNumber=new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY'});
const costDeltaNumber=new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY',signDisplay:'exceptZero'});
const priceLabels=new Map(erpPriceFilters);

// 公司库存预览只比较库存和 ERP 单价，核算价继续走现有维护入口。
function companyDiffRow({row,price}){
 const values=[[row.before,row.after],[row.incomingBefore,row.incomingAfter]];
 if(price)values.push([price.from===null?null:price.from/100,price.to===null?null:price.to/100]);
 const cells=values.map(([before,after],index)=>{
  const isPrice=index===2;
  const format=isPrice?costNumber:stockNumber;
  const changed=isPrice?price.cents!==null&&price.cents!==0:
   Number.isFinite(before)&&Number.isFinite(after)&&before!==after;
  const value=(label,number,raw,hint,highlight=false)=>{
   const known=Number.isFinite(number);
   const precision=isPrice&&known&&Number.isFinite(raw)&&number!==raw?'原始值 '+stockNumber.format(raw):'';
   const title=[hint,precision].filter(Boolean).join(' · ');
   return `<span class="company-diff-value${highlight?' is-changed':''}"${title?` title="${esc(title)}"`:''}>
    <small>${label}</small><span class="${known?'':'is-unknown'}">${known?esc(format.format(number)):'未知'}</span>
   </span>`;
  };
  const afterHint=changed?'与本机样本数值不同':index===0?row.stockReason:'';
  const delta=isPrice?`<small class="company-diff-delta" data-direction="${price.kind}">${priceLabels.get(price.kind)}${price.cents===null?'':' · '+esc(costDeltaNumber.format(price.cents/100))}</small>`:'';
  return `<td role="cell"${isPrice?' class="company-diff-price"':''}><span class="company-diff-cell-label" aria-hidden="true">${companyDiffLabels[index]}</span>
   ${value('原',before,row.erpBefore,'')}${value('新',after,row.erpAfter,afterHint,changed)}${delta}</td>`;
 }).join('');
 return `<tr role="row"><td class="company-diff-part" role="cell"><strong>${esc(row.name||'未知配件')}</strong>
  <small>货号 <span>${esc(row.goodsId)}</span>${row.partType?` · ${esc(row.partType)}`:''}${row.area?` · ${esc(row.area)}`:''}</small></td>${cells}</tr>`;
}

// Adapted from the original SQL dialog. Passwords live only in this dialog/request.
/** 绑定连接、预览与确认入口；业务更新通过受控本机接口执行。 */
export function bindSqlSync(api){
 const dialog=document.querySelector('#dialog');let generation=0,applying=false,retained=null,reading=false,readError='';
 const context=()=>api.context?.();
 // 随包只读组件由原生层校验，隔离版不探测线上组件更新。
 const runtime=!api.bundledWorker&&!api.company&&globalThis.window?.workbenchErpRuntime?runtimeBannerHtml:'';
 const mountRuntime=(onAvailability,refresh=async()=>{})=>runtime?bindRuntimeBanner(api.root?.()??dialog.querySelector('#dialog-body')??dialog,refresh,onAvailability,{sync:true,blockOutdated:!!api.sharedCosts}):null;
 const errorMessage=error=>isOutdatedErp(error)?outdatedErpMessage+(error.nasPlanId?' 请在「服务端批量操作」核对并结束剩余批次。':''):(api.errorText?.(error)??error.message);
 const unchanged=stamp=>stamp===context()&&!api.hasPending?.();
 const request=api.sqlRequest|| (async(path,data)=>{const response=await fetch('/api/sql-sync/'+path,data===undefined?{signal:AbortSignal.timeout(15000)}:{...(path==='preview'?{signal:AbortSignal.timeout(90000)}:{}),method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const result=await response.json();if(!response.ok)throw Error(result.error||'数据库服务不可用');return result;});
 const lockClose=locked=>{applying=locked;const close=dialog.querySelector('.dialog-title .close');if(close)close.disabled=locked;};
 dialog.addEventListener('cancel',event=>{if(applying)event.preventDefault();});
 dialog.addEventListener('close',()=>{generation++;const input=dialog.querySelector('#sql-password');if(input)input.value='';lockClose(false);});
 function setup(){
  if(applying)return;
  // 查询及预览属于工作台会话，关闭共享弹窗只释放界面，不丢弃查询结果。
  if(retained){showPreview(retained.plan,retained.stamp);return;}
  if(reading){api.openDialog('ERP同步 · 后台读取', '<p id="sql-read-wait" role="status">正在后台读取 ERP 库存，关闭后仍会保留预览结果。稍后重新打开即可继续。</p>');return;}
  const token=++generation;let busy=false,formEdited=false,savedSettings=null,settings={server:'',port:1433,database:'',user:'',encrypt:true,trustServerCertificate:false};
  api.openDialog('ERP同步 · 公司数据库',`${runtime}<p class="hint">只读库存目录，先预览差异，再更新${api.sharedCosts?'三店工作区':api.nas?'英特尔工作区':'本机'} ERP 成本与可销数。</p><form id="sql-connection-form">${api.company?`<details id="sql-connection-details"><summary>数据来源</summary><div class="form-grid"><p><strong>公司库存视图</strong><br>按当前店铺与授权项目组读取</p></div></details>`:`<details id="sql-connection-details" open><summary>连接设置</summary><div class="form-grid">${[['server','服务器'],['port','端口'],['database','数据库'],['user','只读账号']].map(([key,label])=>`<label class="field">${label}<input id="sql-${key}" name="${key}" value="${esc(settings[key])}" required ${key==='port'?'type="number" min="1" max="65535"':'autocomplete="off"'}></label>`).join('')}<label class="field">密码<input id="sql-password" type="password" autocomplete="off" required></label></div><label><input id="sql-encrypt" type="checkbox" checked> 加密连接</label> <label><input id="sql-trust" type="checkbox"> 信任服务器证书（公司自签证书时使用）</label><label style="display:block;margin-top:10px"><input id="sql-remember" type="checkbox" checked> 在本机加密保存${api.nas?'连接':'并自动填入'}</label><button id="sql-forget" type="button">清除本机保存的连接</button></details>`}<p id="sql-message" role="status" class="hint"></p><div class="actions"><button type="button" id="sql-cancel">取消</button><button type="submit" class="primary" id="sql-read" disabled>读取并预览</button></div></form>`);
  const form=document.querySelector('#sql-connection-form'),message=form.querySelector('#sql-message');if(readError)message.textContent=readError;
  if(api.company){
   form.previousElementSibling.textContent=api.readonly?'预览公司库存与配置样本的差异。':
    api.companyLocalEdits?'预览后可更新本机副本的库存和 ERP 单价。':form.previousElementSibling.textContent;
   // 正式授权由原生层校验，不接受人为选择的项目组。
   if(api.formal)form.previousElementSibling.textContent='从公司库存读取最终可销、待入可销与单价成本。确认后更新三店工作区，保留核算价。';
   else {
   const field=document.createElement('label');field.textContent='项目组 ';
   const select=document.createElement('select');select.name='group';
   select.add(new Option('不指定项目组',''));
   field.append(select);form.querySelector('.form-grid').append(field);
   void api.companyGroups().then(groups=>{if(form.isConnected)for(const name of groups)select.add(new Option(name,name));},
    error=>{if(form.isConnected)message.textContent=error.message;});
   }
  }
  const readButton=form.querySelector('#sql-read');
  let available=true,credentialsReady=!!api.company;
  const syncButtons=()=>{if(readButton)readButton.disabled=busy||!available||!credentialsReady;};
  const live=()=>token===generation&&dialog.open&&form.isConnected;
  const lock=locked=>{busy=locked;form.querySelectorAll('input,button,select').forEach(input=>{if(input.id!=='sql-cancel')input.disabled=locked;});syncButtons();};
  const fields=['server','port','database','user'];
  const checkSettings=()=>({...Object.fromEntries(fields.map(k=>[k,form.querySelector('#sql-'+k).value])),encrypt:form.querySelector('#sql-encrypt').checked,trustServerCertificate:form.querySelector('#sql-trust').checked});
  const reuse=()=>api.nas&&savedSettings&&Object.entries(checkSettings()).every(([key,value])=>String(value)===String(savedSettings[key]));
  if(!api.company)form.addEventListener('input',()=>{formEdited=true;if(api.nas)form.querySelector('#sql-password').required=!reuse();});
  const loadCredentials=()=>request('credentials').then(saved=>{if(!live()||formEdited||busy)return;if(saved.saved){settings=saved.settings;for(const key of ['server','port','database','user'])form.querySelector('#sql-'+key).value=settings[key];form.querySelector('#sql-encrypt').checked=settings.encrypt;form.querySelector('#sql-trust').checked=settings.trustServerCertificate;if(api.nas){savedSettings=settings;form.querySelector('#sql-password').required=false;message.textContent=savedConnectionMessage;}else{form.querySelector('#sql-password').value=saved.password||'';message.textContent='已从本机加密存储填入连接信息';}const details=form.querySelector('#sql-connection-details');if(api.inline&&details)details.open=false;}}).catch(error=>{if(live())message.textContent=error.message;}).finally(()=>{if(live()){credentialsReady=true;syncButtons();}});
  // 组件就绪时只清理旧版提示，保留表单输入及其他连接错误。
  const clearOutdatedRead=()=>{
   if(!live())return;
   if(readError.startsWith(outdatedErpMessage))readError='';
   if(message.textContent.startsWith(outdatedErpMessage))message.textContent=reuse()?savedConnectionMessage:'';
  };
  // 已保存的 SQL 连接仍按原流程折叠，未保存时可以填写并由原生组件验证。
  if(api.formal&&!api.company){
   form.previousElementSibling.textContent='从原 ERP SQL 读取最终可销、待入可销与单价成本。确认后更新三店工作区，保留人工核算价。';
   // 已保存连接的使用提示随正式「数据来源」一起折叠。错误、加载状态仍留在表单外层。
   const details=form.querySelector('#sql-connection-details');
   details.querySelector('summary').textContent='数据来源';
   details.addEventListener('toggle',()=>{
    if(!details.open&&message.textContent===savedConnectionMessage)message.textContent='';
    else if(details.open&&savedSettings&&!formEdited&&!message.textContent)message.textContent=savedConnectionMessage;
   });
  }
  if(api.company)syncButtons();
  const banner=mountRuntime((value,status)=>{available=value;if(value&&status==='ready')clearOutdatedRead();syncButtons();},()=>{
   clearOutdatedRead();
   return loadCredentials();
  });
  if(!api.company){
   void loadCredentials();
  form.querySelector('#sql-forget').onclick=async()=>{if(busy||api.canStart?.()===false)return;formEdited=true;api.busy?.(true);lock(true);try{await request('credentials/clear',{});if(!live())return;for(const key of ['server','database','user','password'])form.querySelector('#sql-'+key).value='';form.querySelector('#sql-remember').checked=false;if(api.nas){savedSettings=null;form.querySelector('#sql-password').required=true;}message.textContent='已清除本机保存的连接';const details=form.querySelector('#sql-connection-details');if(details)details.open=true;}catch(error){if(live())message.textContent=error.message;}finally{if(live())lock(false);api.busy?.(false);}};
  }
  form.querySelector('#sql-cancel').onclick=()=>dialog.close();
  // 同步表单只读取当前账号保存的连接或本次填写的连接。
  const read=async()=>{
   if(busy||!available||!live()||api.canStart?.()===false)return;formEdited=true;api.busy?.(true);lock(true);message.textContent='正在保存本机配置…';
   const passwordField=form.querySelector('#sql-password');
   let password=passwordField?.value??'';if(passwordField)passwordField.value='';
   if(!api.company)settings=checkSettings();
   try{if(!api.nas)await globalThis.window?.workbenchPauseCloud?.();await api.flush();if(!live())return;const stamp=context();if(!unchanged(stamp))throw Error('本页仍有未保存修改，请先保存后重试。');message.textContent=api.company?'正在读取 ERP 成本与库存…':'正在连接 SQL 并读取 ERP 成本与库存，最多等待 90 秒…';reading=true;readError='';const result=await request('preview',api.company?{useSaved:true,group:form.elements.group?.value||undefined}:{settings,password,remember:form.querySelector('#sql-remember').checked,operator:api.operator(),...(api.nas?{useSaved:!password&&reuse()}: {})});
    // 不因关闭或后续编辑丢失结果；确认应用时仍要求原始版本与有效期一致。
    retained={plan:result,stamp,createdAt:Date.now(),page:0};password='';
    if(live()||dialog.open&&dialog.querySelector('#sql-read-wait'))showPreview(result,stamp);
   }catch(error){readError=error.name==='TimeoutError'?'SQL 读取超时，尚未应用数据，请重新读取。':errorMessage(error);if(isOutdatedErp(error))banner?.requireUpdate();const wait=dialog.querySelector('#sql-read-wait');if(wait)wait.textContent=readError;if(live()){if(!api.nas&&passwordField)passwordField.value=password;message.textContent=error.name==='TimeoutError'?'SQL 读取超时，尚未应用数据。请检查当前电脑的网络和 SQL 连接设置后重试。':errorMessage(error);lock(false);}}finally{password='';reading=false;api.busy?.(false);}
  };
  form.onsubmit=event=>{event.preventDefault();void read();};
 }
 function showPreview(plan,stamp){
  const token=++generation;let busy=false;
  // 正式三店复用公司差异视图，成本列仍由预览授权控制。
  const companyTable=api.readonly||api.companyLocalEdits||api.formal;
  const showPrices=companyTable&&plan.priceVisible===true&&api.canViewPrices?.()!==false;
  const types=[...new Set(plan.changes.map(row=>row.partType).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
  const filtersForm=companyTable?`<form id="sql-diff-filters" class="company-diff-filters" aria-label="筛选 ERP 差异">
   <label>搜索<input id="sql-diff-search" type="search" placeholder="配件名称或货号" autocomplete="off"></label>
   <label>配件类型<select id="sql-diff-type"><option value="">全部类型</option>${types.map(type=>`<option value="${esc(type)}">${esc(type)}</option>`).join('')}</select></label>
   ${showPrices?'<label>ERP 单价变化<select id="sql-diff-price"></select></label>':''}
   <button id="sql-diff-reset" type="button">清空筛选</button>
  </form>`:'';
  const diffTable=companyTable?
   `<div class="company-diff-scroll" tabindex="0" role="region" aria-label="库存差异"><table class="company-diff-table" role="table">
    <colgroup><col class="company-diff-part-col"><col><col>${showPrices?'<col>':''}</colgroup><thead role="rowgroup"><tr role="row">
    <th scope="col" role="columnheader">配件 · 货号</th>${companyDiffLabels.slice(0,showPrices?3:2).map(label=>`<th scope="col" role="columnheader">${label}</th>`).join('')}
    </tr></thead><tbody role="rowgroup"></tbody></table></div>`:
   '<div class="sql-diff-scroll"><table class="sql-diff-table"><colgroup><col style="width:70px"><col style="width:95px"><col><col style="width:145px"><col style="width:145px"></colgroup><thead><tr><th>位置</th><th>goods_id</th><th>配件</th><th>原最终可销 / 待入可销 / 成本</th><th>新最终可销 / 待入可销 / 成本</th></tr></thead><tbody></tbody></table></div>';
  const summary=api.formal?(api.company?'公司库存匹配 ':'ERP 库存匹配 ')+plan.matched+' 个货号，缺失或无法确认 '+plan.unmatched+' 个（保留原值），变化 '+plan.changed+' 个。':companyTable?`读取 ${plan.total} 件商品；本机样本匹配 ${plan.matched} 处，未匹配 ${plan.unmatched} 处。`:
   `读取 ${plan.total} 件商品；匹配 ${plan.matched} 处记录，未匹配 ${plan.unmatched} 处，成本、库存或类别变化 ${plan.changes.length} 处。`;
  api.openDialog('确认 ERP 同步差异',`${runtime}<p>来源：${api.company?'公司库存视图':plan.source?.server?`${esc(plan.source.server)}:${esc(plan.source.port)} / ${esc(plan.source.database)}`:'已选择的只读连接'} · 库存目录</p><p>${summary}</p><p class="hint">${api.formal?'筛选仅用于查看。确认应用会更新整批 '+plan.changed+(api.company?' 个货号，保留原分类和核算价。':' 个货号，保留人工核算价。'):`${plan.unknown} 件商品的最终可销为未知，将如实显示；未匹配记录保留旧缓存，但配置价格计算会改用核算成本并显示警示。ERP 成本取自库存查询的单价成本；人工核算价保留，${api.sharedCosts?'确认后更新三店库存、ERP 成本与类别。':api.nas?'确认后只更新英特尔工作区。':'结果仅保存在本机。'}`}预览有效期 10 分钟。</p>${filtersForm}${diffTable}<div class="actions"><button id="sql-diff-prev">上一页</button><span id="sql-diff-page" aria-live="polite"></span><button id="sql-diff-next">下一页</button></div><p id="sql-apply-message" class="hint" role="status"></p><div class="actions"><button id="sql-preview-cancel">关闭并保留预览</button><button id="sql-preview-refresh">重新读取</button><button id="sql-apply" class="primary">确认应用</button></div>`);
  const button=document.querySelector('#sql-apply'),message=document.querySelector('#sql-apply-message'),cancel=document.querySelector('#sql-preview-cancel');
  if(api.formal&&plan.changed)button.textContent='确认应用全部 '+plan.changed+' 个货号';
  if(api.companyLocalEdits){
   const stamp=plan.stockUpdatedAt?new Date(plan.stockUpdatedAt).toLocaleString('zh-CN'):'未知';
   dialog.querySelector('#erp-stock-content p.hint').textContent='公司库存同步时间 '+stamp+
    `。筛选仅用于查看，确认应用会更新本机副本整批 ${plan.changes.length} 条。缺货号或字段不完整的行保留原值。`;
  }
  if(api.readonly){
   button.hidden=true;button.disabled=true;
   dialog.querySelector('#erp-stock-content p.hint').textContent='原值来自本机配置样本，新值来自公司库存视图。'+
    (plan.group?'项目组为 '+plan.group+'。':'本次未指定项目组。');
  }
  const live=()=>token===generation&&dialog.open&&button.isConnected;
  const scroll=dialog.querySelector(companyTable?'.company-diff-scroll':'.sql-diff-scroll');
  const tableBody=scroll.querySelector('tbody');
  const previous=dialog.querySelector('#sql-diff-prev'),next=dialog.querySelector('#sql-diff-next');
  let diffPage=retained?.page||0;
  const filters=retained?.filters??{query:'',type:'',price:'all'};
  if(retained)retained.filters=filters;
  const entries=companyTable?erpPreviewRows(plan.changes,showPrices):null;
  const form=dialog.querySelector('#sql-diff-filters'),search=dialog.querySelector('#sql-diff-search'),
   type=dialog.querySelector('#sql-diff-type'),price=dialog.querySelector('#sql-diff-price'),
   reset=dialog.querySelector('#sql-diff-reset');
  const pageSize=100;
  const drawDiff=()=>{
   const matching=entries?filterErpPreview(entries,filters):null;
   const rows=matching?.rows??plan.changes;
   const pages=Math.max(1,Math.ceil(rows.length/pageSize));
   diffPage=Math.min(diffPage,pages-1);
   if(retained)retained.page=diffPage;
   if(price){
    price.replaceChildren(...erpPriceFilters.map(([key,label])=>new Option(label+' '+matching.counts[key],key)));
    price.value=filters.price;
   }
   if(reset)reset.disabled=!filters.query&&!filters.type&&filters.price==='all';
   const rowHtml=companyTable?companyDiffRow:c=>`<tr><td>${esc(c.area)}</td><td>${esc(c.goodsId)}</td><td>${esc(c.name)}${Object.hasOwn(c,'categoryAfter')?`<br><small>类别：${esc(c.categoryBefore===undefined?'未采集':c.categoryBefore??'未分类')} → ${esc(c.categoryAfter??'未分类')}</small>`:''}</td><td>${esc(c.before)} / ${esc(c.incomingBefore)} / ¥${esc(c.erpBefore)}</td><td>${esc(c.after)} / ${esc(c.incomingAfter)} / ¥${esc(c.erpAfter)}</td></tr>`;
   tableBody.innerHTML=rows.slice(diffPage*pageSize,(diffPage+1)*pageSize).map(rowHtml).join('')||
    (companyTable?`<tr class="company-diff-empty"><td colspan="${showPrices?4:3}">${plan.changes.length?'没有符合条件的配件':'本次没有差异记录'}</td></tr>`:'');
   dialog.querySelector('#sql-diff-page').textContent=companyTable?`显示 ${rows.length} / ${plan.changes.length} 条 · 第 ${diffPage+1} / ${pages} 页`:
    `第 ${diffPage+1} / ${pages} 页，共 ${plan.changes.length} 处变化`;
   previous.disabled=diffPage===0;
   next.disabled=diffPage>=pages-1;
   scroll.scrollTop=0;
  };
  if(form){
   if(!price)filters.price='all';
   search.value=filters.query;type.value=filters.type;
   form.onsubmit=event=>event.preventDefault();
   const updateFilters=()=>{
    Object.assign(filters,{query:search.value,type:type.value,price:price?.value||'all'});
    diffPage=0;drawDiff();
   };
   search.oninput=updateFilters;type.onchange=updateFilters;if(price)price.onchange=updateFilters;
   reset.onclick=()=>{
    search.value='';type.value='';if(price)price.value='all';
    updateFilters();search.focus({preventScroll:true});
   };
  }
  previous.onclick=()=>{diffPage--;drawDiff();};
  next.onclick=()=>{diffPage++;drawDiff();};
  drawDiff();
  const valid=()=>unchanged(stamp)&&Date.now()-(retained?.createdAt||0)<600000;
  let mustRefresh=false,needsPlanReview=false;
  const banner=mountRuntime(available=>{if(live()&&!busy)button.disabled=!available||mustRefresh||!valid()||!!(api.nas&&!plan.changes.length);},()=>{
   // 更新组件后，已被服务端拒绝的预览仍需重新生成。
   if(live()&&mustRefresh)message.textContent=needsPlanReview?'ERP 组件已更新。请先在「服务端批量操作」核对并结束剩余批次，再点「重新读取」。':'ERP 组件已更新。请点「重新读取」生成新预览，再确认应用。';
  });
  const refresh=document.querySelector('#sql-preview-refresh');refresh.onclick=()=>{if(!busy){retained=null;readError='';setup();}};
  if(api.readonly){message.textContent='只读预览。';}
  else if(!valid()){button.disabled=true;message.textContent='预览已过期或配置已变化，可以继续查看，应用前请重新读取。';}else if(api.nas&&!plan.changes.length){button.disabled=true;message.textContent='没有需要应用的变化。';}
  cancel.onclick=()=>{if(!busy)dialog.close();};
  button.onclick=async()=>{
   if(api.readonly||busy||button.disabled||!live()||api.canStart?.()===false)return;
   if(!valid()){message.textContent='预览已过期或配置已变化，请重新读取预览。';button.disabled=true;return;}
   busy=true;api.busy?.(true);button.disabled=true;cancel.disabled=true;refresh.disabled=true;lockClose(true);message.textContent=api.nas&&!api.companyLocalEdits?'正在应用到服务端…':'正在应用到本机…';
   try{if(!api.nas)await globalThis.window?.workbenchPauseCloud?.();await api.flush();if(!live())return;if(!valid())throw Error('预览已过期或配置已变化，请重新读取预览。');const result=await request('apply',{id:plan.id});if(api.nas&&result.cancelled){if(live())message.textContent='已取消确认，仍可核对预览。';return;}retained=null;if(!live())return;
    // 按需回载要求弹窗关闭；在同一应用期间锁住页面输入，避免新编辑与回载相撞。
    const wasInert=document.body.inert;document.body.inert=true;
    try{if(!api.inline)dialog.close();if(await api.receive(result)===false)return;if(api.inline){button.hidden=true;message.textContent=api.company?'ERP 库存与成本已更新。':'ERP 库存与成本已更新，可继续操作下方核算成本。';}}finally{document.body.inert=wasInert;}
    api.toast(`ERP 成本与库存已更新：${plan.changes.length} 处变化，人工核算价保留。${api.nas&&!api.companyLocalEdits?'已保存到服务端。':'结果仅保存在本机。'}`);
    // 配置回载及输入解锁已完成，再尝试本次价格提示；不让明细读取占用回载锁。
    await api.afterApply?.(result);
   }catch(error){if(isOutdatedErp(error)){mustRefresh=true;needsPlanReview=!!error.nasPlanId;banner?.requireUpdate();}if(live()){message.textContent=errorMessage(error);button.disabled=mustRefresh||!valid();}else api.toast(errorMessage(error));}finally{busy=false;lockClose(false);api.busy?.(false);if(live()){cancel.disabled=false;refresh.disabled=false;if(api.nas&&retained)button.disabled=mustRefresh||!valid()||!plan.changes.length;}}
  };
 }
 return{setup,preview:setup};
}
