import {linkBatchScope} from './link-batch-scope.js';
import {replaceable} from './product-drafts.js';
import {mountRecords} from './batch-records.js';
import {syncAutoShortName,shortNameDiff} from './short-name-poster.js';
import {skuImageConfig} from './sku-image-mode.js';
import {captureBatchRevert,batchRevertPlan} from './batch-revert.js';
import {imageFolderName,imageConfigFilename} from './image-export-order.js';
/** 跨链接批量配件维护：查询使用范围、预览替换及文案调整，并导出修改后的图片。 */
import {markSourceFieldManual} from './source-follow.js';
import {destroyProductSearch,mountProductSearch} from './product-search.js';
import {clone,productGroups} from './core.js';
import {actualParts} from './actual-parts.js';
import {replaceBothParts} from './replace-both-parts.js';
import {mergeTaskPlans,mountBatchTasks} from './batch-task-plans.js';
import {startImageExportTask} from './image-export-tasks.js';
import {nasErrorText} from './nas-main-workspace.js';
import {parseArrival} from './price-profit-model.js';
import {salesHoldControl} from './pending-image-bar.js';
// 所有批量弹窗统一使用中文 NAS 文案，旧异常的 message 也兼容。
const batchError=(api,error)=>api.errorText?.(error)||nasErrorText(error,api.getConfigs?.()??[]);
export const batchDraftHint='先应用到本机草稿，可继续编辑或按 Ctrl+Z 撤销。完成后点击顶部「保存到服务端」。';

const key=p=>String(p.goodsId||'').trim()&&String(p.goodsId)!=='0'?`id:${p.goodsId}`:`name:${p.name}`;
/** 汇总配件在配置中的使用情况，供批量操作选择范围。 */
export function partUsageSummary(configs,query='',slot=''){
 const tokens=query.trim().toLowerCase().split(/\s+/).filter(Boolean),groups=new Map();
 for(const c of configs.filter(replaceable))for(const p of c.parts||[]){
  if(!p.name||slot&&p.slot!==slot)continue;
  const haystack=[p.name,p.goodsId,p.slot,c.product,c.spu,c.name].join(' ').toLowerCase();
  if(!tokens.every(token=>haystack.includes(token)))continue;
  const id=key(p);if(!groups.has(id))groups.set(id,{key:id,name:p.name,goodsId:p.goodsId,slots:new Set(),configs:new Set(),products:new Set(),occurrences:[]});
  const item=groups.get(id);item.slots.add(p.slot);item.configs.add(c.id);item.products.add(c.productId);item.occurrences.push({configId:c.id,slot:p.slot});
 }
 return [...groups.values()].map(item=>({key:item.key,name:item.name,goodsId:item.goodsId,slots:[...item.slots],count:item.configs.size,linkCount:item.products.size,occurrences:item.occurrences})).sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,'zh-CN'));
}
const matchesUpgrade=(part,query)=>String(part.upgrade||'').toLowerCase().includes(query.trim().toLowerCase());
export function findPartUsage(configs,query,descriptionQuery='',slot='',showAll=false,allowed=replaceable){
 const q=query.trim().toLowerCase(),found=new Map();if(!q&&!descriptionQuery.trim()&&!slot&&!showAll)return [];
 for(const c of configs.filter(allowed))for(const p of c.parts){if(!p.name||(slot&&p.slot!==slot)||![p.name,p.goodsId].some(v=>String(v||'').toLowerCase().includes(q))||!matchesUpgrade(p,descriptionQuery))continue;const k=key(p);if(!found.has(k))found.set(k,{key:k,goodsId:p.goodsId,name:p.name,ids:new Set()});found.get(k).ids.add(c.id);}
 return [...found.values()].map(r=>({...r,count:r.ids.size,ids:undefined}));
}
const selectedPart=(part,partKeys,slot='')=>(Array.isArray(partKeys)?partKeys:[partKeys]).includes(key(part))&&(!slot||part.slot===slot);
const inUsageScope=(config,part,occurrences)=>!occurrences||occurrences.some(item=>item.configId===config.id&&item.slot===part.slot);
export function usageGroups(configs,partKey,descriptionQuery='',occurrences=null,slot='',allowed=replaceable){return productGroups(configs.filter(allowed)).map(g=>({...g,matches:g.configs.filter(c=>c.parts.some(p=>selectedPart(p,partKey,slot)&&matchesUpgrade(p,descriptionQuery)&&inUsageScope(c,p,occurrences)))})).filter(g=>g.matches.length);}
const number=value=>value==null||typeof value==='string'&&!value.trim()||!Number.isFinite(Number(value))?null:Number(value);
const partPrice=(part,field)=>field==='tax'?number(part?.taxOverride?.value??part?.tax):
 part?.erpUnknown||part?.erpMissing?null:number(part?.erp);
function priceDifference(before,after,field){
 const a=partPrice(before,field),b=partPrice(after,field);
 return a===null||b===null?null:Math.round((b-a)*100)/100;
}
const priceModes={none:'不改价',fixed:'固定加减价',tax:'按核算价差',erp:'按 ERP 价差'};

