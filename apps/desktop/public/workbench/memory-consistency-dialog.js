/** 复用同一组判断结果展示编辑提示、批量预览和输出确认。 */
import {checkConfigMemoryConsistency,formatMemoryGb} from './memory-consistency.js';
import {suggestedName} from './legacy-names.js';
import {syncPosterShortName} from './short-name-poster.js';
import {skuImageMode} from './sku-image-mode.js';
import {shopById} from './shops.js';

const labels={shortName:'维护表简称',poster:'配置图副标题',sku:'SKU 图副标题（专用）',padded:'SKU 图副标题（补白）',
 display:'展示配件与实际配置',displayName:'内存展示别名与真实配件',parts:'内存配件'};
const reasons={
 MEMORY_CAPACITY_AMBIGUOUS:'配件容量不明确或套条数量大于 1，请核对规格和数量',
 TEXT_MEMORY_AMBIGUOUS:'文案包含多种容量，请核对标配',
 MULTI_TIER_INCLUDE_ACTUAL:'多档位包含标配，请核对本 SKU',
 MULTI_TIER_EXCLUDE_ACTUAL:'多档位不含标配',
 DISPLAY_ACTUAL_MEMORY_MISMATCH:'展示与实际内存不一致，请先核对配件',
 DISPLAY_NAME_MEMORY_MISMATCH:'展示别名与配件名不一致，请先核对展示名称'
};
const manualLabel=c=>c.shortNameAuto===true?'自动简称':c.shortNameAuto===false?'手动简称':'历史简称';
const claim=i=>i.tiersGb?.map(formatMemoryGb).join('/')||i.candidates?.map(formatMemoryGb).join('、')||formatMemoryGb(i.claimedGb);
const hint=i=>labels[i.channel]+' '+claim(i)+' · 标配 '+formatMemoryGb(i.actualGb);
export function memoryConsistencyHint(config){
 if(!config)return '';
 const {issues}=checkConfigMemoryConsistency(config,{skuMode:skuImageMode(config)});
 const issue=issues.find(i=>i.severity==='error')||issues[0];
 return !issue?'':issue.channel==='parts'?reasons[issue.code]:hint(issue);
}

export function renderMemoryConsistencyHint(config,summary=document.querySelector('.identity-extra > summary')){
 if(!summary)return;
 let badge=summary.querySelector('.memory-hint');
 const text=memoryConsistencyHint(config);
 if(!text){badge?.remove();return;}
 if(!badge){badge=document.createElement('strong');badge.className='memory-hint';summary.append(badge);}
 badge.textContent='⚠ '+text;
 badge.title=text;
}

function describe(i){
 const reason=reasons[i.code]||(!i.overPromise?'标称偏低':'');
 const detail=i.text||i.raw||i.part?.displayName;
 return labels[i.channel]+' · 标称 '+claim(i)+' · '+(i.channel==='displayName'?'该行标配 ':'标配 ')+formatMemoryGb(i.actualGb)
  +(i.overPromise?' · 多承诺风险':'')+(reason?' · '+reason:'')+(detail?' ｜ '+detail:'');
}

// 配置名、SKU 和用户文案全部用 textContent，避免将业务内容解释为 HTML。
function append(parent,tag,text){
 const node=document.createElement(tag);
 node.textContent=text;
 parent.append(node);
 return node;
}

export function confirmMemoryConsistency(rows,{title,locate,sync,preview=false}){
 if(!rows.length)return Promise.resolve(true);
 const errors=rows.filter(row=>row.issues.some(i=>i.severity==='error')).length;
 const risks=rows.filter(row=>row.issues.some(i=>i.overPromise)).length;
 const dialog=document.createElement('dialog');
 dialog.className='memory-review';
 dialog.setAttribute('aria-labelledby','memory-review-title');
 dialog.innerHTML=`<h2 id="memory-review-title"></h2><p role="status"></p>
  <input type="search" aria-label="筛选异常配置" placeholder="按链接、SPU、SKU、配置名或异常筛选">
  <section class="memory-list"></section><p class="memory-sync-note"></p>
  <label class="memory-ack"><input type="checkbox">我已人工核对上述差异，确认按当前文案继续输出</label>
  <p role="alert"></p><footer><button class="primary" autofocus data-return>返回修改</button>
  <button data-sync>一键同步自动简称</button><button data-continue></button></footer>`;
 const $=selector=>dialog.querySelector(selector);
 $('h2').textContent=title;
 $('[role=status]').textContent='发现 '+rows.length+' 套配置需要核对，其中 '+errors+' 套存在明确差异，'+risks+' 套有多承诺风险。';
 const next=$('[data-continue]'),ack=$('.memory-ack input'),repair=$('[data-sync]');
 next.textContent=errors?(preview?'仍按当前文案预览':'仍按当前文案继续输出'):'已人工核对，继续';
 $('.memory-ack').hidden=!errors;
 next.disabled=!!errors;
 ack.onchange=()=>{next.disabled=!ack.checked;};
 let locateTarget;
 const items=rows.map(({config:c,issues,actual,display,canSync})=>{
  const item=append($('.memory-list'),'article','');
  const header=append(item,'header','');
  append(header,'strong',[shopById(c.shopId).name,c.product||'未填写链接','SPU '+(c.spu||'未填写'),'SKU '+(c.skuId||'未填写'),c.name||'未命名',c.version].filter(Boolean).join(' · '));
  if(locate)append(header,'button','定位配置').onclick=()=>{locateTarget=c;dialog.close();};
  for(const issue of issues)append(item,'p',describe(issue)).className='memory-'+issue.severity;
  const parts=actual.rows.length?actual.rows:display.rows;
  append(item,'small','标配明细　'+parts.map(({part})=>part.name+' ×'+(part.qty??1)+'（货号 '+(part.goodsId||'未填写')+'）').join('、'));
  append(item,'small',manualLabel(c)+'　'+(c.shortName||'未填写'));
  if(display.status==='resolved')append(item,'small','建议自动简称　'+suggestedName(c,c.nameFormat||'compact',display));
  let box;
  if(canSync&&sync){
   const label=append(item,'label','');
   box=append(label,'input','');box.type='checkbox';box.checked=c.shortNameAuto===true;
   label.append(box.checked?'同步此自动简称':'同步为自动简称（后续换件自动跟随）');
  }
  return {item,box,c};
 });
 const selected=()=>items.filter(row=>row.box?.checked).map(row=>row.c);
 function refresh(){
  repair.disabled=!selected().length;
  repair.textContent='一键同步自动简称（'+selected().length+' 套）';
 }
 repair.hidden=$('.memory-sync-note').hidden=!items.some(row=>row.box);
 $('.memory-sync-note').textContent=(preview?'仅修改本次预览，应用后生效。':'同步后本次输出停止，请核对后重新输出。')+'勾选项会清除旧海报副标题覆盖，筛选不改变勾选。';
 $('input[type=search]').oninput=e=>{
  const query=e.target.value.trim().toLowerCase();
  for(const {item} of items)item.hidden=!item.textContent.toLowerCase().includes(query);
 };
 dialog.onchange=refresh;
 refresh();
 return new Promise(resolve=>{
  dialog.onclose=()=>{dialog.remove();resolve(dialog.returnValue==='continue');if(locateTarget)locate(locateTarget);};
  $('[data-return]').onclick=()=>dialog.close();
  next.onclick=()=>{if(!errors||ack.checked)dialog.close('continue');};
  repair.onclick=async()=>{
   const chosen=selected();
   if(!chosen.length)return;
   // 异步加载详情期间不能提前确认旧文案。
   dialog.inert=true;
   dialog.oncancel=e=>e.preventDefault();
   try{await sync(chosen);dialog.close();}
   catch(error){$('[role=alert]').textContent=error.message;}
   finally{dialog.inert=false;dialog.oncancel=null;}
  };
  document.body.append(dialog);dialog.showModal();$('[data-return]').focus();
 });
}

