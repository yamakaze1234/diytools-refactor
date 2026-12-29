import {imageChoice,takeChoice} from './image-choice.js';
import {markSourceFieldManual} from './source-follow.js';
import {linkBatchScope} from './link-batch-scope.js';
import {replaceable} from './product-drafts.js';
import {mountRecords} from './batch-records.js';
/** 单链接配件批量维护：支持展示与实际 BOM 范围、多条任务和变更后图片导出。 */
import {syncAutoShortName,shortNameDiff} from './short-name-poster.js';
import {actualParts,ensureActualParts} from './actual-parts.js';
import {clone,slots,productGroups} from './core.js';
import {insertPartBySlot} from './part-slot-order.js';
import {replaceSourcePart} from './source.js';
import {replacementDiff,applyReplacement,batchDraftHint,findPartUsage,replacementPlan,validateReplacement} from './global-batch.js';
import {mountProductSearch} from './product-search.js';
import {validateBatchSources} from './batch-save.js';
import {salesHoldControl} from './pending-image-bar.js';

/** 批量应用以预览时的本机草稿为基线，有在途回执时整批保留。 */
export function applyNasPartDraft(plan,{workspace,busy,configs,catalog,checkpoint,remember,changed}){
 if(busy||!workspace.canWrite())throw Error('请确认写入权限并等待当前操作完成。');
 validateBatchSources(plan,catalog);
 const targets=validateReplacement(plan,configs);
 const blocked=targets.find(config=>workspace.pending(config.id));
 if(blocked)throw Error(`「${blocked.name}」有未确认的保存，请先查询保存结果。`);
 const ids=targets.map(config=>config.id);
 if(!ids.length)return ids;
 checkpoint(ids);
 applyReplacement(plan,targets);
 remember(ids);
 changed(ids);
 return ids;
}

export function additionPlan(configs,productId,row,slot,qty){
 if(!row||row.deletedAt)throw Error('请选择有效的新配件');
 if(!slots.includes(slot))throw Error('请选择配件槽位');
 if(!Number.isInteger(qty)||qty<1)throw Error('数量必须是正整数');
 const targets=configs.filter(c=>replaceable(c)&&(productId===null||c.productId===productId));
 if(targets.some(c=>row.shopId&&c.shopId!==row.shopId))throw Error('请选择当前店铺的配件');
 const occupied=targets.filter(c=>c.parts.some(p=>p.slot===slot&&(p.name||p.goodsId)));
 if(occupied.length)throw Error(`${occupied.map(c=>c.name).join('、')} 的 ${slot} 已有配件，请使用查找替换或选择空槽位`);
 return {productIds:[...new Set(targets.map(c=>c.productId))],replacement:clone(row),changes:targets.map(c=>{
  const after=clone(c);let i=after.parts.findIndex(p=>p.slot===slot);
  // 缺失槽位按规范槽位顺序插入，保证先删后加或新增槽位后仍与总表一致。
  if(i<0)i=insertPartBySlot(after.parts,{slot});
  replaceSourcePart(after,i,row);after.parts[i].qty=qty;
  syncAutoShortName(after);
  return {id:c.id,name:c.name,product:c.product,before:clone(c),after};
 })};
}