/** 差价来自命中槽位的实际配件。固定金额每条任务对每套命中配置只计算一次。 */
function replacementPrice(before,after,slots,pricing){
 const mode=pricing?.mode??'none';
 if(!Object.hasOwn(priceModes,mode))throw Error('请选择有效的同步改价方式');
 const old=new Map(actualParts(before).map(part=>[part.slot,part]));
 const next=new Map(actualParts(after).map(part=>[part.slot,part]));
 const comparisons=slots.map(slot=>({slot,erp:priceDifference(old.get(slot),next.get(slot),'erp'),tax:priceDifference(old.get(slot),next.get(slot),'tax')}));
 if(mode==='none')return {comparisons,amounts:[]};
 const fixed=number(pricing.amount);
 if(mode==='fixed'&&fixed===null)throw Error('请输入固定加减金额');
 const amounts=mode==='fixed'?[{slots,delta:fixed}]:comparisons.map(row=>({slots:[row.slot],delta:row[mode]}));
 if(amounts.some(row=>row.delta===null)&&number(before.price)!==null)throw Error(`${before.name||before.id} 的${mode==='tax'?'核算价':'ERP 价'}不完整，请核对配件或选择不改价`);
 return {mode,comparisons,amounts};
}
function applyReplacementPrice(change,amounts){
 if(!amounts.length)return;
 const value=number(change.before.price);
 if(value===null){change.priceSkipped=true;return;}
 const delta=amounts.reduce((total,row)=>total+row.delta,0);
 if(delta)change.after.price=parseArrival(Math.round(value+delta));
}
/** 按所选链接及出现位置生成替换计划，预览阶段不修改原配置。 */
export function replacementPlan(configs,partKey,productIds,replacement,qty,occurrences=null,pricing=null,{syncShortName=true}={}){
 if(!replacement||replacement.deletedAt)throw Error('请选择新的配件');if(qty!==null&&(!Number.isInteger(qty)||qty<1))throw Error('数量必须是正整数，留空则保留原数量');
 const groups=usageGroups(configs,partKey,'',occurrences).filter(g=>productIds.includes(g.id)),changes=[];
 for(const g of groups)for(const c of g.matches){
  const after=clone(c),slots=[];
  for(let i=0;i<after.parts.length;i++)if(key(after.parts[i])===partKey&&inUsageScope(c,after.parts[i],occurrences)){
   slots.push(after.parts[i].slot);replaceBothParts(after,after.parts[i].slot,replacement,qty);
  }
  if(syncShortName)syncAutoShortName(after);
  const change={id:c.id,productId:g.id,name:c.name,product:g.name,before:clone(c),after};
  if(pricing){
   const detail=replacementPrice(c,after,[...new Set(slots)],pricing);
   change.comparisons=detail.comparisons;change.priceAmounts=detail.amounts;change.priceMode=detail.mode;
   applyReplacementPrice(change,detail.amounts);
  }
  if(JSON.stringify(c)!==JSON.stringify(after))changes.push(change);
 }
 return {changes,productIds:groups.map(g=>g.id),replacement:clone(replacement),partKey};
}
export function replacementTasksPlan(configs,tasks){
 const claims=new Map();
 const plans=tasks.map((task,index)=>{
  try{
   if(!task.partKey)throw Error('请选择原配件');
   if(!task.productIds.length)throw Error('请至少选择一个链接');
   const plan=replacementPlan(configs,task.partKey,task.productIds,task.replacement,task.qty,task.occurrences,task.pricing,{syncShortName:false});
   if(!plan.productIds.length)throw Error('当前范围没有匹配配置，请重新选择');
   // “保留原数量”也是明确目标，不能被另一任务的数量覆盖，即使它本身没有差异。
   for(const group of usageGroups(configs,task.partKey,'',task.occurrences).filter(g=>task.productIds.includes(g.id)))for(const config of group.matches)for(const part of config.parts.filter(p=>key(p)===task.partKey&&inUsageScope(config,p,task.occurrences))){
    const mode=task.pricing?.mode??'none';
    const target=JSON.stringify([config.id,part.slot]),signature=JSON.stringify([task.replacement,task.qty??part.qty,task.qty??actualParts(config).find(p=>p.slot===part.slot)?.qty??part.qty,mode,mode==='fixed'?number(task.pricing.amount):null]),previous=claims.get(target);
    if(previous&&previous.signature!==signature)throw Error(`与任务 ${previous.index+1} 冲突：${group.name} / ${config.name} / ${part.slot}，请统一替换配件和数量`);
    claims.set(target,{index,signature});
   }
   return plan;
  }catch(error){throw Error(`任务 ${index+1}：${error.message}`);}
 });
 // 派生字段只在整套配件合并后写一次，避免 CPU 与内存任务各写一个不同的简称。
 function mergeParts(items){
  const merged=mergeTaskPlans(items);
  for(const {after} of merged.changes)syncAutoShortName(after);
  return merged;
 }
 if(!tasks.some(task=>task.pricing))return {...mergeParts(plans),replacements:plans.map(p=>p.replacement)};
 const details=new Map();
 const partsOnly=plans.map(plan=>({...plan,changes:plan.changes.map(change=>{
  if(!details.has(change.id))details.set(change.id,{change,slots:new Map(),amounts:new Map()});
  const detail=details.get(change.id);
  for(const row of change.comparisons??[])detail.slots.set(row.slot,row);
  for(const row of change.priceAmounts??[])detail.amounts.set(JSON.stringify([change.priceMode,[...row.slots].sort()]),row);
  const after={...change.after};
  if(Object.hasOwn(change.before,'price'))after.price=change.before.price;else delete after.price;
  return {...change,after};
 })}));
 const merged=mergeParts(partsOnly),byId=new Map(merged.changes.map(change=>[change.id,change]));
 for(const [id,{change,slots,amounts}] of details){
  const row=byId.get(id)??{...change,after:clone(change.before)};
  delete row.priceAmounts;delete row.priceMode;delete row.priceSkipped;
  row.comparisons=[...slots.values()];
  applyReplacementPrice(row,[...amounts.values()]);
  byId.set(id,row);
 }
 return {...merged,changes:[...byId.values()].filter(row=>JSON.stringify(row.before)!==JSON.stringify(row.after)),replacements:plans.map(p=>p.replacement)};
}
/** 应用前核验计划中的旧配件仍与当前配置一致。 */
export function validateReplacement(plan,configs){
 plan.checkRange?.(plan.changes);
 const byId=new Map(configs.map(c=>[c.id,c]));
 return plan.changes.map(change=>{const c=byId.get(change.id);if(!c||!(plan.linkScope?.allowed??replaceable)(c)||JSON.stringify(c)!==JSON.stringify(change.before))throw Error('配置已变化，请重新预览');return c;});
}
/** 仅修改已核验计划指向的配置和配件。 */
export function applyReplacement(plan,configs){
 const targets=validateReplacement(plan,configs);
 targets.forEach((c,i)=>{
  const after=clone(plan.changes[i].after);
  // Object.assign 不会删除旧的顶层覆盖，必须把计划中已清理的副标题一并移除。
  if(!Object.hasOwn(after,'posterSubtitle'))delete c.posterSubtitle;
  Object.assign(c,after);
 });
 return targets.map(c=>c.id);
}
export function upgradeDescriptionPlan(configs,partKey,productIds,description,descriptionQuery='',slot=''){
 if(!partKey||(Array.isArray(partKey)&&!partKey.length))throw Error('请选择原配件');
 const groups=usageGroups(configs,partKey,descriptionQuery,null,slot).filter(g=>productIds.includes(g.id)),changes=[];
 for(const g of groups)for(const c of g.matches){
  const after=clone(c);
  for(const part of after.parts)if(selectedPart(part,partKey,slot)&&matchesUpgrade(part,descriptionQuery)&&part.upgrade!==description){part.upgrade=description;markSourceFieldManual(part,'upgrade');}
  if(JSON.stringify(c)!==JSON.stringify(after))changes.push({id:c.id,productId:g.id,name:c.name,product:g.name,before:clone(c),after});
 }
 return {changes,partKey,productIds:groups.map(g=>g.id),description};
}
export function displayNamePlan(configs,partKey,productIds,displayName){
 if(!partKey)throw Error('请选择原配件');
 const name=displayName.trim();if(name.length>200)throw Error('展示名称不能超过 200 个字符');
 const groups=usageGroups(configs,partKey).filter(g=>productIds.includes(g.id)),changes=[];
 for(const g of groups)for(const c of g.matches){const after=clone(c);for(const part of after.parts)if(key(part)===partKey){const before=part.displayName||'';if(!name||name===part.name)delete part.displayName;else part.displayName=name;if(before!==(part.displayName||''))markSourceFieldManual(part,'name');}if(JSON.stringify(c)!==JSON.stringify(after))changes.push({id:c.id,productId:g.id,name:c.name,product:g.name,before:clone(c),after});}
 return {changes,partKey,productIds:groups.map(g=>g.id),displayName:name};
}
/** 各任务按同一份原始配置匹配，合并为一次保存，重叠目标不得写入不同文案。 */
export function upgradeDescriptionTasksPlan(configs,tasks,field='upgrade',linkScope){
 if(!tasks.length)throw Error('请先添加修改任务');
 const changes=new Map(),targets=new Map();
 for(const [index,task] of tasks.entries()){
  const label=`任务 ${index+1}`;
  if(field==='displayName'&&task.description.trim().length>200)throw Error(`${label}：展示名称不能超过 200 个字符`);
  if(!task.partKeys?.length)throw Error(`${label}：请选择原配件`);
  if(!task.productIds?.length)throw Error(`${label}：请选择影响的链接`);
  const configIds=task.configIds?new Set(task.configIds):null;
  const groups=usageGroups(configIds?configs.filter(c=>configIds.has(c.id)):configs,task.partKeys,task.descriptionQuery||'',task.occurrences??null,task.slot||'',linkScope?.allowed).filter(g=>task.productIds.includes(g.id));
  if(!groups.length)throw Error(`${label}：当前范围没有匹配配置，请重新选择配件或链接`);
  for(const group of groups)for(const config of group.matches){
   if(!changes.has(config.id))changes.set(config.id,{id:config.id,productId:group.id,product:group.name,name:config.name,before:clone(config),after:clone(config)});
   const change=changes.get(config.id);
   for(const [partIndex,part] of config.parts.entries()){
    if(!selectedPart(part,task.partKeys,task.slot||'')||!matchesUpgrade(part,task.descriptionQuery||'')||!inUsageScope(config,part,task.occurrences))continue;
    const target=JSON.stringify([config.id,partIndex]),previous=targets.get(target);
    if(previous&&previous.description!==task.description)throw Error(`${previous.label} 与 ${label} 的修改内容冲突：${group.name} / ${config.name} / ${part.slot}，请保留一种修改内容`);
    targets.set(target,{label,description:task.description});
    if(field==='displayName'){const updated=change.after.parts[partIndex],name=task.description.trim();if(!name||name===part.name)delete updated.displayName;else updated.displayName=name;if((part.displayName||'')!==(updated.displayName||''))markSourceFieldManual(updated,'name');}
    else if(part.upgrade!==task.description){const updated=change.after.parts[partIndex];updated.upgrade=task.description;markSourceFieldManual(updated,'upgrade');}
   }
  }
 }
 const rows=[...changes.values()].filter(c=>JSON.stringify(c.before)!==JSON.stringify(c.after));
 return {changes:rows,productIds:[...new Set(rows.map(c=>c.productId))],taskCount:tasks.length};
}
/** 两处预览沿用各自的配件文案格式，并在人工同步后追加同一份简称差异。 */
export function batchTextDiff(change,field,{global=false}={}){
 const lines=change.before.parts.flatMap((part,index)=>{
  const after=change.after.parts[index];
  if(global)return part[field]!==after[field]
   ?[part.slot+' · '+(part[field]||'（空）')+' → '+(after[field]||(field==='displayName'?after.name:'（清除）'))]:[];
  if(field==='displayName'){
   const from=part.displayName||part.name,to=after.displayName||after.name;
   return from!==to?[part.slot+'：'+from+' → '+to]:[];
  }
  return part.upgrade!==after.upgrade?[part.slot+' · '+part.name+'：'+(part.upgrade||'（空）')+' → '+(after.upgrade||'（空）')]:[];
 });
 const nameChange=field==='displayName'&&shortNameDiff(change);
 if(nameChange)lines.push(nameChange);
 return lines.join('\n');
}