/** 仅在显式勾选修复时恢复自动模式，即使简称相同也清除残留的海报文字。 */
export function adoptAutomaticName(config){
 config.shortName=suggestedName(config,config.nameFormat||'compact');
 config.shortNameAuto=true;
 syncPosterShortName(config);
}

/** 输出快照和编辑器可能来自不同版本。写草稿前只比较影响该修复的字段。 */
export function memoryReviewKey(c){
 return JSON.stringify([c.shopId,c.productId,c.name,c.version,c.spu,c.skuId,c.shortName,c.shortNameAuto,c.nameFormat,
  c.posterSubtitle,c.textStyles?.['header.subtitle']?.text,c.skuTextStyles?.['header.subtitle']?.text,
  ...[c.parts,c.actualParts??c.parts].map(parts=>parts.map(p=>[p.slot,p.goodsId,p.qty,p.name,p.displayName,p.capacityOverrides?.memoryGb,p.erpCategory]))]);
}

/** 空简称只在读取轻量表显示文字时回退配置名，交给定位、快照键和同步的仍是原配置。 */
export function sheetMemoryRows(snapshot){
 const frozen=new Set(snapshot.pendingImageFreezes?.map(row=>row.productId));
 return snapshot.configs.filter(c=>(c.shopId||'intel')===snapshot.shopId&&!c.archived&&!c.deletedAt).map(c=>{
  const row=checkConfigMemoryConsistency(c,{channels:['shortName'],shortNameText:c.shortName||c.name});
  if(frozen.has(c.productId))row.canSync=false;
  return row;
 });
}

export function createMemoryGuard({locate,apply,editable}){
 const review=(rows,title,sync)=>confirmMemoryConsistency(rows.filter(row=>row.issues.length),{title,locate,sync:editable()?sync:null});
 return {
  async preview(plan){
   // 批量换件尚未应用，明确选择的修复只落入计划，绝不把新配件简称提前写入当前配置。
   let repaired;
   do{
    repaired=false;
    const rows=plan.changes.map(({after})=>checkConfigMemoryConsistency(after,{skuMode:skuImageMode(after)})).filter(row=>row.issues.length);
    const ok=await confirmMemoryConsistency(rows,{title:'批量换件预览前内存规格核对',preview:true,locate,
     sync:editable()?configs=>{configs.forEach(adoptAutomaticName);repaired=true;}:null});
    if(ok)return true;
   }while(repaired);
   return false;
  },
  images(entries){
   // 按最终导出条目取实际版式，同一配置的长图、方图一次确认。
   const targets=new Map();
   for(const {config:c} of entries){
    if(!targets.has(c.id))targets.set(c.id,{config:c,channels:['shortName']});
    const target=targets.get(c.id);
    if(c.layout==='square'){target.channels.push('sku');target.skuMode=skuImageMode(c);}
    else target.channels.push('poster');
   }
   return review([...targets.values()].map(target=>checkConfigMemoryConsistency(target.config,target)),'导出前内存规格一致性核对',apply);
  },
  copy(configs){
   const rows=configs.map(c=>checkConfigMemoryConsistency(c,{channels:['shortName'],useMaintenanceShortName:true}));
   return review(rows,'复制简称前内存规格核对',apply);
  },
  sheet(snapshot){
   // 轻量表读取已发布的快照和保存简称，不能把建议简称或挂起的新配置当作实际输出。
   return review(sheetMemoryRows(snapshot),'同步轻量维护表前内存规格核对',configs=>apply(configs,true));
  }
 };
}