const targetFields=scope=>{
 const fields=['parts','actualParts'].filter(field=>scope[field]);
 if(!fields.length)throw Error('请至少勾选展示配件或实际配置');
 return fields;
};
export function scopedPartUsage(configs,query,scope,linkScope){
 const fields=targetFields(scope);
 return findPartUsage(configs.map(c=>({...c,parts:fields.flatMap(field=>field==='parts'?c.parts:actualParts(c))})),query,'','',false,linkScope?.allowed);
}
const partIdentity=p=>String(p.goodsId||'').trim()&&String(p.goodsId)!=='0'?`id:${p.goodsId}`:`name:${p.name}`;
function removalPlan(configs,partKey){
 if(!partKey)throw Error('请选择原配件');
 return {changes:configs.filter(c=>replaceable(c)&&c.parts.some(p=>partIdentity(p)===partKey)).map(c=>({id:c.id,name:c.name,product:c.product,before:clone(c),after:{...clone(c),parts:c.parts.filter(p=>partIdentity(p)!==partKey).map(p=>clone(p))}}))};
}
/** 依据选定范围和任务生成一条配件增删换计划。 */
export function linkPartsPlan(configs,{scope={parts:true,actualParts:true},mode='replace',partKey,row,slot,qty=null,syncShortName=true,linkScope}){
 configs=configs.filter(linkScope?.allowed??replaceable);
 const fields=targetFields(scope),changes=new Map(),productIds=[...new Set(configs.map(c=>c.productId))],byId=new Map(configs.map(c=>[c.id,c]));
 for(const field of fields){
  // Field plans only edit parts/addons; full snapshots are captured once when merging.
  const inputs=configs.map(c=>({id:c.id,productId:c.productId,product:c.product,spu:c.spu,shopId:c.shopId,name:c.name,deletedAt:c.deletedAt,parts:field==='parts'?c.parts:actualParts(c),addons:c.addons}));
  const plan=mode==='add'?additionPlan(inputs,null,row,slot,qty):row==null?removalPlan(inputs,partKey):replacementPlan(inputs,partKey,productIds,row,qty);
  for(const change of plan.changes){
   const original=byId.get(change.id);
   if(!changes.has(change.id)){const after=clone(original);ensureActualParts(after);changes.set(change.id,{...change,before:clone(original),after});}
   const merged=changes.get(change.id);merged.after[field]=change.after.parts;
   if(field==='parts'){
    merged.after.addons=change.after.addons;
    // 原配件明确手改的展示名和升级说明保留在展示行，新来源的实际型号不受影响。
    if(linkScope?.draft&&mode==='replace'&&row)for(const [i,old] of original.parts.entries()){
     if(partIdentity(old)!==partKey)continue;
     const next=merged.after.parts[i];
     if(old.displayName){next.displayName=old.displayName;markSourceFieldManual(next,'name');}
     if(old.sourceFollow?.upgrade?.mode==='manual'||(!old.sourceFollow?.upgrade&&old.upgrade)){
      next.upgrade=old.upgrade??'';markSourceFieldManual(next,'upgrade');
     }
    }
   }
  }
 }
 if(syncShortName&&scope.parts)for(const {after} of changes.values())syncAutoShortName(after);
 return {changes:[...changes.values()],productIds,replacement:clone(row),scope:{...scope}};
}
export function linkPartsDiff(plan){
 return plan.changes.map(c=>c.product+' / '+c.name+'\n'+(shortNameDiff(c)?shortNameDiff(c)+'\n':'')+linkPartsOverview({...plan,overview:[c]}).filter(r=>r.changed).map(r=>`${r.field==='parts'?'展示配件':'实际配置'} · ${r.slot}：${r.before?.name||'空'} ×${r.before?.qty||0} → ${r.after?`${r.after.name} ×${r.after.qty}`:'删除'}`).join('\n')).join('\n\n');
}

// Build on copies so a later invalid rule cannot partially modify live data.
/** 依次模拟多条任务，得到可统一预览与应用的最终变更。 */
export function linkPartsBatchPlan(configs,{scope={parts:true,actualParts:true},rules=[],linkScope}){
 targetFields(scope);
 if(!rules.length)throw Error('请至少添加一条修改任务');
 const originals=configs.filter(linkScope?.allowed??replaceable),working=clone(originals),results=[];
 if(!working.length)throw Error('请选择需要修改的配置');
 for(const [index,rule] of rules.entries()){
  try{
   if(!['replace','add'].includes(rule.mode))throw Error('请选择操作');
   if(rule.mode==='replace'&&!rule.partKey)throw Error('请选择原配件');
   if(rule.mode==='add'&&!rule.row||rule.row?.deletedAt)throw Error('请选择有效的新配件');
   if(working.some(c=>rule.row?.shopId&&c.shopId!==rule.row.shopId))throw Error('请选择当前店铺的配件');
   const step=linkPartsPlan(working,{...rule,scope,syncShortName:false,linkScope});
   const byId=new Map(step.changes.map(c=>[c.id,c.after]));
   for(let i=0;i<working.length;i++)if(byId.has(working[i].id))working[i]=byId.get(working[i].id);
   results.push({mode:rule.mode==='replace'&&rule.row==null?'delete':rule.mode,count:step.changes.length,name:rule.row?.name||rule.partKey});
  }catch(error){throw Error(`第 ${index+1} 条任务：${error.message}`);}
 }
 const changes=working.flatMap((after,i)=>JSON.stringify(after)===JSON.stringify(originals[i])?[]:[{id:after.id,name:after.name,product:after.product,before:clone(originals[i]),after}]);
 // 连续规则可能先删后加，只对最终有展示变化的配置计算一次。
 if(scope.parts)for(const {after} of changes)syncAutoShortName(after);
 return {linkScope,scope:{...scope},changes,productIds:[...new Set(originals.map(c=>c.productId))],replacements:rules.filter(r=>r.row!=null).map(r=>clone(r.row)),rules:results,overview:working.map((after,i)=>({id:after.id,name:after.name,product:after.product,before:clone(originals[i]),after}))};
}