export function openUpgradeDescriptionBatch(api){
 const {openDialog,apply,esc}=api,isName=api.field==='displayName';
 const bounds=api.productId?linkBatchScope(api,api.productId):null;
 // 草稿不创建批量保存或销售任务，只写当前工作台的本机编辑。
 if(bounds?.draft)api={...api,saveBatch:null};
 const getConfigs=(scope=$('#upgrade-batch-scope')?.value)=>bounds?bounds.read(scope).rows:api.getConfigs().filter(replaceable);
 const descriptionQuery=()=>isName?'':$('#upgrade-batch-description-query').value;
 openDialog(isName?'批量修改配件展示名称':api.productId?'批量修改加购描述':'批量修改全店加购说明',`${api.productId?'<label class="field">修改范围<select id="upgrade-batch-scope"><option value="link">当前链接全部配置</option><option value="selected">勾选配置（本店，可跨链接）</option></select></label>':''}<p class="hint">按配件或加购描述查找，只修改范围内符合搜索条件的逐项升级说明。手动添加的“加购与选配”、实际配置和输出源均保留。</p><label class="field">查找原配件<input id="upgrade-batch-query" placeholder="输入配件名称或 ERP ID"></label><label class="field">只搜索加购描述<input id="upgrade-batch-description-query" placeholder="输入逐项升级说明关键词，可单独搜索"></label><div id="upgrade-batch-candidates" class="global-list"></div><div id="upgrade-batch-work" class="hidden"><details open><summary>选择影响的链接</summary><label class="global-all"><input id="upgrade-batch-all" type="checkbox" checked> 全选关联链接</label><div id="upgrade-batch-links" class="global-list"></div></details><label class="field">新的配件加购描述<textarea id="upgrade-batch-text" rows="3" placeholder="留空可清除所选配件的说明"></textarea></label><label class="global-export"><input id="upgrade-batch-export" type="checkbox"> 保存后导出对应修改链接的配置清单图和 SKU 图</label><label class="field">导出范围<select id="upgrade-batch-export-scope"><option value="all">所选链接全部配置</option><option value="changed">仅本次有变动的配置</option></select></label><label class="field">SKU 图样式<select id="upgrade-batch-sku-mode"><option value="saved" selected>按配置样式（默认详情图补白）</option><option value="dedicated">缩略图（专用 SKU 排版）</option><option value="padded">详情图补白至 1:1</option></select></label><p class="hint">每套导出配置图和 SKU 图，保留各套主题；桌面版保存到文件夹，网页版下载 ZIP。</p><div class="actions"><button id="upgrade-batch-preview">预览修改</button><button id="upgrade-batch-apply" class="primary" disabled>应用修改</button></div><details id="upgrade-batch-diff-details"><summary>查看修改明细</summary><pre id="upgrade-batch-diff"></pre></details></div><p id="upgrade-batch-status" role="status"></p><button id="upgrade-batch-retry" class="hidden">导出刚修改的链接图片</button><button id="upgrade-batch-undo" class="hidden">一键还原本次修改</button>`);
 api.render?.({hasScope:Boolean(api.productId),multiTask:true,draftHint:api.draftFirst?batchDraftHint:''});
 const $=s=>document.querySelector(s);
 if(isName){
 $('#upgrade-batch-description-query').closest('label').remove();
 ($('#upgrade-batch-hint')||$('#upgrade-batch-query').closest('label').previousElementSibling).textContent='按原配件名称或 ERP ID 查找，只修改所选配件的展示名称，用于配置图；留空恢复原配件名称。原配件、实际配置、加购描述和输出源均保留。';
 const input=$('#upgrade-batch-text');input.closest('label').firstChild.textContent='新的配件展示名称';input.placeholder='留空恢复原配件名称';input.maxLength=200;input.rows=2;
 }else if(api.openDisplayNames){const button=document.createElement('button');button.type='button';button.id='upgrade-batch-display-names';button.textContent='批量修改配件展示名称';button.onclick=api.openDisplayNames;const shortcuts=$('#upgrade-batch-shortcuts');if(shortcuts)shortcuts.append(button);else $('#upgrade-batch-query').closest('label').before(button);}
 if(bounds?.draft)$('#upgrade-batch-scope option[value="selected"]').textContent='勾选配置（仅当前草稿链接）';
 if(bounds)$('#upgrade-batch-scope').closest('label').after(Object.assign(document.createElement('p'),{id:'upgrade-scope-summary',className:'hint'}));
 let selectedParts=new Set(),plan=null,busy=false,exportIds=null,changedConfigIds=null,undoRecords=null,undoRange=null,draftSnapshots=null;
 let tasks=[{partKeys:[],productIds:[],description:'',query:'',descriptionQuery:'',slot:'',scope:'link',names:[]}],taskIndex=0;
 const root=$('#upgrade-batch-status'),dialog=root.closest('dialog'),status=text=>{if(root.isConnected)root.textContent=text;};dialog.classList.add('global-batch-dialog');
 dialog.querySelector('#dialog-body')?.insertAdjacentHTML('afterbegin',batchTextWarning('upgrade-batch',Boolean(api.openSources)));
 $('#upgrade-batch-source-maintain')?.addEventListener('click',()=>api.openSources());
 if(api.saveBatch){
  $('#upgrade-batch-apply').parentElement.insertAdjacentHTML('beforebegin',salesHoldControl('upgrade-batch-hold'));
  $('#upgrade-batch-apply').insertAdjacentHTML('afterend','<button id="upgrade-batch-save" type="button" class="primary" disabled></button>');
  const label=()=>$('#upgrade-batch-save').textContent='应用并保存到服务端'+($('#upgrade-batch-hold').checked?' → 进入任务清单':'');
  $('#upgrade-batch-hold').onchange=label;label();
 }
 const enableApply=value=>{
  $('#upgrade-batch-apply').disabled=!value;
  if(api.saveBatch)$('#upgrade-batch-save').disabled=!value;
 };
 const changedLinks=plan=>[...new Set(plan.changes.map(change=>change.productId))];
 let lockedControls=[];
 const lock=value=>{busy=value;if(value){lockedControls=[...dialog.querySelectorAll('input,textarea,select,button')].map(el=>({el,disabled:el.disabled}));lockedControls.forEach(({el})=>el.disabled=true);}else{lockedControls.forEach(({el,disabled})=>{if(el.isConnected)el.disabled=disabled;});lockedControls=[];}};
 const controller=new AbortController();dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();},{signal:controller.signal});dialog.addEventListener('close',()=>{controller.abort();dialog.classList.remove('global-batch-dialog');},{once:true,signal:controller.signal});
 const exportOptions=ids=>({linkScope:bounds,configIds:$('#upgrade-batch-export-scope').value==='changed'?ids:null,skuMode:$('#upgrade-batch-sku-mode').value});
 const exportImages=()=>exportBatchImages(api,exportIds,status,{...exportOptions(changedConfigIds),snapshots:draftSnapshots});
 const invalidate=()=>{plan=null;enableApply(false);$('#upgrade-batch-diff').textContent='';};
 const updateAll=()=>{const rows=[...dialog.querySelectorAll('[data-upgrade-link]')],count=rows.filter(el=>el.checked).length;$('#upgrade-batch-all').checked=rows.length>0&&count===rows.length;$('#upgrade-batch-all').indeterminate=count>0&&count<rows.length;invalidate();};
 $('#upgrade-batch-all').onchange=()=>{dialog.querySelectorAll('[data-upgrade-link]').forEach(el=>el.checked=$('#upgrade-batch-all').checked);updateAll();};
 const slot=()=>isName?'':$('#upgrade-batch-slot').value;
 if(!isName){
  const slots=[...new Set(getConfigs().flatMap(c=>(c.parts||[]).map(p=>p.slot)).filter(Boolean))];
  $('#upgrade-batch-query').closest('label').before(Object.assign(document.createElement('label'),{className:'field',innerHTML:`配件类型<select id="upgrade-batch-slot"><option value="">全部配件类型</option>${slots.map(s=>`<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select>`}));
 }
 const renderLinks=()=>{
  const previous=[...dialog.querySelectorAll('[data-upgrade-link]')],unchecked=new Set(previous.filter(el=>!el.checked).map(el=>el.value));
  const groups=usageGroups(getConfigs(),[...selectedParts],descriptionQuery(),null,slot(),bounds?.allowed);
  $('#upgrade-batch-links').innerHTML=groups.map(g=>`<label><input type="checkbox" data-upgrade-link value="${esc(g.id)}" ${unchecked.has(g.id)?'':'checked'}><span><strong>${esc(g.name)}</strong><small>SPU ${esc(g.spu||'未绑定')} · ${g.matches.length}/${g.configs.length} 套命中</small><details><summary>查看配置</summary>${g.matches.map(c=>`<small>${esc(c.shortName||c.name)}</small>`).join('')}</details></span></label>`).join('');
  $('#upgrade-batch-work').classList.toggle('hidden',!groups.length);
  dialog.querySelectorAll('[data-upgrade-link]').forEach(input=>input.onchange=updateAll);updateAll();
  status(isName?`已找到 ${groups.length} 个链接`:`任务 ${taskIndex+1}：已选择 ${selectedParts.size} 种配件，涉及 ${groups.length} 个链接`);
  captureTask();renderTasks();
 };
 const listParts=(restored=null)=>{
  invalidate();selectedParts=new Set(restored?.partKeys||[]);$('#upgrade-batch-links').innerHTML='';$('#upgrade-batch-work').classList.add('hidden');
  if(bounds)$('#upgrade-scope-summary').textContent=bounds.read($('#upgrade-batch-scope').value).label;
  const rows=findPartUsage(getConfigs(),$('#upgrade-batch-query').value,descriptionQuery(),slot(),true,bounds?.allowed);
  {
   // 不截断筛选结果，确保“全选”包含当前类型和搜索条件下的全部配件。
   $('#upgrade-batch-candidates').innerHTML=`<label class="global-all"><input id="upgrade-batch-parts-all" type="checkbox" ${rows.length?'':'disabled'}> 全选筛选结果（${rows.length} 种配件）</label><div style="max-height:280px;overflow:auto">${rows.map((r,i)=>`<label><input type="checkbox" data-upgrade-part="${i}" ${selectedParts.has(r.key)?'checked':''}><span><strong>${esc(r.name)}</strong><small>ERP ID ${esc(r.goodsId||'无')} · ${r.count} 套配置</small></span></label>`).join('')}</div>`;
   const updateParts=()=>{const all=$('#upgrade-batch-parts-all');all.checked=rows.length>0&&selectedParts.size===rows.length;all.indeterminate=selectedParts.size>0&&selectedParts.size<rows.length;renderLinks();};
   dialog.querySelectorAll('[data-upgrade-part]').forEach(input=>input.onchange=()=>{const key=rows[Number(input.dataset.upgradePart)].key;if(input.checked)selectedParts.add(key);else selectedParts.delete(key);updateParts();});
   $('#upgrade-batch-parts-all').onchange=event=>{selectedParts=new Set(event.target.checked?rows.map(r=>r.key):[]);dialog.querySelectorAll('[data-upgrade-part]').forEach(el=>el.checked=event.target.checked);updateParts();};
   if(restored){updateParts();dialog.querySelectorAll('[data-upgrade-link]').forEach(el=>el.checked=restored.productIds.includes(el.value));updateAll();}
  }
  status(rows.length?(isName?'选择要修改展示名称的原配件':`找到 ${rows.length} 种配件，可多选；切换筛选条件会清空本任务的选择`):'没有匹配配件');
  if(!restored){captureTask();renderTasks();}
 };
 // 任务切换只保存弹窗草稿；预览和应用仍统一走原有保存与还原流程。
 function captureTask(){
  tasks[taskIndex]={partKeys:[...selectedParts],productIds:[...dialog.querySelectorAll('[data-upgrade-link]:checked')].map(el=>el.value),description:$('#upgrade-batch-text').value,query:$('#upgrade-batch-query').value,descriptionQuery:descriptionQuery(),slot:slot(),scope:$('#upgrade-batch-scope')?.value||'link',names:[...dialog.querySelectorAll('[data-upgrade-part]:checked')].map(el=>el.closest('label').querySelector('strong')?.textContent||'')};
 }
 function renderTasks(){
  $('#upgrade-batch-task-list').innerHTML=tasks.map((task,i)=>`<div class="upgrade-task"><button type="button" data-upgrade-task="${i}" aria-pressed="${i===taskIndex}"><strong>任务 ${i+1} · ${task.names[0]?esc(task.names[0]):'选择配件'}${task.partKeys.length>1?' 等 '+task.partKeys.length+' 种':''}${i===taskIndex?' · 编辑中':''}</strong><small>${task.partKeys.length?(task.description?esc(task.description):(isName?'恢复原配件名称':'清除加购描述')):'选择配件并填写对应描述'}</small></button><button type="button" data-upgrade-task-delete="${i}" aria-label="删除任务 ${i+1}" ${tasks.length===1?'disabled':''}>×</button></div>`).join('');
  dialog.querySelectorAll('[data-upgrade-task]').forEach(el=>el.onclick=()=>{if(busy)return;captureTask();loadTask(Number(el.dataset.upgradeTask));});
  dialog.querySelectorAll('[data-upgrade-task-delete]').forEach(el=>el.onclick=()=>{if(busy||tasks.length===1)return;captureTask();const index=Number(el.dataset.upgradeTaskDelete);tasks.splice(index,1);loadTask(Math.min(index<taskIndex?taskIndex-1:taskIndex,tasks.length-1));});
 }
 function loadTask(index){
  taskIndex=index;const draft=structuredClone(tasks[index]);
  $('#upgrade-batch-query').value=draft.query;if(!isName){$('#upgrade-batch-description-query').value=draft.descriptionQuery;$('#upgrade-batch-slot').value=draft.slot;}$('#upgrade-batch-text').value=draft.description;
  if(api.productId)$('#upgrade-batch-scope').value=draft.scope;
  listParts(draft);captureTask();renderTasks();
 }
 {
  let section=$('#upgrade-batch-tasks');
  if(!section){section=document.createElement('section');section.id='upgrade-batch-tasks';$('#upgrade-batch-query').closest('label').before(section);}
  section.innerHTML='<div class="actions"><strong>修改任务</strong><button type="button" id="upgrade-batch-add-task">＋ 添加修改任务</button></div><p class="hint">每条任务分别选择配件和填写描述，切换任务保留已填内容，最后统一预览与保存。留空将清除加购说明或恢复原配件展示名称。</p><div id="upgrade-batch-task-list"></div>';
  $('#upgrade-batch-add-task').onclick=()=>{if(busy)return;captureTask();tasks.push({partKeys:[],productIds:[],description:'',query:'',descriptionQuery:'',slot:'',scope:$('#upgrade-batch-scope')?.value||'link',names:[]});loadTask(tasks.length-1);};
  $('#upgrade-batch-preview').textContent='预览全部任务';$('#upgrade-batch-apply').textContent='应用全部修改';renderTasks();
 }
 if(api.draftFirst){
  if(!api.render)$('#upgrade-batch-query').closest('label').insertAdjacentHTML('beforebegin',`<p class="hint">${batchDraftHint}</p>`);
  $('#upgrade-batch-apply').textContent='应用到本机草稿';
  if(!api.render)$('#upgrade-batch-export').closest('label').lastChild.textContent=' 应用后按本次草稿导出图片';
  $('#upgrade-batch-retry').textContent='按本次草稿导出链接图片';
 }
 // 关详情时只保留原有本地导图，入口、任务参数与回调一起剥离。
 /* DETAIL_LAB_ONLY */
 let savedReplaceIds=null,savedReplaceOptions=null,replaceAfterBtn=null,exportDestSelect=null;
 if(typeof window.openDoudianReplaceTasks==='function'&&!bounds?.draft){
  const exportLabel=$('#upgrade-batch-export')?.closest('label');
  if(exportLabel&&!api.webLite){
   if(exportLabel.lastChild?.nodeType===3)exportLabel.lastChild.textContent=' 保存后处理图片';
   exportDestSelect=document.createElement('select');
   exportDestSelect.id='upgrade-batch-export-dest';
   exportDestSelect.setAttribute('aria-label','图片处理方式');
   exportDestSelect.innerHTML='<option value="doudian-auto" selected>自动生成抖店换图任务（测试版，异常项再导图）</option><option value="local-export">直接导出全部图片到本地</option>';
   exportLabel.after(exportDestSelect);
   exportDestSelect.onchange=invalidate;
  }
  replaceAfterBtn=document.createElement('button');
  replaceAfterBtn.type='button';
  replaceAfterBtn.id='upgrade-batch-doudian-replace';
  replaceAfterBtn.className='hidden';
  replaceAfterBtn.textContent='去抖店自动换图（测试版）';
  replaceAfterBtn.onclick=()=>{if(!busy&&savedReplaceIds?.length)window.openDoudianReplaceTasks(savedReplaceIds,savedReplaceOptions||null);};
  $('#upgrade-batch-retry').after(replaceAfterBtn);
 }
 const useDoudianAuto=()=>typeof window.openDoudianReplaceTasks==='function'&&!bounds?.draft&&exportDestSelect?.value==='doudian-auto';
 /* END_DETAIL_LAB_ONLY */
 // 重试失败时沿用上次成功应用的去向，避免把服务端回执误报为本机草稿。
 let appliedLabel='';
 $('#upgrade-batch-query').oninput=()=>listParts();
 if(!isName){$('#upgrade-batch-description-query').oninput=()=>listParts();$('#upgrade-batch-slot').onchange=()=>listParts();}
 if(api.productId)$('#upgrade-batch-scope').onchange=()=>listParts();
 $('#upgrade-batch-text').oninput=()=>{invalidate();captureTask();renderTasks();};
 $('#upgrade-batch-export').onchange=invalidate;
 $('#upgrade-batch-export-scope').onchange=invalidate;
 $('#upgrade-batch-sku-mode').onchange=invalidate;
 $('#upgrade-batch-preview').onclick=async()=>{if(busy)return;try{
  captureTask();
  const checkRange=bounds?.capture(tasks.map(t=>t.scope));
  if(api.refreshPreview){
   invalidate();lock(true);status('正在读取本店最新配件与配置…');
   await api.refreshPreview();
   if(!root.isConnected||!dialog.open)return;
   lock(false);
  }
  $('#upgrade-batch-diff-details').open=true;
  captureTask();plan=upgradeDescriptionTasksPlan(api.getConfigs(),tasks.map(task=>({...task,configIds:getConfigs(task.scope).map(c=>c.id)})),isName?'displayName':'upgrade',bounds);
  plan.linkScope=bounds;
  checkRange?.(plan.changes);plan.checkRange=checkRange;
  // 预览正文、配置版本与配件读集来自同一次加载，直存时按原版本提交。
  if(api.capturePreview)plan.nasPreview=api.capturePreview(plan.changes.map(row=>row.before));
  if(isName&&api.memoryGuard&&!await api.memoryGuard.preview(plan)){invalidate();return;}
  $('#upgrade-batch-diff').textContent=plan.changes.map(change=>
   change.product+' / '+change.name+'\n'+batchTextDiff(change,isName?'displayName':'upgrade')).join('\n\n');
  enableApply(plan.changes.length);
 /* DETAIL_LAB_ONLY */
  const autoDoudian=!api.webLite&&$('#upgrade-batch-export').checked&&useDoudianAuto();
 /* END_DETAIL_LAB_ONLY */
  const count=!api.webLite&&$('#upgrade-batch-export').checked/* DETAIL_LAB_ONLY */&&!autoDoudian/* END_DETAIL_LAB_ONLY */?exportEntries(api.getConfigs(),changedLinks(plan),'both',exportOptions(plan.changes.map(c=>c.id))).length:0;
  status(/* DETAIL_LAB_ONLY */autoDoudian
   ? `${tasks.length} 条任务，将修改 ${plan.changes.length} 套配置，保存后自动生成 ${changedLinks(plan).length} 条抖店换图任务（异常项可导出人工替换）`
   :/* END_DETAIL_LAB_ONLY */ `${tasks.length} 条任务，将修改 ${plan.changes.length} 套配置${count?`，导出 ${changedLinks(plan).length} 个链接，共 ${count} 张图片`:''}`);
 }catch(e){if(root.isConnected){lock(false);invalidate();status(batchError(api,e));}}
 finally{if(busy)lock(false);}};
 async function execute(server){
  if(!plan||busy)return;
  const approved=plan,auto=!api.webLite&&$('#upgrade-batch-export').checked,holdSales=!!$('#upgrade-batch-hold')?.checked;
 /* DETAIL_LAB_ONLY */
  const autoDoudian=auto&&useDoudianAuto();
 /* END_DETAIL_LAB_ONLY */
  const label=server?'已保存到服务端':api.draftFirst?'已应用到本机草稿':'已保存';let saved=false;
  try{
   if(auto/* DETAIL_LAB_ONLY */&&!autoDoudian/* END_DETAIL_LAB_ONLY */)exportEntries(api.getConfigs(),changedLinks(approved),'both',exportOptions(approved.changes.map(c=>c.id)));
   validateReplacement(approved,api.getConfigs());lock(true);
   status(`正在${api.draftFirst&&!server?'暂存':'保存'} ${approved.changes.length} 套配置…`);
   const upgradeSummary=tasks.map(task=>`${task.names.join('、')} → ${task.description||'清空'}`).join('；');
   const result=await (server?api.saveBatch(approved,{holdSales,summary:upgradeSummary}):apply(approved));
   saved=true;appliedLabel=label;draftSnapshots=api.draftFirst?result.configs:null;exportIds=changedLinks(approved);changedConfigIds=approved.changes.map(c=>c.id);
   undoRange=approved.checkRange;undoRecords=server?null:captureBatchRevert(approved,api.getConfigs());$('#upgrade-batch-undo').classList.toggle('hidden',!undoRecords);
   $('#upgrade-batch-undo').textContent='一键还原本次修改';plan=null;$('#upgrade-batch-retry').classList.remove('hidden');
   /* DETAIL_LAB_ONLY */
   const formalChanges=approved.changes.filter(c=>!c.after?.productDraft&&!c.after?.emptyLinkDraft);
   const formalPids=[...new Set(formalChanges.map(c=>c.after.productId))];
   const formalChangedConfigIds=formalChanges.map(c=>c.id);
   const formalChangedConfigIdsByProduct={};
   for(const c of formalChanges){
    const pid=c.after.productId;
    if(!formalChangedConfigIdsByProduct[pid])formalChangedConfigIdsByProduct[pid]=[];
    if(!formalChangedConfigIdsByProduct[pid].includes(c.id))formalChangedConfigIdsByProduct[pid].push(c.id);
   }
   const committedSave=!bounds?.draft&&(!api.draftFirst||server)&&formalPids.length>0;
   const upgradeTaskTitle=upgradeSummary
    ? `${isName?'批量修改展示名称':'批量修改加购说明'}（${upgradeSummary}）`
    : (isName?'批量修改展示名称':'批量修改加购说明');
   const replaceLaunchOptions=committedSave?{
    exportScope:$('#upgrade-batch-export-scope').value,
    changedConfigIds:formalChangedConfigIds,
    changedConfigIdsByProduct:formalChangedConfigIdsByProduct,
    imageKind:'both',
    skuMode:$('#upgrade-batch-sku-mode').value,
    autoGenerated:true,
    source:'batch-addons',
    taskTitle:upgradeTaskTitle
   }:null;
   savedReplaceIds=committedSave?formalPids:null;
   savedReplaceOptions=replaceLaunchOptions;
   if(replaceAfterBtn){
    replaceAfterBtn.classList.toggle('hidden',!savedReplaceIds);
    if(savedReplaceIds)replaceAfterBtn.textContent=`去抖店自动换图（测试版，刚改的 ${savedReplaceIds.length} 条链接）`;
   }
   if(autoDoudian){
    lock(false);
    if(committedSave&&savedReplaceIds?.length){
     status(`${label} ${approved.changes.length} 套配置，已自动生成 ${savedReplaceIds.length} 条抖店换图任务（异常项可在任务内导出人工替换图片）。`);
     window.openDoudianReplaceTasks(savedReplaceIds,replaceLaunchOptions);
    }else if(api.draftFirst&&!server){
     status('已应用到本机草稿；正式保存到服务端后才会自动生成抖店换图任务（如需草稿导图，可点下方「按本次草稿导出链接图片」）。');
    }else{
     status(`${label}${api.draftFirst?' ·':''} ${approved.changes.length} 套配置，可继续修改或导出图片。`);
    }
   }else/* END_DETAIL_LAB_ONLY */ if(auto){lock(false);await exportImages();}else status(`${label}${api.draftFirst?' ·':''} ${approved.changes.length} 套配置，可继续修改或导出图片。`);
  }
  catch(e){status((saved?label+'，导出未完成：':'修改未完成：')+batchError(api,e));}
  finally{lock(false);if(root.isConnected){invalidate();$('#upgrade-batch-undo').disabled=!undoRecords;}}
 }
 $('#upgrade-batch-apply').onclick=()=>execute(false);
 $('#upgrade-batch-save')?.addEventListener('click',()=>execute(true));
 $('#upgrade-batch-undo').onclick=async()=>{
  if(busy||!undoRecords)return;
  try{lock(true);const reversal=batchRevertPlan(undoRecords,api.getConfigs());
   if(reversal.changes.length)await apply({...reversal,linkScope:bounds,checkRange:undoRange});
   undoRecords=null;/* DETAIL_LAB_ONLY */savedReplaceIds=null;savedReplaceOptions=null;if(replaceAfterBtn)replaceAfterBtn.classList.add('hidden');/* END_DETAIL_LAB_ONLY */status(api.draftFirst?'已还原到本机草稿。':'已还原本次批量修改并保存，可继续修改或导出图片。');$('#upgrade-batch-undo').textContent='本次修改已还原';}
  catch(error){status('还原未完成：'+batchError(api,error));}
  finally{lock(false);if(root.isConnected){invalidate();$('#upgrade-batch-undo').disabled=!undoRecords;}}
 };
 $('#upgrade-batch-retry').onclick=async()=>{if(busy||!exportIds)return;try{await exportImages();}catch(e){status(appliedLabel+'，导出未完成：'+batchError(api,e));}finally{lock(false);if(root.isConnected)invalidate();}};

 listParts();
}
export function replacementDiff(plan){
 return plan.changes.map(change=>{
  const rows=[];
  const slots=new Set([...change.before.parts,...change.after.parts,...actualParts(change.before),...actualParts(change.after)].map(p=>p.slot));
  for(const slot of slots)for(const [label,beforeRows,afterRows] of [['展示配件',change.before.parts,change.after.parts],['实际配置',actualParts(change.before),actualParts(change.after)]]){
   const before=beforeRows.find(p=>p.slot===slot),after=afterRows.find(p=>p.slot===slot);
   if(JSON.stringify(before)===JSON.stringify(after))continue;
   // 展示别名与实际型号同时出现在预览中，便于应用前核对。
   const name=(part,config)=>label==='展示配件'&&part?.displayName?
    `${part.displayName}（实际：${actualParts(config).find(p=>p.slot===slot)?.name||'空'}）`:part?.name||'空';
   rows.push(`${label} · ${slot}：${name(before,change.before)} ×${before?.qty||0} → ${name(after,change.after)} ×${after?.qty||0}`);
  }
  const nameChange=shortNameDiff(change);
  if(nameChange)rows.push(nameChange);
  if(JSON.stringify(change.before.addons)!==JSON.stringify(change.after.addons))rows.push('关联加购：'+((change.before.addons||[]).map(a=>a.text).join('；')||'无')+' → '+((change.after.addons||[]).map(a=>a.text).join('；')||'无'));
  const amount=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
  const delta=value=>Number.isFinite(value)?(value>0?'+':'')+amount.format(value)+' 元':'未知';
  for(const detail of change.comparisons??[])rows.push(detail.slot+' · ERP 价差 '+delta(detail.erp)+' / 核算价差 '+delta(detail.tax));
  if(change.priceSkipped)rows.push('到手价为空，跳过调价');
  else if(change.before.price!==change.after.price)rows.push('到手价：'+amount.format(change.before.price)+' → '+amount.format(change.after.price)+' 元');
  return `${change.product} / ${change.name}\n${rows.join('\n')}`;
 }).join('\n\n');
}
const safe=s=>String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').slice(0,90)||'未命名';
/** 根据图片种类和链接范围列出导出任务，并按需处理重复文件名。 */
export function exportEntries(configs,productIds,imageKind='both',{configIds=null,skuMode=null,linkScope=null,allowMissingSpu=false}={}){
 // 先按完整链接编号再筛选，增量导图与全量导图使用同一个文件名。
 const selected=configIds===null?null:new Set(configIds);
 const layouts=imageKind==='both'?['long','square']:['long','square'].includes(imageKind)?[imageKind]:null;
 if(!layouts)throw Error('请选择配置图、SKU 图或两者');
 const groups=productGroups(configs.filter(c=>!c.deletedAt)).filter(g=>productIds.includes(g.id)),entries=[],folders=new Set(),paths=new Set();
 for(const g of groups){// 无 SPU 草稿只按本链快照和原序号导图，不改变正式链接的校验。
 if(linkScope?.draft&&g.configs.some(c=>!linkScope.allowed(c)))throw Error('草稿导图范围已变化，请重新应用');
 if(!linkScope?.draft&&!allowMissingSpu&&g.configs.some(c=>(!selected||selected.has(c.id))&&!/^\d+$/.test(c.spu||'')))throw Error(`“${g.name}”缺少有效 SPU，请先补齐，或取消自动导出`);// 同名链接保留独立目录，比较时忽略大小写以符合 Windows 文件系统。
 let folder=safe(g.name).slice(0,80),base=folder,n=1;while(folders.has(folder.toLowerCase()))folder=`${base}_${++n}`;folders.add(folder.toLowerCase());
  g.configs.forEach((c,i)=>{if(selected&&!selected.has(c.id))return;for(const layout of layouts){const base=`${imageFolderName(folder,layout)}/${imageConfigFilename(c,i).slice(0,-4)}`;let name=base+'.png',duplicate=1;while(paths.has(name))name=base+'_'+(++duplicate)+'.png';paths.add(name);entries.push({name,config:{...(layout==='square'?skuImageConfig(c,skuMode):clone(c)),layout}});}});
 }return entries;
}

/** 先固定预览、再核验来源和配置。保存和导图分别确认，补导不重复提交。 */
export function openGlobalBatch(api){
 const {openDialog,esc,toast,getConfigs,getCatalog,apply}=api;
 const slots=[...new Set(getConfigs().flatMap(c=>(c.parts||[]).map(p=>p.slot)).filter(Boolean))];
 const money=value=>value===null?'待补':new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(value);
 const delta=value=>value===null?'待补':`${value>0?'+':''}${money(value)} 元`;
 openDialog('批量修改配件与导图',`
 <div class="gb-intro"><b class="gb-shop">${esc(api.shopName||'本店')}</b><span>展示配件与实际 BOM 同步替换${api.saveBatch?' · 批量保存按 100 套 / 1 MiB 分批':''}</span>
 <button type="button" id="global-addons">特例：只改加购 / 展示名称</button></div>
 <section id="global-tasks" aria-label="替换任务"></section>
 <div class="gb-grid">
  <div class="gb-left">
   <strong>① 选择原配件</strong>
   <div class="gb-row gb-filter"><input id="global-query" type="search" placeholder="搜索型号 / ERP ID / 链接 / SPU" aria-label="查找原配件">
   <select id="global-slot" aria-label="按配件部位筛选"><option value="">全部部位</option>${slots.map(slot=>`<option>${esc(slot)}</option>`).join('')}</select></div>
   <div id="global-candidates" class="gb-list" aria-label="原配件列表"></div>
   <div class="gb-section" hidden>
    <div class="gb-row gb-wrap"><strong>② 受影响链接 <span id="global-summary"></span></strong>
     <label><input id="global-all" type="checkbox"> 全选</label></div>
    <div class="gb-row gb-filter"><input id="global-link-q" type="search" placeholder="筛选链接名称或 SPU" aria-label="筛选受影响链接"><select id="global-zone" aria-label="链接分区"><option value="all">全部分区</option><option value="live">仅链接区（在售）</option></select></div>
    <div id="global-links" class="gb-list"></div>
   </div>
  </div>
  <div class="gb-right">
   <div id="global-replace-mode">
    <strong>③ 选择新配件</strong>
    <div class="gb-row gb-picker">
     <div id="global-product-search"><input id="global-new-query" type="search" autocomplete="off" placeholder="输入型号、品牌或 ERP ID" aria-label="选择新配件"></div>
     <button type="button" id="global-new-clear">清空</button>
    </div>
    <div id="global-compare" class="gb-card"></div>
    <div class="gb-card">
     <div class="gb-row gb-wrap"><strong>④ 数量与同步调价</strong><label class="gb-qty">统一数量 <input id="global-qty" type="number" min="1" step="1" placeholder="保留原数量"></label></div>
     <div class="gb-modes" role="group" aria-label="同步调价策略">${Object.entries(priceModes).map(([id,label])=>`<button type="button" data-global-price="${id}">${label}</button>`).join('')}
     <label id="global-fixed-wrap" hidden><input id="global-fixed" type="number" step="0.01" aria-label="固定加减金额"> 元</label></div>
     <small id="global-price-hint"></small>
    </div>
   </div>
   <div id="global-text-mode" class="gb-card" hidden>
    ${batchTextWarning('global',Boolean(api.openSources),true)}
    <div class="gb-modes" role="group" aria-label="手工覆写类型"><button type="button" data-global-text-mode="upgrade">手工改加购描述</button>
    <button type="button" data-global-text-mode="displayName">手工改展示名称</button></div>
    <div id="global-text-current"></div><textarea id="global-text" rows="2" aria-label="新文案"></textarea>
    <button type="button" id="global-text-clear">清空（清除/恢复原名）</button>
   </div>
   <div class="gb-card gb-export">
    <div class="gb-row gb-wrap"><label><input id="global-export" type="checkbox" ${api.webLite?'disabled':''}> 保存后导出图片</label><select id="global-image-kind" aria-label="图片类型"><option value="both">配置图和 SKU 图</option><option value="long">配置图</option><option value="square">SKU 图</option></select>
    <select id="global-export-scope" aria-label="导出范围"><option value="all">所有配置</option><option value="changed">仅变动配置</option></select>
    <select id="global-sku-mode" aria-label="图片样式"><option value="saved">按配置链接样式</option><option value="dedicated">专用 SKU 排版</option><option value="padded">详情图补白 1:1</option></select></div>
    ${api.saveBatch?salesHoldControl('global-hold'):''}
   </div>
   <div class="gb-preview" hidden><div><strong>修改明细预览</strong><button type="button" id="global-edit">返回编辑 ↑</button></div><div id="global-diff"></div></div>
  </div>
 </div>
 <div class="gb-foot"><span id="global-foot-summary"></span><div>
 <button type="button" id="global-preview">预览全部任务</button>
 <button type="button" id="global-apply" class="${api.saveBatch?'':'primary'}" disabled>${api.draftFirst?'仅应用到本机草稿':'应用并保存'}</button>
 ${api.saveBatch?'<button type="button" class="primary" id="global-save" disabled></button>':''}</div></div>
 <p id="global-status" role="status" class="hint"></p>
 <div class="gb-actions"><button type="button" id="global-retry" class="hidden">导出刚修改的链接图片</button>
 <button type="button" id="global-undo" class="hidden">一键还原本次修改</button></div>`);
 const $=selector=>document.querySelector(selector),root=$('#global-status'),dialog=root.closest('dialog');
 dialog.classList.add('global-batch-dialog','gb-redesign');
 const records=mountRecords(api,$('.gb-intro'),row=>replacementDiff({changes:[row]}));
 /* DETAIL_LAB_ONLY */
 let replaceAfterBtn=null,savedReplaceIds=null,savedReplaceOptions=null,exportDestSelect=null;
 if(typeof window.openDoudianReplaceTasks==='function'){
  const openReplaceBtn=document.createElement('button');
  openReplaceBtn.type='button';
  openReplaceBtn.id='global-open-doudian-replace';
  openReplaceBtn.textContent='抖店自动换图任务（测试版）';
  openReplaceBtn.onclick=()=>{if(!busy)window.openDoudianReplaceTasks(savedReplaceIds||[],savedReplaceOptions||null);};
  $('.gb-intro').append(openReplaceBtn);
  replaceAfterBtn=document.createElement('button');
  replaceAfterBtn.type='button';
  replaceAfterBtn.id='global-doudian-replace';
  replaceAfterBtn.className='hidden';
  replaceAfterBtn.textContent='去抖店自动换图（测试版）';
  replaceAfterBtn.onclick=()=>{if(!busy)window.openDoudianReplaceTasks(savedReplaceIds||[],savedReplaceOptions||null);};
  $('#global-retry').after(replaceAfterBtn);
  const exportLabel=$('#global-export')?.closest('label');
  if(exportLabel&&!api.webLite){
   if(exportLabel.lastChild?.nodeType===3)exportLabel.lastChild.textContent=' 保存后处理图片';
   exportDestSelect=document.createElement('select');
   exportDestSelect.id='global-export-dest';
   exportDestSelect.setAttribute('aria-label','图片处理方式');
   exportDestSelect.innerHTML='<option value="doudian-auto" selected>自动生成抖店换图任务（测试版，异常项再导图）</option><option value="local-export">直接导出全部图片到本地</option>';
   exportLabel.after(exportDestSelect);
  }
 }
 const useDoudianAuto=()=>typeof window.openDoudianReplaceTasks==='function'&&exportDestSelect?.value==='doudian-auto';
 /* END_DETAIL_LAB_ONLY */
 if(records&&api.advanced){
  const advanced=document.createElement('button');advanced.type='button';advanced.textContent='新增 / 删除 / 分开展示与实际配件';
  advanced.onclick=()=>{if(!tasks.snapshot().some(t=>t.original||t.replacement)||window.confirm('切换到增删换件将清空当前未保存的任务，继续？'))api.advanced();};$('.gb-intro').append(advanced);
 }
 let record=null;
 let original=null,groups=[],productIds=new Set(),picker,plan=null,busy=false,mode='replace',priceMode='none',texts={upgrade:'',displayName:''};
 let exportIds=null,changedConfigIds=null,undoRecords=null,draftSnapshots=null,appliedLabel='';
 const controller=new AbortController(),signal=controller.signal;
 dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();},{signal});
 dialog.addEventListener('close',()=>{controller.abort();destroyProductSearch(pickerRoot);dialog.classList.remove('global-batch-dialog','gb-redesign');},{once:true,signal});
 const pickerRoot=$('#global-product-search'),newInput=$('#global-new-query');
 const status=message=>{if(root.isConnected)root.textContent=message;};
 const preview=dialog.querySelector('.gb-preview'),editor=dialog.querySelector('.gb-right');
 $('#global-edit').onclick=()=>{editor.scrollTop=0;editor.scrollIntoView({block:'nearest'});};
 const hold=()=>!!$('#global-hold')?.checked;
 const blank=()=>({original:null,productIds:[],selectedProducts:[],replacement:null,qty:'',query:'',slot:'',zone:'all',linkQuery:'',pricing:{mode:'none',amount:''},texts:{upgrade:'',displayName:''}});
 const capture=()=>({original,partKey:original?.key,occurrences:original?.occurrences,productIds:chosen().map(row=>row.id),selectedProducts:[...productIds],replacement:picker?.row()||null,
  qty:$('#global-qty').value===''?null:Number($('#global-qty').value),query:$('#global-query').value,slot:$('#global-slot').value,zone:$('#global-zone').value,
  linkQuery:$('#global-link-q').value,pricing:{mode:priceMode,amount:$('#global-fixed').value},texts});
 const exportOptions=ids=>({imageKind:$('#global-image-kind').value,configIds:$('#global-export-scope').value==='changed'?ids:null,skuMode:$('#global-sku-mode').value});
 const isDraft=row=>row.configs.some(c=>c.productDraft===true||c.emptyLinkDraft===true);
 const inZone=(row,zone)=>zone==='all'||(zone==='draft')===isDraft(row);
 const chosen=()=>groups.filter(row=>productIds.has(row.id)&&inZone(row,$('#global-zone').value));
 const summary=()=>{
  const links=chosen(),hit=new Set(links.flatMap(g=>g.matches.map(c=>c.id))).size;
  $('#global-summary').textContent=`（已选 ${links.length} 链 · ${hit} 套，自动跳过草稿）`;
  const currentMode=mode==='replace'?'批量换件':mode==='upgrade'?'手工改加购描述':'手工改展示名称';
  $('#global-foot-summary').textContent=`${currentMode} · ${plan?new Set(plan.changes.map(row=>row.productId)).size:links.length} 个链接 · ${plan?.changes.length??hit} 套配置${api.saveBatch?(hold()?' · 服务端确认后进入任务清单':' · 保存后更新销售端'):''}`;
  if(api.saveBatch)$('#global-save').textContent='应用并保存到服务端'+(hold()?' → 进入任务清单':'');
 };
 const previewButtons=value=>{
  $('#global-apply').disabled=!value;
  if(api.saveBatch)$('#global-save').disabled=!value;
 };
 const invalidate=()=>{
  if(!root.isConnected)return;
  if(plan&&!busy)status('');
  plan=null;previewButtons(false);preview.hidden=true;$('#global-diff').replaceChildren();summary();
 };
 const updateParts=()=>{
  const configs=getConfigs(),rows=partUsageSummary(configs,$('#global-query').value,$('#global-slot').value).slice(0,100);
  const byId=new Map(configs.map(c=>[c.id,c]));
  $('#global-candidates').innerHTML=rows.map((row,i)=>{
   const part=byId.get(row.occurrences[0].configId)?.parts.find(p=>key(p)===row.key);
   return `<button type="button" class="gb-item" data-global-part="${i}" aria-pressed="${row.key===original?.key}"><span><b>${esc(row.name)}</b>
   <small>${esc(row.slots.join('、'))} · ERP ID ${esc(row.goodsId||'未绑定')} · 核算 ¥${money(partPrice(part,'tax'))}</small></span><span class="gb-tag">${row.linkCount} 链</span></button>`;
  }).join('')||'<p class="hint">没有匹配配件。</p>';
  for(const button of dialog.querySelectorAll('[data-global-part]'))button.onclick=()=>selectPart(rows[Number(button.dataset.globalPart)]);
 };
 const updateLinks=()=>{
  // 没有原配件时让候选列表占满左栏，选中后再显示链接筛选。
  $('.gb-section').hidden=!original;
  const search=$('#global-link-q').value.trim().toLowerCase(),zone=$('#global-zone').value;
  const visible=groups.filter(row=>inZone(row,zone)&&[row.name,row.spu].join(' ').toLowerCase().includes(search));
  const all=$('#global-all'),count=visible.filter(row=>productIds.has(row.id)).length;
  all.disabled=!visible.length;all.checked=!!count&&count===visible.length;all.indeterminate=!!count&&count<visible.length;
  all.onchange=()=>{for(const row of visible)all.checked?productIds.add(row.id):productIds.delete(row.id);selectionChanged();};
  $('#global-links').innerHTML=visible.map(row=>`<label class="gb-item"><input type="checkbox" data-global-link value="${esc(row.id)}" ${productIds.has(row.id)?'checked':''}>
  <span><b title="${esc(row.name)}">${esc(row.name)}</b><small>SPU ${esc(row.spu||'未填写')} · ${row.matches.length}/${row.configs.length} 套</small></span>
  <span class="gb-tag ${isDraft(row)?'':'gb-live'}">${isDraft(row)?'草稿区':'链接区'}</span></label>`).join('')||'<p class="hint">当前筛选无链接。</p>';
  for(const el of dialog.querySelectorAll('[data-global-link]'))el.onchange=()=>{el.checked?productIds.add(el.value):productIds.delete(el.value);selectionChanged();};
  summary();
 };
 const oldPart=()=>{const c=groups[0]?.matches[0];return c&&(actualParts(c).find(p=>p.slot===original?.occurrences[0].slot)??c.parts.find(p=>key(p)===original?.key));};
 let costRows,costById;
 const costs=()=>{
  const rows=api.getCosts?.()??[];
  if(rows!==costRows){costRows=rows;costById=Map.groupBy(rows,row=>row.goodsId);}
  return costById;
 };
 const stock=row=>{
  if(api.getStock&&row?.goodsId){
   const report=api.getStock(row.goodsId);
   return report.available??report.reason??'库存未知';
  }
  return costs().get(row?.goodsId)?.[0]?.stockAvailable??row?.stockAvailable??'待补';
 };
 // 未选择时仅提示操作。选中后区分缺失与真实零价、零库存，不参与差价计算。
 const priceText=value=>value===null?'待补':'¥'+money(value);
 const partInfo=(part,isNew)=>{
  const label=isNew?'新配件':'原配件';
  const content=part?`<div><strong>${esc(part.name||'未命名配件')}</strong>
   <div class="gb-metrics"><span>ERP 价 <b>${priceText(partPrice(part,'erp'))}</b></span>
    <span>核算价 <b>${priceText(partPrice(part,'tax'))}</b></span>
    <span>可销库存 <b>${esc(String(stock(part)).trim()||'待补')}</b></span></div></div>`:
   `<span class="gb-prompt">${isNew?'请搜索并选择新配件':'请选择要替换的原配件'}</span>`;
  return `<div class="gb-part${isNew?' gb-next':''}"><span class="gb-label">${label}</span>${content}</div>`;
 };
 const updateRight=()=>{
  const old=oldPart(),next=picker?.row(),erp=priceDifference(old,next,'erp'),tax=priceDifference(old,next,'tax');
  $('#global-compare').innerHTML=partInfo(old,false)+partInfo(next,true)+(old&&next?
   `<div class="gb-modes"><span class="gb-tag gb-live">ERP 价差 ${delta(erp)}</span><span class="gb-tag gb-live">核算价差 ${delta(tax)}</span></div>`:'');
  $('#global-fixed-wrap').hidden=priceMode!=='fixed';
  for(const el of dialog.querySelectorAll('[data-global-price]'))el.setAttribute('aria-pressed',el.dataset.globalPrice===priceMode);
  $('#global-price-hint').textContent=priceMode==='none'?'保持到手价。':`${priceModes[priceMode]} · 整数元取整，空价跳过。`;
  $('#global-replace-mode').hidden=mode!=='replace';$('#global-text-mode').hidden=mode==='replace';
  $('#global-addons').textContent=mode==='replace'?'特例：只改加购 / 展示名称':'返回批量换配件';
  for(const el of dialog.querySelectorAll('[data-global-text-mode]'))el.setAttribute('aria-pressed',el.dataset.globalTextMode===mode);
  if(mode!=='replace'){
   const display=groups[0]?.matches[0]?.parts.find(p=>key(p)===original?.key);
   const current=mode==='upgrade'?display?.upgrade:display?.displayName||display?.name;
   $('#global-text-current').textContent=`当前配件 ${original?.name||'待选'} · ${current||'无文案'}`;
   $('#global-text').placeholder=mode==='upgrade'?'留空清除原加购描述':'留空恢复原配件名称';
   if(document.activeElement!==$('#global-text'))$('#global-text').value=texts[mode];
  }
  summary();
 };
 function mountPicker(selected=''){
  newInput.value=getCatalog().find(row=>row.sourceId===selected)?.name||'';
  return mountProductSearch(pickerRoot,{getRows:getCatalog,getCosts:costs,inputElement:newInput,dropdown:true,inlineSelection:true,
   preserveSelection:true,showEmpty:true,slot:original?.slots[0],idKey:'sourceId',selected,label:'选择新配件',
   describe:row=>`${row.category||row.slot||'配件'} · ERP ID ${row.goodsId||'未绑定'} · ERP ¥${money(partPrice(row,'erp'))} · 核算 ¥${money(partPrice(row,'tax'))} · 可销 ${stock(row)}`,
   showStock:false,onChange:()=>{invalidate();updateRight();tasks.refresh();}});
 }
 function recalcGroups(){
  groups=original?usageGroups(getConfigs(),original.key,'',original.occurrences):[];
 }
 function selectPart(row){
  if(original?.key===row.key&&JSON.stringify(original.occurrences)===JSON.stringify(row.occurrences))return;
  original=row;recalcGroups();
  const zone=groups.some(g=>!isDraft(g))?'live':groups.some(isDraft)?'draft':'all';$('#global-zone').value=zone;$('#global-link-q').value='';
  productIds=new Set(groups.filter(g=>inZone(g,zone)).map(g=>g.id));
  picker=mountPicker();updateParts();selectionChanged();
  // 展开链接后列表变矮，保留刚选中的型号在可见区域。
  dialog.querySelector('[data-global-part][aria-pressed=true]')?.scrollIntoView({block:'nearest'});
 }
 function selectionChanged(){updateLinks();invalidate();updateRight();tasks.refresh();}
 const tasks=mountBatchTasks({root:$('#global-tasks'),prefix:'global',esc,invalidate,isBusy:()=>busy,blank,capture,compact:true,addLabel:'＋ 添加替换任务',
  describe:task=>task.original?`${task.original.name} → ${task.replacement?.name||'待选'} · ${task.productIds.length} 链`:'待选配件',
  restore:task=>{
   original=task.original;productIds=new Set(task.selectedProducts);texts=task.texts;priceMode=task.pricing.mode;
   $('#global-query').value=task.query;$('#global-slot').value=task.slot;$('#global-zone').value=task.zone;$('#global-link-q').value=task.linkQuery;
   $('#global-qty').value=task.qty??'';$('#global-fixed').value=task.pricing.amount;
   editor.scrollTop=0;
   recalcGroups();picker=mountPicker(task.replacement?.sourceId||'');updateParts();updateLinks();updateRight();
  }
 });
 const setMode=value=>{mode=value;invalidate();updateRight();};
 $('#global-addons').onclick=()=>setMode(mode==='replace'?'upgrade':'replace');
 $('#global-back-replace').onclick=()=>setMode('replace');
 if(api.openSources)$('#global-source-maintain').onclick=api.openSources;
 for(const el of dialog.querySelectorAll('[data-global-text-mode]'))el.onclick=()=>setMode(el.dataset.globalTextMode);
 $('#global-text').oninput=event=>{texts={...texts,[mode]:event.target.value};invalidate();};
 $('#global-text-clear').onclick=()=>{texts={...texts,[mode]:''};invalidate();updateRight();};
 $('#global-new-clear').onclick=()=>{picker.clear();newInput.focus();};
 $('#global-query').oninput=updateParts;$('#global-slot').onchange=updateParts;
 $('#global-link-q').oninput=updateLinks;$('#global-zone').onchange=selectionChanged;
 $('#global-qty').oninput=invalidate;$('#global-fixed').oninput=invalidate;
 $('#global-hold')?.addEventListener('change',summary);
 for(const el of dialog.querySelectorAll('[data-global-price]'))el.onclick=()=>{priceMode=el.dataset.globalPrice;invalidate();updateRight();};
 for(const id of ['global-image-kind','global-export','global-export-scope','global-sku-mode'])$('#'+id).onchange=invalidate;
 /* DETAIL_LAB_ONLY */
 if(exportDestSelect)exportDestSelect.onchange=invalidate;
 /* END_DETAIL_LAB_ONLY */
 const byLink=approved=>{
  const links=new Map();
  for(const change of approved.changes){
   if(!links.has(change.productId))links.set(change.productId,[]);
   links.get(change.productId).push(change);
  }
  return [...links.values()].map(rows=>`<details open><summary>${esc(rows[0].product)} · ${rows.length} 套</summary>${rows.map(row=>`
   <div class="gb-diff-row"><strong>${esc(row.before.shortName||row.name)}</strong>
   ${mode==='replace'?esc(replacementDiff({changes:[row]}).split('\n').slice(1).filter(line=>!line.startsWith('到手价')).join('\n')):
    esc(batchTextDiff(row,mode,{global:true}))}
   ${row.priceSkipped?'<small>到手价为空，跳过调价</small>':row.before.price!==row.after.price?`<b class="gb-price-change">到手价 ${esc(row.before.price)} → ${esc(row.after.price)} 元</b>`:''}</div>`).join('')}</details>`).join('');
 };
 $('#global-preview').onclick=async()=>{if(busy)return;try{
  plan=null;previewButtons(false);
  const rows=tasks.snapshot();
  // 直存后撤销记录可能未能回读详情。再次预览须从完整配件生成变更，不能修改摘要。
  if(api.loadScope){
   const links=new Set(rows.flatMap(row=>row.productIds));
   const missing=getConfigs().filter(c=>links.has(c.productId)&&!hasBatchDetail(c));
   if(missing.length){
    lock(true);status('正在补载配件详情…');
    try{await api.loadScope(missing.map(c=>c.id));}finally{lock(false);}
    if(!root.isConnected||!dialog.open)return;
    if(getConfigs().some(c=>links.has(c.productId)&&!hasBatchDetail(c)))throw Error('配置详情未载入，请重新预览。');
   }
  }
  const configs=getConfigs();
  plan=mode==='replace'?replacementTasksPlan(configs,rows):upgradeDescriptionTasksPlan(configs,rows.map(row=>({
   ...row,partKeys:row.partKey?[row.partKey]:[],slot:'',configIds:row.occurrences?.map(item=>item.configId),description:row.texts[mode],
  })),mode);
  if(api.capturePreview)plan.nasPreview=api.capturePreview(plan.changes.map(row=>row.before));
  if(mode!=='upgrade'&&api.memoryGuard&&!await api.memoryGuard.preview(plan)){invalidate();status('已取消预览，请核对内存规格。');return;}
 /* DETAIL_LAB_ONLY */
  const autoDoudian=$('#global-export').checked&&useDoudianAuto();
 /* END_DETAIL_LAB_ONLY */
  const images=$('#global-export').checked/* DETAIL_LAB_ONLY */&&!autoDoudian/* END_DETAIL_LAB_ONLY */?exportEntries(configs,plan.productIds,$('#global-image-kind').value,exportOptions(plan.changes.map(c=>c.id))).length:0;
  $('#global-diff').innerHTML=byLink(plan)||'配置已是所选内容。';previewButtons(plan.changes.length);
  // 在右栏定位明细，保留左侧筛选和底部应用按钮。
  preview.hidden=false;
  preview.scrollIntoView({block:'start'});
  summary();
  status(/* DETAIL_LAB_ONLY */autoDoudian
   ? `${plan.taskCount} 条任务，将修改 ${plan.changes.length} 套配置，保存后自动生成 ${plan.productIds.length} 条抖店换图任务（异常项可导出人工替换）。请核对明细后应用。`
   :/* END_DETAIL_LAB_ONLY */ `${plan.taskCount} 条任务，将修改 ${plan.changes.length} 套配置${images?`，导出 ${images} 张图片`:''}。请核对明细后应用。`);
 }catch(error){invalidate();status(batchError(api,error));}};
 const exportImages=()=>{
  const options=exportOptions(changedConfigIds);
  return exportBatchImages(api,exportIds,status,{...options,snapshots:draftSnapshots,
   prepareImageTask:records?.images(record,options)});
 };
 let lockedControls=[];
 const lock=value=>{
  busy=value;
  if(value){lockedControls=[...dialog.querySelectorAll('input,textarea,select,button')].map(el=>({el,disabled:el.disabled}));lockedControls.forEach(({el})=>el.disabled=true);}
  else{lockedControls.forEach(({el,disabled})=>{if(el.isConnected)el.disabled=disabled;});lockedControls=[];}
 };
 async function execute(server){
  if(busy||!plan)return;
  const approved=plan,auto=$('#global-export').checked,keep=hold();let saved=false;
 /* DETAIL_LAB_ONLY */
  const autoDoudian=auto&&useDoudianAuto();
 /* END_DETAIL_LAB_ONLY */
  try{
   for(const row of approved.replacements??[])if(JSON.stringify(getCatalog().find(r=>r.sourceId===row.sourceId))!==JSON.stringify(row))throw Error('新配件资料已变化，请重新预览');
   if(auto/* DETAIL_LAB_ONLY */&&!autoDoudian/* END_DETAIL_LAB_ONLY */)exportEntries(getConfigs(),approved.productIds,$('#global-image-kind').value,exportOptions(approved.changes.map(c=>c.id)));
   validateReplacement(approved,getConfigs());lock(true);
   status(`正在${api.draftFirst&&!server?'暂存':'保存'} ${approved.changes.length} 套配置…`);
   const batchSummary=tasks.snapshot().map(task=>
    mode==='replace'?`${task.original.name} → ${task.replacement.name} · ${priceModes[task.pricing.mode]}${task.pricing.mode==='fixed'?` ${task.pricing.amount} 元`:''}`:
     `${task.original.name} → ${task.texts[mode]||'清空'}`).join('；');
   const result=await (server?api.saveBatch(approved,{holdSales:keep,mode,summary:batchSummary}):apply(approved));
   saved=true;draftSnapshots=api.draftFirst?result.configs:null;exportIds=approved.productIds;changedConfigIds=approved.changes.map(c=>c.id);
   record=server&&mode==='replace'?await records?.save(approved,result.configs??getConfigs(),exportOptions(changedConfigIds)):null;
   undoRecords=server?null:captureBatchRevert(approved,getConfigs());
   $('#global-undo').classList.toggle('hidden',!undoRecords);$('#global-undo').textContent='一键还原本次修改';$('#global-retry').classList.remove('hidden');
   $('#global-retry').textContent=api.draftFirst&&!server?'按本次草稿导出链接图片':'导出刚修改的链接图片';
 /* DETAIL_LAB_ONLY */
   const formalChanges=approved.changes.filter(c=>!c.after?.productDraft&&!c.after?.emptyLinkDraft);
   const formalPids=[...new Set(formalChanges.map(c=>c.after.productId))];
   const formalChangedConfigIds=formalChanges.map(c=>c.id);
   const formalChangedConfigIdsByProduct={};
   for(const c of formalChanges){
    const pid=c.after.productId;
    if(!formalChangedConfigIdsByProduct[pid])formalChangedConfigIdsByProduct[pid]=[];
    if(!formalChangedConfigIdsByProduct[pid].includes(c.id))formalChangedConfigIdsByProduct[pid].push(c.id);
   }
   const committedSave=(!api.draftFirst||server)&&formalPids.length>0;
   const replaceLaunchOptions=committedSave?{
    exportScope:$('#global-export-scope').value,
    changedConfigIds:formalChangedConfigIds,
    changedConfigIdsByProduct:formalChangedConfigIdsByProduct,
    imageKind:$('#global-image-kind').value,
    skuMode:$('#global-sku-mode').value,
    autoGenerated:true,
    source:mode==='replace'?'batch-parts':'batch-addons',
    taskTitle:batchSummary||'批量修改配件换图'
   }:null;
   savedReplaceIds=committedSave?formalPids:null;
   savedReplaceOptions=replaceLaunchOptions;
   if(replaceAfterBtn){
    replaceAfterBtn.classList.toggle('hidden',!savedReplaceIds);
    if(savedReplaceIds)replaceAfterBtn.textContent=`去抖店自动换图（测试版，刚改的 ${savedReplaceIds.length} 条链接）`;
   }
 /* END_DETAIL_LAB_ONLY */
   appliedLabel=server?'已保存到服务端':api.draftFirst?'已应用到本机草稿':'已统一修改并保存';
   lock(false);tasks.reset();
   /* DETAIL_LAB_ONLY */
   if(autoDoudian){
    if(committedSave&&savedReplaceIds?.length){
     status(`${appliedLabel} ${approved.changes.length} 套配置，已自动生成 ${savedReplaceIds.length} 条抖店换图任务（异常项可在任务内导出人工替换图片）。`);
     window.openDoudianReplaceTasks(savedReplaceIds,replaceLaunchOptions);
    }else if(api.draftFirst&&!server){
     status('已应用到本机草稿；正式保存到服务端后才会自动生成抖店换图任务（如需草稿导图，可点下方「按本次草稿导出链接图片」）。');
    }else{
     status(`${appliedLabel} ${approved.changes.length} 套配置${server&&keep?' · 待同步任务可在顶部清单处理':''}。`);
    }
   }else/* END_DETAIL_LAB_ONLY */ if(auto){lock(true);await exportImages();}
   else status(`${appliedLabel} ${approved.changes.length} 套配置${server&&keep?' · 待同步任务可在顶部清单处理':''}。`);
  }catch(error){const message=batchError(api,error);status((saved?appliedLabel+'，导出未完成：':'修改未完成：')+message);toast?.(message);}
  finally{lock(false);if(root.isConnected){plan=null;previewButtons(false);$('#global-undo').disabled=!undoRecords;}}
 }
 $('#global-apply').onclick=()=>execute(false);
 $('#global-save')?.addEventListener('click',()=>execute(true));
 $('#global-undo').onclick=async()=>{
  if(busy||!undoRecords)return;
  try{
   lock(true);const reversal=batchRevertPlan(undoRecords,getConfigs());if(reversal.changes.length)await apply(reversal);
   undoRecords=null;/* DETAIL_LAB_ONLY */savedReplaceIds=null;savedReplaceOptions=null;if(replaceAfterBtn)replaceAfterBtn.classList.add('hidden');/* END_DETAIL_LAB_ONLY */invalidate();status(api.draftFirst?'已还原到本机草稿。':'已还原本次批量修改并保存。');
   $('#global-undo').textContent='本次修改已还原';
  }catch(error){status('还原未完成：'+batchError(api,error));}
  finally{lock(false);if(root.isConnected){$('#global-undo').disabled=!undoRecords;previewButtons(false);}}
 };
 $('#global-retry').onclick=async()=>{
  if(busy||!exportIds)return;
  try{lock(true);await exportImages();}
  catch(error){status(appliedLabel+'，导出未完成：'+batchError(api,error));}
  finally{lock(false);}
 };
 picker=mountPicker();updateParts();updateLinks();updateRight();
}

function batchTextWarning(prefix,withSource,withBack=false){
 return `<div class="batch-text-warning" role="note"><strong>仅局部手工覆写、会脱离输出源跟随；全店统一修改请改输出源</strong>
  ${withSource?`<button type="button" id="${prefix}-source-maintain">去输出源维护</button>`:''}
  ${withBack?`<button type="button" id="${prefix}-back-replace">返回批量换配件</button>`:''}</div>`;
}

// NAS 详情进入编辑器时已补齐旧版默认模块；索引中的展示配件不能代替实际 BOM。
export const hasBatchDetail=c=>Array.isArray(c?.parts)&&Array.isArray(c.actualParts)&&Array.isArray(c.modules);

/** 提交独立快照任务，业务弹窗只订阅文字进度；关闭后任务中心继续保留。 */
export async function exportBatchImages(api,exportIds,status=()=>{},options={}){
 function launch(plan){
  const task=startImageExportTask({...plan,title:'批量修改后导图',renderImage:api.renderImage,saveFolder:api.saveFolder,
   download:api.download,status,signal:options.signal,...options.prepareImageTask?.(plan)});
  options.onTask?.(task);return task.done;
 }
 // 补缺使用已持久化的渲染输入，跳过读取现用配置、保存配置和重新分配文件名。
 if(options.preparedImages)return launch(options.preparedImages);
 const active=()=>{if(options.signal?.aborted)throw options.signal.reason||new DOMException('图片导出已取消','AbortError');};
 // 保存可能与继续编辑并行，先固定本次点击的完整输入。
 // 草稿导图始终使用本次应用的快照，SKU 样式只用于本次图片。
 if(api.draftFirst&&!options.snapshots)throw Error('请先应用修改到本机草稿');
 active();const snapshots=clone(options.snapshots||api.getConfigs());
 // 摘要参与整链编号，但只补本次出图的缺项。加载器即使多返回了同 ID 的旧值，也不能覆盖完整草稿。
 const links=new Set(exportIds),selected=options.configIds==null?null:new Set(options.configIds);
 const targets=snapshots.filter(c=>!c.deletedAt&&links.has(c.productId)&&(!selected||selected.has(c.id)));
 if(selected&&new Set(targets.map(c=>c.id)).size!==selected.size)throw Error('部分配置已不在导出范围，未生成图片，请重新预览。');
 const missing=new Set(targets.filter(c=>!hasBatchDetail(c)));
 if(missing.size){
  const message='部分配置详情未载入，未生成图片，请重新导出。';
  if(!api.loadExportConfigs)throw Error(message);
  let loaded;
  try{loaded=await api.loadExportConfigs([...missing].map(c=>c.id));}
  catch(error){active();throw Error(message,{cause:error});}
  active();
  if(!Array.isArray(loaded)||loaded.some(c=>!c?.id))throw Error(message);
  const full=new Map(loaded.map(c=>[c.id,c]));
  for(const [index,row] of snapshots.entries())if(missing.has(row)){
   const detail=full.get(row.id);
   if(!hasBatchDetail(detail)||detail.deletedAt||detail.productId!==row.productId||row.shopId&&detail.shopId!==row.shopId)throw Error(message);
   snapshots[index]=clone(detail);
  }
 }
 // 重试保留业务快照，但固定样式采用本次点击时的已保存选择。
 if(!api.draftFirst&&options.snapshots&&api.getSkuModes){const modes=api.getSkuModes();for(const c of snapshots){if(modes.has(c.id))c.skuExportMode=modes.get(c.id);}}
 if(!options.snapshots)await api.save?.();active();
 const entries=exportEntries(snapshots,exportIds,options.imageKind||'both',{configIds:options.configIds??null,skuMode:options.skuMode,linkScope:options.linkScope,allowMissingSpu:Boolean(options.allowMissingSpu)});
 // 导图任务只捕获本次点击时的链接文案，后续编辑不改变队列。
 if(api.projectExportConfig)for(const entry of entries)entry.config=api.projectExportConfig(entry.config);
 if(!entries.length)throw Error('本次没有可导出的链接配置');
 if(api.memoryGuard&&!await api.memoryGuard.images(entries)){status('已取消图片导出，请核对内存规格。');return {phase:'cancelled'};}
 active();
 // 仅对实际导出的 SKU 目标保存明确选择，沿用模式不触发写入。
 if(!api.draftFirst)await api.saveSkuMode?.([...new Set(entries.filter(e=>e.config.layout==='square').map(e=>e.config.id))],options.skuMode);
 const directories=[...new Set(entries.map(entry=>entry.name.split('/')[0]))];
 const name=directories.length===1?directories[0]:`批量导出图片_${Date.now()}`;
 if(directories.length===1)for(const entry of entries)entry.name=entry.name.slice(name.length+1);
 const exportShopIds=[...new Set(entries.map(entry=>entry.config?.shopId).filter(Boolean))];
 const report={
  ...(exportShopIds.length===1?{shopId:exportShopIds[0]}:{}),
  source:api.draftFirst?'本机草稿':'已保存配置',
  kind:options.imageKind||'both',
  skuMode:options.skuMode||'saved'
 };
 return launch({name,report,entries:entries.map(entry=>({...entry,key:JSON.stringify([entry.config.id,entry.config.layout])}))});
}