/** 汇总各配置的修改前后内容，供用户核对批量结果。 */
export function linkPartsOverview(plan){
 return (plan.overview||plan.changes).flatMap(c=>targetFields(plan.scope).flatMap(field=>{
  const before=field==='parts'?c.before.parts:actualParts(c.before),after=field==='parts'?c.after.parts:actualParts(c.after);
  return [...new Set([...before,...after].map(p=>p.slot))].map(slot=>{const old=before.find(p=>p.slot===slot)||null,part=after.find(p=>p.slot===slot)||null;return {id:c.id,product:c.product,name:c.name,field,slot,before:old,after:part,changed:JSON.stringify(old)!==JSON.stringify(part)};});
 }));
}

// 变更成功应用后才取快照，保留同链接的完整配置顺序。
/** 从已应用的计划中提取真正有变化的配置，作为图片导出范围。 */
export function linkPartsExportScope(plan,configs){
 const changed=plan.changes.filter(change=>JSON.stringify(change.before)!==JSON.stringify(change.after));
 if(!changed.length)return null;
 const allowed=plan.linkScope?.allowed??replaceable;
 const changedIds=new Set(changed.map(change=>change.id));
 for(const change of changed){const live=configs.find(c=>c.id===change.id&&allowed(c)&&c.shopId===change.after.shopId);if(!live)throw Error('已更换配置不在当前店铺，请重新打开链接后导出');}
 const shops=new Set(changed.map(change=>change.after.shopId));
 const groups=productGroups(configs.filter(c=>allowed(c)&&shops.has(c.shopId))).filter(group=>group.configs.some(c=>changedIds.has(c.id)));
 const snapshots=groups.flatMap(group=>group.configs).map(c=>clone(c));
 return {productIds:groups.map(group=>group.id),changedConfigIds:[...changedIds],exportConfigIds:snapshots.map(c=>c.id),snapshots};
}

// 一个导图会话保留一份应用结果，重试时只重新绘图。
/** 管理批量修改后的导出会话，关联保存结果和需要导出的配置。 */
export function createLinkPartsExportSession(api){
 let closed=false,saving=false,exportController=null,savedScope=null;
 const cancelled=()=>new DOMException('图片导出已取消','AbortError');
 return {
  scope:()=>savedScope,
  async save(plan,options){
   if(closed)throw cancelled();
   if(saving||exportController)throw Error('请等待当前操作完成');
   if(!plan.changes.length)return null;
   saving=true;let saved=false;
   try{
    const result=await (options?api.apply(plan,options):api.apply(plan));saved=true;
    if(closed)return null;
    savedScope=null;
    savedScope=linkPartsExportScope(plan,result?.configs||api.getConfigs());
    return result?.linkedBatch?{...savedScope,linkedBatch:result.linkedBatch}:savedScope;
   }catch(error){if(saved)error.saved=true;throw error;}finally{saving=false;}
  },
  async export(kind,status,range='changed',skuMode='padded',prepareImageTask){
   if(closed)throw cancelled();
   if(saving||exportController)throw Error('请等待当前操作完成');
   if(!savedScope)throw Error(api.draftFirst?'请先应用修改到本机草稿':'请先保存有变动的配置');
   if(!['long','square','both'].includes(kind))throw Error('请选择配置清单图、SKU 图或两者');
   if(typeof api.exportImages!=='function')throw Error('图片导出暂不可用，请重新打开工作台');
   if(!['changed','all'].includes(range))throw Error('请选择有效的导出范围');
   // 保留完整快照以沿用链接内序号，仅通过 ID 限定本次导出的配置。
   const selectedScope=clone(savedScope);
   selectedScope.exportConfigIds=range==='changed'?[...savedScope.changedConfigIds]:[...savedScope.exportConfigIds];
   const controller=new AbortController();exportController=controller;
   try{
    const result=await api.exportImages(selectedScope,kind,message=>{if(!closed&&!controller.signal.aborted)status(message);},{signal:controller.signal,skuMode,...(api.linkScope?{linkScope:api.linkScope}:{}),...(prepareImageTask?{prepareImageTask}:{})});
    // 原生保存完成后迟到的取消不能推翻任务中心的实际交付回执。
    if(controller.signal.aborted&&!['completed','partial'].includes(result?.phase))throw controller.signal.reason||cancelled();
    return result;
   }finally{if(exportController===controller)exportController=null;}
  },
  cancel(){exportController?.abort(cancelled());},
  // 关闭面板仅解除文字订阅；已启动任务由任务中心管理，不能隐式取消。
  close(){closed=true;savedScope=null;}
 };
}

/** 组织任务编辑、预览、保存与配置图/SKU 图导出流程。 */
export function openLinkParts(api){
 const {product,openDialog,esc,getConfigs,getCatalog,getCosts=()=>[],apply,toast}=api;
 const bounds=linkBatchScope(api,product.id,{shopOnly:api.allLinks});
 if(bounds.draft)api={...api,saveBatch:null};
 const price=value=>value===null||value===undefined||String(value).trim()===''||!Number.isFinite(Number(value))?'未知':'¥'+Number(value).toLocaleString('zh-CN',{maximumFractionDigits:2});
 openDialog(api.allLinks?'批量修改配件与导图':'链接内配件批量修改',`<p class="hint">${esc(product.name)} · 可添加多条任务，按列表顺序执行。查找替换时，未选择新配件即删除原配件；统一预览后保存。</p><label class="field">修改范围<select id="link-part-scope"><option value="link">当前链接全部配置</option><option value="selected">按左侧勾选配置修改（本店，可跨链接）</option></select></label><div class="actions" role="group" aria-label="修改内容"><label><input id="link-part-display" type="checkbox" checked> 展示配件</label><label><input id="link-part-actual" type="checkbox" checked> 实际配置</label></div><p id="link-part-scope-summary" class="hint"></p><div id="link-part-rules"></div><div class="actions"><button id="link-part-add-replace">＋ 查找替换</button><button id="link-part-add-new">＋ 新增配件</button></div><div class="link-part-preview-bar actions"><button id="link-part-preview">预览全部修改</button><button id="link-part-apply" class="primary" disabled>应用到本链接</button><label><input id="link-part-show-all" type="checkbox"> 显示全部配件</label></div><p id="link-part-status" role="status" aria-live="polite"></p><div id="link-part-diff"><p class="hint">设置任务后，点击“预览全部修改”查看各配置的修改前后总览。</p></div><section id="link-part-export-panel" class="hidden"><h3>导出本次修改的链接图片</h3><p id="link-part-export-summary" class="hint"></p><div class="actions"><label class="field">导出范围<select id="link-part-export-scope"><option value="changed" selected>仅本次有变动的配置</option><option value="all">有变动链接内全部配置</option></select></label><label class="field">SKU 图样式<select id="link-part-sku-mode"><option value="saved" selected>按配置样式（默认详情图补白）</option><option value="dedicated">缩略图（专用 SKU 排版）</option><option value="padded">详情图补白至 1:1</option></select></label><label class="field">图片类型<select id="link-part-export-kind"><option value="long">配置清单图</option><option value="square">SKU 图</option><option value="both" selected>配置清单图和 SKU 图</option></select></label><button id="link-part-export">导出已保存配置图片</button><button id="link-part-export-cancel" class="hidden">取消导出</button></div><p class="hint">按所选范围导出已保存配置，默认仅导出本次有变动的配置。后续编辑不影响本次导出；图片保留链接内序号。可重新选择范围和类型再次导出。</p></section>`);
 api.render?.({product,draftFirst:api.draftFirst,draftHint:batchDraftHint});
 const root=document.querySelector('#link-part-status'),dialog=root.closest('dialog'),$=s=>dialog.querySelector(s);
 let plan=null,busy=false,phase='',serial=0;const rules=[];
 const records=bounds.draft?null:mountRecords(api,$('.link-part-preview-bar'),row=>replacementDiff({changes:[row]}));
 let record=null;
 const imageOptions=approved=>({imageKind:$('#link-part-export-kind').value,skuMode:$('#link-part-sku-mode').value,
  configIds:$('#link-part-export-scope').value==='changed'?approved.changes.map(c=>c.id):null});
 const controller=new AbortController(),session=createLinkPartsExportSession({...api,linkScope:bounds,apply:async(approved,options)=>{
  const result=await (options?api.saveBatch(approved,options):apply(approved));
  record=options?await records?.save(approved,result.configs,imageOptions(approved)):null;
  if(!active())session.close();return result;
 }});
 const active=()=>dialog.open&&!controller.signal.aborted&&root.isConnected&&$('#link-part-status')===root;
 if(api.saveBatch){
  // 链接内新建时由用户主动选择暂保。全店高级批量修改仍沿用勾选初值。
  const hold=salesHoldControl('link-part-hold',{checked:api.allLinks===true});
  $('#link-part-apply').closest('.link-part-preview-bar').insertAdjacentHTML('beforebegin',hold);
  $('#link-part-apply').insertAdjacentHTML('afterend','<button id="link-part-save" type="button" class="primary" disabled></button>');
  const label=()=>$('#link-part-save').textContent='应用并保存到服务端'+($('#link-part-hold').checked?' → 销售暂保清单':'');
  $('#link-part-hold').onchange=label;label();
 }
 if(api.allLinks||api.saveBatch){
  $('#link-part-export-panel').classList.remove('hidden');
  $('#link-part-export').hidden=true;
  $('#link-part-export-summary').insertAdjacentHTML('beforebegin',imageChoice('link-part-images',{replace:!!api.saveBatch}));
 }
 const enableApply=value=>{
  $('#link-part-apply').disabled=!value;
  if(api.saveBatch)$('#link-part-save').disabled=!value;
 };
 if(api.draftFirst&&!api.render){
  dialog.querySelector('#link-part-scope').closest('label').insertAdjacentHTML('beforebegin',`<p class="hint">${batchDraftHint}</p>`);
  $('#link-part-export').textContent='按当前草稿导出图片';
  $('#link-part-export-panel > p:last-child').textContent='按本次应用后的草稿快照导出，图片保留链接内序号。';
 }
 const status=message=>{if(active())root.textContent=message;else session.close();};
 dialog.classList.add('link-parts-dialog');
 dialog.addEventListener('cancel',e=>{if(phase==='saving')e.preventDefault();},{signal:controller.signal});
 dialog.addEventListener('close',()=>{if($('#link-part-status')===root)dialog.classList.remove('link-parts-dialog');session.close();controller.abort();},{once:true,signal:controller.signal});
 const scope=()=>({parts:$('#link-part-display').checked,actualParts:$('#link-part-actual').checked});
 // 勾选列表只改变计划范围，出图仍使用保存时整链的编号。
 const included=new Set(),range=$('#link-part-scope');
 if(bounds.draft)range.querySelector('[value="selected"]').textContent='按左侧勾选配置修改（仅当前草稿链接）';
 let chooser;
 if(api.allLinks){
  if(![...$('#link-part-sku-mode').options].some(o=>o.value==='saved'))
   $('#link-part-sku-mode').add(new Option('按配置链接样式','saved'));
  range.add(new Option('全店关联链接（按勾选）','shop'),0);range.value='shop';
  chooser=document.createElement('details');chooser.className='batch-scope';
  const groups=productGroups(getConfigs().filter(c=>replaceable(c)));
  chooser.innerHTML='<summary>勾选链接与配置（自动跳过草稿）</summary><select><option value="">全部分区</option><option value="live">仅链接区</option></select><button type="button">全选</button><button type="button">清空</button>'+
   groups.map(g=>`<details data-zone="${g.configs.some(c=>c.productDraft||c.emptyLinkDraft)?'draft':'live'}"><summary><input type="checkbox">${esc(g.name)} · SPU ${esc(g.spu||'—')} · ${g.configs.length} 套</summary>
   ${g.configs.map(c=>`<label><input type="checkbox" value="${esc(c.id)}">${esc(c.name)} · ${esc(c.skuId||'—')}</label>`).join('')}</details>`).join('');
  $('#link-part-scope-summary').after(chooser);
  const sync=(target,all)=>{
   included.clear();
   for(const group of chooser.querySelectorAll('details')){
    const zone=chooser.querySelector('select').value;
    group.hidden=!!zone&&group.dataset.zone!==zone;
    const head=group.querySelector('input'),boxes=[...group.querySelectorAll('label input')];
    for(const box of boxes){
     if(all!==undefined)box.checked=!group.hidden&&all;
     else if(target===head)box.checked=head.checked;
     if(!group.hidden&&box.checked)included.add(box.value);
    }
    head.checked=boxes.every(b=>b.checked);head.indeterminate=!head.checked&&boxes.some(b=>b.checked);
   }
   invalidate();refreshScope();
  };
  chooser.onchange=e=>sync(e.target);
  chooser.querySelectorAll('button').forEach((b,i)=>b.onclick=()=>sync(null,i===0));
  chooser.open=true;
 }
 const selection=()=>bounds.read(range.value,included);
 const configs=()=>selection().rows;
 const scopeSummary=()=>{$('#link-part-scope-summary').textContent=selection().label;$('#link-part-apply').textContent=api.draftFirst?'应用到本机草稿':$('#link-part-scope').value==='selected'?'应用到勾选配置':'应用到本链接';};
 const invalidate=()=>{api.release?.($('#link-part-diff'));plan=null;enableApply(false);$('#link-part-diff').innerHTML='<p class="hint">任务已变化，请重新预览全部修改。</p>';$('#link-part-status').textContent='';};
 const renumber=()=>rules.forEach((rule,i)=>{rule.root.querySelector('[data-rule-title]').textContent=`任务 ${i+1}`;});
 const addRule=(mode='replace')=>{
  invalidate();const n=serial++,suffix=n?`-${n+1}`:'',id=name=>`link-part-${name}${suffix}`;
  const root=document.createElement('section');root.className='link-part-rule';root.dataset.rule=String(n);
  root.innerHTML=`<div class="link-part-rule-heading"><strong data-rule-title></strong><button type="button" data-rule-remove>移除</button></div><div class="link-part-rule-grid"><label class="field">操作<select id="${id('mode')}" data-rule-mode><option value="replace">查找替换配件</option><option value="add">新增配件</option></select></label><div id="${id('old')}" data-rule-old><label class="field">查找原配件<input id="${id('query')}" data-rule-query placeholder="配件名称或 ERP ID"></label><select id="${id('match')}" data-rule-match aria-label="原配件"><option value="">请选择原配件</option></select></div><div id="${id('new')}" data-rule-new></div><label id="${id('slot-field')}" class="field hidden" data-rule-slot-field>添加到槽位<select id="${id('slot')}" data-rule-slot>${slots.map(s=>`<option>${s}</option>`).join('')}</select></label><label class="field">数量<input id="${id('qty')}" data-rule-qty type="number" min="1" step="1" placeholder="留空保留原数量"></label></div>`;
  $('#link-part-rules').append(root);
  api.renderRule?.(root,{suffix,slots});
  const local=selector=>root.querySelector(selector);
  const picker=mountProductSearch(local('[data-rule-new]'),{getRows:getCatalog,getCosts,deferred:true,idKey:'sourceId',label:'选择新配件',emptySelection:'未选择新配件：替换时删除原配件；新增时必须选择',inputId:id('new-query'),describe:r=>`ERP ID ${r.goodsId} · ERP ${price(r.erp)} · 含税 ${price(r.tax)}`,onChange:row=>{local('[data-product-results]').classList.toggle('hidden',!!row);local('[data-product-count]').classList.toggle('hidden',!!row);invalidate();}});
  const refreshMatches=()=>{const value=local('[data-rule-match]').value;local('[data-rule-match]').innerHTML='<option value="">请选择原配件</option>'+(Object.values(scope()).some(Boolean)?scopedPartUsage(configs(),local('[data-rule-query]').value,scope(),bounds):[]).map(r=>`<option value="${esc(r.key)}">${esc(r.name)} · ${r.count} 套配置</option>`).join('');local('[data-rule-match]').value=value;};
  const rule={root,refreshMatches,read:()=>({mode:local('[data-rule-mode]').value,partKey:local('[data-rule-match]').value,row:picker.row(),slot:local('[data-rule-slot]').value,qty:local('[data-rule-qty]').value===''?null:Number(local('[data-rule-qty]').value)})};
  rules.push(rule);renumber();
  local('[data-rule-remove]').onclick=()=>{rules.splice(rules.indexOf(rule),1);api.release?.(root);root.remove();renumber();invalidate();};
  local('[data-rule-query]').oninput=()=>{invalidate();refreshMatches();};
  local('[data-rule-mode]').onchange=()=>{invalidate();const add=local('[data-rule-mode]').value==='add';local('[data-rule-old]').classList.toggle('hidden',add);local('[data-rule-slot-field]').classList.toggle('hidden',!add);local('[data-rule-qty]').value=add?'1':'';local('[data-rule-qty]').placeholder=add?'新增数量':'留空保留原数量';};
  for(const selector of ['[data-rule-match]','[data-rule-slot]','[data-rule-qty]'])local(selector).oninput=invalidate;
  local('[data-rule-mode]').value=mode;local('[data-rule-mode]').onchange();
 };
 const partText=p=>p&&(p.name||p.goodsId)?`${p.displayName||p.name||'未命名'} ×${p.qty??1}`:'空';
 const renderOverview=()=>{
  if(!plan)return;
  const all=linkPartsOverview(plan),rows=$('#link-part-show-all').checked?all:all.filter(r=>r.changed);
  const names=plan.changes.map(row=>({name:row.name,text:shortNameDiff(row)})).filter(row=>row.text);
  const summary=`${plan.scopeIds.length} 套配置中 ${plan.changes.length} 套有变化 · ${plan.rules.length} 条任务 · ${all.filter(r=>r.changed).length} 处配件变化`;
  if(api.renderOverview?.($('#link-part-diff'),{summary,rules:plan.rules,rows,names}))return;
  $('#link-part-diff').innerHTML=`<h3>修改结果总览</h3><p class="hint">${summary}</p><div class="link-part-rule-results">${plan.rules.map((r,i)=>`<span>任务 ${i+1} · ${r.mode==='add'?'新增':r.mode==='delete'?'删除':'替换'} ${esc(r.name)}：${r.count} 套</span>`).join('')}</div>${rows.length?`<div class="link-part-overview-wrap" tabindex="0" aria-label="修改结果总览"><table class="link-part-overview"><thead><tr><th>配置</th><th>修改内容</th><th>槽位</th><th>修改前</th><th>修改后</th></tr></thead><tbody>${rows.map(r=>`<tr class="${r.changed?'is-changed':''}"><th scope="row">${esc(r.name)}<small>${esc(r.product)}</small></th><td>${r.field==='parts'?'展示配件':'实际配置'}</td><td>${esc(r.slot)}</td><td>${esc(partText(r.before))}<small>${esc(r.before?.goodsId?'ERP ID '+r.before.goodsId:'')}</small></td><td>${esc(r.after?partText(r.after):'删除')}<small>${esc(r.after?.goodsId?'ERP ID '+r.after.goodsId:'')}${r.changed?' · 已修改':''}</small></td></tr>`).join('')}</tbody></table></div>`:'<p class="hint">没有需要修改的配件。可勾选“显示全部配件”查看当前配置。</p>'}`;
 };
 const refreshScope=()=>{scopeSummary();rules.forEach(rule=>rule.refreshMatches());};
 for(const id of ['link-part-display','link-part-actual'])$('#'+id).onchange=()=>{invalidate();refreshScope();};
 const loadScope=async()=>{
  if(api.loadScope)await api.loadScope(configs().map(config=>config.id));
 };
 // 跨链接只在选中该范围时补齐详情，切换前不把全店摘要当成实际 BOM。
 $('#link-part-scope').onchange=async()=>{
  invalidate();if(chooser)chooser.hidden=range.value!=='shop';
  if(!api.loadScope){refreshScope();return;}
  lock(true);status('正在载入所选配置详情…');
  try{await loadScope();if(active()){refreshScope();status('');}}
  catch(error){if(active())status(api.errorText?.(error)||error.message);}
  finally{if(active())lock(false);}
 };
 $('#link-part-add-replace').onclick=()=>addRule('replace');$('#link-part-add-new').onclick=()=>addRule('add');
 $('#link-part-show-all').onchange=renderOverview;
 scopeSummary();addRule();
 $('#link-part-preview').onclick=async()=>{if(busy)return;try{
  const checkRange=bounds.capture([range.value],included);
  if(api.loadScope){lock(true);await loadScope();if(!active())return;}
  const targets=configs();plan=linkPartsBatchPlan(targets,{linkScope:bounds,scope:scope(),rules:rules.map(r=>r.read())});
  checkRange(plan.changes);plan.checkRange=checkRange;
  if(api.capturePreview)plan.nasPreview=api.capturePreview(targets);
  if(api.memoryGuard&&!await api.memoryGuard.preview(plan)){invalidate();return;}
  plan.scopeIds=targets.map(c=>c.id).sort();plan.scopeType=$('#link-part-scope').value;
  renderOverview();$('#link-part-status').textContent=`将修改 ${plan.changes.length} 套配置，${plan.scope.parts?'维护表加购描述写入逐项升级说明，人工加购保留。':'仅更新实际配置。'}`;enableApply(plan.changes.length);
  $('#link-part-diff').scrollIntoView({block:'start'});
 }catch(e){if(active()){invalidate();status(api.errorText?.(e)||e.message);}}
 finally{if(active()&&busy){const canApply=!!plan?.changes.length;lock(false);enableApply(canApply);}}};
 let lockedControls=[];
 const lock=value=>{
  busy=value;
  if(value){lockedControls=[...dialog.querySelectorAll('input,select,button')].map(el=>({el,disabled:el.disabled}));lockedControls.forEach(({el})=>el.disabled=true);}
  else{lockedControls.forEach(({el,disabled})=>{if(active()&&el.isConnected)el.disabled=disabled;});lockedControls=[];}
 };
 let appliedLabel=api.draftFirst?'已应用到本机草稿':'已保存';
 const showSavedScope=()=>{
  const saved=session.scope();if(!saved||!active())return;
  $('#link-part-export-panel').classList.remove('hidden');$('#link-part-export').hidden=false;
  const changedOnly=$('#link-part-export-scope').value==='changed',count=changedOnly?saved.changedConfigIds.length:saved.exportConfigIds.length;
  const images=count*($('#link-part-export-kind').value==='both'?2:1);
  $('#link-part-export-summary').textContent=`${appliedLabel} · ${saved.changedConfigIds.length} 套有修改。将导出${changedOnly?'本次有变动的配置':'有变动链接内全部配置'}，共 ${count} 套 ${images} 张图片。`;
  $('#link-part-export-panel').scrollIntoView({block:'nearest'});
 };
 $('#link-part-export-scope').onchange=showSavedScope;
 $('#link-part-export-kind').onchange=showSavedScope;
 async function execute(server){
  if(!plan||busy||!active())return;const approved=plan,imageAction=takeChoice($('#link-part-images'));lock(true);phase='saving';
  try{
   status(`正在${api.draftFirst&&!server?'暂存':'应用并保存'} ${approved.changes.length} 套配置…`);
   await new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
   if(!active())return;
   if(JSON.stringify(configs().map(c=>c.id).sort())!==JSON.stringify(approved.scopeIds))throw Error('勾选范围已变化，请重新预览');
   validateReplacement({...approved,changes:approved.overview},configs());
   for(const replacement of approved.replacements){const row=getCatalog().find(r=>r.sourceId===replacement.sourceId);if(JSON.stringify(row)!==JSON.stringify(replacement))throw Error('配件资料已变化，请重新预览');}
   appliedLabel=server?'已保存到服务端':api.draftFirst?'已应用到本机草稿':'已保存';
   const saved=await session.save(approved,server?{imageAction,holdSales:$('#link-part-hold').checked}:undefined);plan=null;
   if(!active())return;
   if(server&&imageAction==='local'){
    showSavedScope();lock(false);await $('#link-part-export').onclick();return;
   }
   // 直存返回的逐链结果不能被普通成功提示覆盖。
   const report=saved?.linkedBatch?.report?.map(r=>[r.spu,r.pid,r.status,r.reason].filter(Boolean).join(' · ')).join('；');
   if(!report)toast(appliedLabel);
   if(api.exportImages)showSavedScope();
   status(report?appliedLabel+' · '+report:`${appliedLabel} · ${approved.changes.length} 套配置。${api.exportImages?'请选择导出范围和图片类型。也可':''}继续调整任务并重新预览。`);
  }catch(error){if(active()){invalidate();const message=api.errorText?.(error)||error.message;if(error.saved){$('#link-part-export-panel').classList.add('hidden');status(appliedLabel+'，导出范围未准备完成：'+message);}else status(message);}}
  finally{phase='';lock(false);if(active()&&!plan)enableApply(false);}
 }
 $('#link-part-apply').onclick=()=>execute(false);
 $('#link-part-save')?.addEventListener('click',()=>execute(true));
 $('#link-part-export').onclick=async()=>{
  if(busy||!session.scope()||!active())return;
  const kind=$('#link-part-export-kind').value,range=$('#link-part-export-scope').value;lock(true);phase='exporting';
  $('#link-part-export-cancel').classList.remove('hidden');$('#link-part-export-cancel').disabled=false;
  dialog.querySelector('form[method="dialog"] button.close')?.removeAttribute('disabled');
  try{
   const skuMode=$('#link-part-sku-mode').value;
   const options={imageKind:kind,skuMode,configIds:range==='changed'?session.scope().changedConfigIds:null};
   await session.export(kind,status,range,skuMode,records?.images(record,options));
  }
  catch(error){if(active())status(appliedLabel+(error.name==='AbortError'?'，已取消图片导出。可重新导出。':'，导出未完成：'+error.message));}
  finally{phase='';lock(false);if(active()){$('#link-part-export-cancel').classList.add('hidden');if(!plan)$('#link-part-apply').disabled=true;}}
 };
 $('#link-part-export-cancel').onclick=()=>{session.cancel();if(active())$('#link-part-export-cancel').disabled=true;};
}
