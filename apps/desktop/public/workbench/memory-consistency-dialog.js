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

// 同套可同时命中多类，每类只计一次，排序不改变同步参数顺序。
const categories={all:'全部',risk:'多承诺风险',error:'明确差异',warning:'需人工核对'};
const priority=i=>i.overPromise?0:i.severity==='error'?1:2;

// 所有业务字段都用纯文本，只有固定的界面结构和图标使用静态模板。
function add(parent,cls,text='',tag='span'){
 const node=document.createElement(tag);
 node.className='mr-'+cls;
 node.textContent=text;
 parent.append(node);
 return node;
}
function button(parent,cls,text,action){
 const node=add(parent,cls,text,'button');
 node.onclick=action;
 return node;
}
function arrow(btn){
 btn.insertAdjacentHTML('beforeend','<svg width="10" height="10" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 3.5L5 6.5L8 3.5"/></svg>');
}
function identifier(parent,cls,type,value){
 if(!value)return add(parent,cls,type+' 未填写');
 const btn=button(parent,cls,type+' '+value,async()=>{
  const status=btn.closest('dialog').querySelector('.mr-copy-status');
  status.textContent='';
  try{
   await navigator.clipboard.writeText(String(value));
   status.textContent=type+' 已复制';
  }catch{
   const range=document.createRange();
   range.selectNodeContents(btn.lastChild);
   const selection=window.getSelection();
   selection.removeAllRanges();selection.addRange(range);
   status.textContent='请按 Ctrl+C 复制';
  }
 });
 btn.textContent=type+' ';
 add(btn,'code',value);
 btn.title='复制 '+type;
}
function createGroup(list,c,shop,spu,refresh){
 const group=add(list,'group','','section'),head=add(group,'group-head','','div');
 const toggle=button(head,'group-toggle','',()=>{
  const collapsed=group.classList.toggle('is-collapsed');
  toggle.setAttribute('aria-expanded',String(!collapsed));
  refresh();
 });
 arrow(toggle);
 toggle.setAttribute('aria-expanded','true');
 const identity=add(head,'group-identity');
 add(identity,'shop-tag',shop);
 const box=add(identity,'link-title-box');
 // 历史链接名可能拼接了 SPU，分栏展示时只去掉重复的尾号。
 const raw=String(c.product||'').trim();
 const title=add(box,'link-title',(spu&&raw.endsWith(spu)?raw.slice(0,-spu.length).trim():raw)||'未填写链接');
 title.title=title.textContent;
 toggle.setAttribute('aria-label','展开或折叠 '+title.textContent);
 const expand=button(box,'title-expand-btn','完整标题',()=>{
  const full=group.classList.toggle('is-title-expanded');
  expand.setAttribute('aria-expanded',String(full));
  expand.textContent=full?'收起标题':'完整标题';
 });
 expand.setAttribute('aria-expanded','false');
 expand.hidden=true;
 const meta=add(head,'group-meta');
 identifier(meta,'spu-chip','SPU',spu);
 const count=add(meta,'group-count'),pill=add(meta,'group-selected-pill');
 return {group,body:add(group,'group-body','','div'),count,pill,title,expand,entries:[],toggle};
}
function renderIssues(item,issues){
 const lines=add(item,'issues','','div');
 let previous;
 for(const i of issues){
  const level=i.overPromise?'risk':i.severity==='error'?'error':'warning';
  const line=add(lines,'issue-row','','div');
  line.dataset.level=level;
  const claimed=claim(i),actual=formatMemoryGb(i.actualGb),label=i.channel==='displayName'?'该行标配':'标配';
  const spec=JSON.stringify([claimed,label,actual]);
  const repeated=previous===spec;
  if(repeated)add(line,'spec-same','同上规格（'+claimed+' → '+actual+'）');
  else{
   const delta=add(line,'spec-delta');
   add(delta,'spec-label','标称');add(delta,'spec-claimed',claimed);
   add(delta,'spec-arrow','→');add(delta,'spec-label',label);add(delta,'spec-actual',actual);
  }
  previous=spec;
  const desc=add(line,'issue-desc');
  add(desc,'sev-pill',categories[level]).dataset.kind=level;
  add(desc,'channel-name',labels[i.channel]);
  const higher=repeated&&i.channel==='shortName'?'维护表简称高于标配，请一并核对':'文案容量高于标配，存在多承诺风险';
  add(desc,'reason-text',reasons[i.code]||(i.overPromise?higher:'标称偏低，与当前 '+actual+' 标配不一致'));
 }
}
function renderDetails(item,controls,{config:c,actual,display,issues},box,open){
 const panel=add(item,'detail-panel','','div');
 const parts=actual.rows.length?actual.rows:display.rows;
 function field(key,text=''){
  add(panel,'detail-key',key);
  return add(panel,'detail-val',text);
 }
 const names=parts.map(({part})=>part.name+' ×'+(part.qty??1));
 const partsCell=field('标配明细',parts.length?'':'未识别');
 parts.forEach(({part},index)=>{
  add(partsCell,'part',names[index]);
  add(partsCell,'goods-code','货号 '+(part.goodsId||'未填写'));
 });
 const current=field(manualLabel(c),c.shortName||'未填写');
 if(c.shortNameAuto!==true){
  const note=add(current,'mode-badge');
  const update=()=>{
   note.dataset.mode=box?.checked?'auto':'manual';
   note.textContent=box?.checked?'已勾选，同步后转为自动简称':c.shortNameAuto===false?'人工维护，未勾选不覆盖':'历史简称，未勾选不覆盖';
  };
  if(box)box.onchange=update;
  update();
 }
 for(const i of issues){
  const text=i.text||i.raw||i.part?.displayName;
  if(text&&(i.channel!=='shortName'||text!==c.shortName))field(labels[i.channel],text);
 }
 if(display.status==='resolved'){
  const suggestion=suggestedName(c,c.nameFormat||'compact',display);
  const cap=formatMemoryGb(display.totalGb);
  const target=add(field('建议自动简称'),'suggested-text');
  // 只标记独立的容量段，不把显存或型号中的相同数字当成内存。
  const at=suggestion.lastIndexOf('+'+cap)+1;
  if(at&&/^(?:[+丨|\s]|$)/.test(suggestion.slice(at+cap.length))){
   target.append(suggestion.slice(0,at));add(target,'diff-hl',cap);target.append(suggestion.slice(at+cap.length));
  }else target.textContent=suggestion;
 }
 const cluster=add(controls,'detail-cluster');
 controls.prepend(cluster);
 const btn=button(cluster,'detail-btn','',()=>setOpen(panel.hidden));
 const brief=add(cluster,'inline-brief',parts.map(({part},i)=>names[i]+'（货号 '+(part.goodsId||'未填写')+'）').join('、'));
 function setOpen(show){
  panel.hidden=!show;brief.hidden=show;
  btn.textContent=show?'收起明细':'查看明细';
  btn.setAttribute('aria-expanded',String(show));arrow(btn);
 }
 setOpen(open);
}
function syncReason(row,sync){
 if(!sync)return '当前只读，不能同步简称';
 if(row.issues.some(i=>i.channel.startsWith('display')))return '请先定位核对展示与实际配件，不支持直接改简称';
 if(row.display.status!=='resolved'||row.issues.every(i=>i.channel==='parts'))return '请先核对内存规格和数量';
 return '此链接有待处理的图片变更，暂不能同步简称';
}
function renderReviewList(list,rows,{locate,sync,sheet,refresh}){
 const groups=new Map();
 const items=rows.map(row=>{
  const {config:c,issues,canSync}=row;
  const shop=shopById(c.shopId).name,spu=String(c.spu||'').trim();
  const key=JSON.stringify([c.shopId,spu,spu?null:c.productId||c.product||c.id]);
  if(!groups.has(key))groups.set(key,createGroup(list,c,shop,spu,refresh));
  const group=groups.get(key);
  const item=add(group.body,'item','','article');
  const header=add(item,'item-head','','div'),id=add(header,'item-id');
  add(id,'cfg-name',c.name||'未命名');
  if(c.version)add(id,'cfg-version',c.version);
  identifier(id,'cfg-sku','SKU',c.skuId);
  add(id,'mode-badge',manualLabel(c)).dataset.mode=c.shortNameAuto===true?'auto':c.shortNameAuto===false?'manual':'legacy';
  if(locate){
   const btn=button(header,'locate-btn','定位配置',()=>locate(c));
   btn.insertAdjacentHTML('afterbegin','<svg width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="3.5"/><path d="M6 0v2M6 10v2M0 6h2M10 6h2"/></svg>');
  }
  const ordered=[...issues].sort((a,b)=>priority(a)-priority(b));
  const flags={all:true,risk:issues.some(i=>i.overPromise),error:issues.some(i=>i.severity==='error'),warning:issues.some(i=>i.severity!=='error')};
  renderIssues(item,ordered);
  const controls=add(item,'item-actions','','div');
  let box;
  if(canSync&&sync){
   const label=add(controls,'sync-check','','label');
   box=add(label,'choice','','input');box.type='checkbox';
   // 轻量表始终由用户逐套选择，其他入口保留自动简称的原预选行为。
   box.checked=!sheet&&c.shortNameAuto===true;
   label.append(c.shortNameAuto===true?'同步此自动简称':'同步为自动简称');
   if(c.shortNameAuto!==true)add(label,'sync-sub','（后续换件自动跟随）');
  }else add(controls,'nosync-note','ⓘ '+syncReason(row,sync));
  renderDetails(item,controls,row,box,rows.length===1);
  // 容量改成多个标签后，仍支持原先带空格的「标称 64G」「标配 48G」检索。
  const specs=issues.map(i=>'标称 '+claim(i)+' → 标配 '+formatMemoryGb(i.actualGb));
  const search=[shop,c.product,spu,'SPU '+spu,...specs,item.textContent,...Object.keys(flags).filter(k=>flags[k]).map(k=>categories[k])].join(' ').toLowerCase();
  const entry={item,box,c,flags,search,rank:priority(ordered[0]),group};
  group.entries.push(entry);
  return entry;
 });
 // 风险链接在前，同等级沿用快照顺序，原始 items 用于提交。
 const sorted=[...groups.values()];
 for(const {body,entries} of sorted){
  entries.sort((a,b)=>a.rank-b.rank);
  for(const {item} of entries)body.append(item);
 }
 sorted.sort((a,b)=>a.entries[0].rank-b.entries[0].rank);
 for(const {group} of sorted)list.append(group);
 return {items,groups:sorted};
}
export function confirmMemoryConsistency(rows,{title,locate,sync,preview=false,sheet=false}){
 if(!rows.length)return Promise.resolve(true);
 const dialog=document.createElement('dialog');
 dialog.className='memory-review';
 dialog.setAttribute('aria-labelledby','memory-review-title');
 dialog.innerHTML=`
  <header class="mr-header">
   <div class="mr-title-wrap"><h2 class="mr-title" id="memory-review-title"></h2><p class="mr-summary"></p></div>
   <button class="mr-close-btn" aria-label="关闭并返回修改">✕</button>
  </header>
  <div class="mr-toolbar">
   <div class="mr-tabs" role="group" aria-label="异常分类筛选"></div>
   <div class="mr-search-wrap">
    <svg class="mr-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="7" cy="7" r="4.8"/><path d="M10.8 10.8L14 14"/></svg>
    <input type="search" class="mr-search-input" aria-label="筛选异常配置" placeholder="按链接、SPU、SKU、配置名或异常筛选" autocomplete="off">
    <button class="mr-search-clear" hidden aria-label="清空筛选词">✕</button>
   </div>
  </div>
  <section class="mr-list" aria-label="待核对配置列表">
   <div class="mr-empty" hidden>没有匹配的配置<button>清空搜索并查看全部</button></div>
  </section>
  <footer class="mr-footer">
   <div class="mr-meta-strip" role="status">
    <div class="mr-meta-left"><b class="mr-visible-count"></b><span class="mr-overlap-tag">分类可重叠</span><span class="mr-copy-status"></span></div>
    <div class="mr-meta-right">
     <span class="mr-selected-count"></span>
     <button class="mr-hidden-badge" hidden aria-expanded="false" aria-controls="mr-hidden-popover"><span></span></button>
     <div class="mr-hidden-popover" id="mr-hidden-popover" hidden role="region" aria-label="隐藏的已勾选配置">
      <div class="mr-hidden-popover-head">当前隐藏的勾选（一键同步将一并生效）<button aria-label="关闭隐藏清单">×</button></div>
      <ul class="mr-hidden-popover-list"></ul>
      <div class="mr-hidden-popover-act"><button data-uncheck>取消隐藏项勾选</button><button data-all>切回全部查看</button></div>
     </div>
    </div>
   </div>
   <p class="mr-sync-note"></p>
   <label class="mr-ack"><input type="checkbox"><span>我已人工核对上述差异，确认按当前文案继续输出</span><span class="mr-ack-status"></span></label>
   <p class="mr-alert" role="alert"></p>
   <div class="mr-actions"><button class="mr-btn mr-btn-return" autofocus data-return>返回修改</button>
    <button class="mr-btn mr-btn-sync" data-sync></button><button class="mr-btn mr-btn-continue" data-continue></button></div>
  </footer>`;
 const $=selector=>dialog.querySelector(selector);
 $('h2').textContent=title;
 const next=$('[data-continue]'),ack=$('.mr-ack input'),repair=$('[data-sync]');
 const search=$('input[type=search]'),list=$('.mr-list'),summary=$('.mr-summary');
 let locateTarget,active='all';
 const {items,groups}=renderReviewList(list,rows,{sheet,sync,refresh,locate:locate?c=>{locateTarget=c;dialog.close();}:null});
 const selected=()=>items.filter(row=>row.box?.checked).map(row=>row.c);
 // 确认门槛和标题始终看全部快照，不随搜索、折叠或取消勾选变化。
 const errors=items.filter(row=>row.flags.error).length;
 summary.append('共 '+items.length+' 套待核对');
 for(const key of errors?['error','risk']:['warning']){
  const count=items.filter(row=>row.flags[key]).length;
  if(!count)continue;
  add(summary,'dot-sep','/');summary.append(categories[key]);add(summary,key==='warning'?'stat':'stat-risk',count);
 }
 next.textContent=errors?(preview?'仍按当前文案预览':'仍按当前文案继续输出'):'已人工核对，继续';
 $('.mr-ack').hidden=!errors;
 next.classList.add(errors?'is-unlocked-risk':'is-unlocked-normal');
 repair.hidden=$('.mr-sync-note').hidden=!items.some(row=>row.box);
 $('.mr-sync-note').textContent=(preview?'仅修改本次预览，应用后生效。':'同步后本次输出停止，请核对后重新输出。')+'勾选项会清除旧海报副标题覆盖，筛选不改变勾选。';
 const filters=Object.entries(categories).map(([key,label])=>{
  const tab=button($('.mr-tabs'),'tab','',()=>{active=key;refresh(true);});
  tab.dataset.filter=key;
  if(key!=='all')add(tab,'tab-dot');
  tab.append(label);
  return {key,tab,count:add(tab,'tab-count','','b')};
 });
 const badge=$('.mr-hidden-badge'),popover=$('.mr-hidden-popover');
 arrow(badge);
 let hidden=[];
 function showHidden(show){
  popover.hidden=!show;
  badge.setAttribute('aria-expanded',String(show));
  if(!show)return;
  const ul=$('.mr-hidden-popover-list');
  ul.replaceChildren();
  for(const {c,group} of hidden){
   const li=add(ul,'hidden-row','','li');
   add(li,'hidden-name',[c.name,c.version,manualLabel(c),group.title.textContent,c.spu].filter(Boolean).join(' · '));
   add(li,'hidden-id','SKU '+(c.skuId||'未填写'),'small');
  }
 }
 function showAll(){
  active='all';search.value='';refresh(true);search.focus();
 }
 badge.onclick=()=>showHidden(popover.hidden);
 $('.mr-hidden-popover-head button').onclick=()=>{showHidden(false);badge.focus();};
 $('[data-all]').onclick=$('.mr-empty button').onclick=showAll;
 $('[data-uncheck]').onclick=()=>{
  // 只取消浮层所列项目，不动当前可见项，也不直接修改业务数据。
  for(const {box} of hidden){box.checked=false;box.onchange?.();}
  refresh();search.focus();
 };
 dialog.addEventListener('click',event=>{if(!event.target.closest('.mr-meta-right'))showHidden(false);});
 dialog.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!popover.hidden){event.preventDefault();showHidden(false);badge.focus();}
 });
 function refresh(reset=false){
  showHidden(false);
  const query=search.value.trim().toLowerCase();
  $('.mr-search-clear').hidden=!search.value;
  const matches=items.filter(row=>row.search.includes(query));
  for(const {key,tab,count} of filters){
   tab.setAttribute('aria-pressed',String(key===active));
   tab.dataset.count=count.textContent=matches.filter(row=>row.flags[key]).length;
  }
  const shown=new Set(matches.filter(row=>row.flags[active]));
  hidden=[];
  for(const {group,count,pill,entries,toggle} of groups){
   if(reset){group.classList.remove('is-collapsed');toggle.setAttribute('aria-expanded','true');}
   const collapsed=group.classList.contains('is-collapsed');
   let visible=0,checked=0;
   for(const row of entries){
    row.item.hidden=!shown.has(row);
    row.item.classList.toggle('is-selected',!!row.box?.checked);
    if(!row.item.hidden)visible++;
    if(row.box?.checked){
     if(!row.item.hidden)checked++;
     if(row.item.hidden||collapsed)hidden.push(row);
    }
   }
   group.hidden=!visible;
   count.textContent=visible+' 套';
   pill.hidden=!checked;
   pill.textContent='已选 '+checked;
  }
  if(reset)list.scrollTop=0;
  $('.mr-empty').hidden=!!shown.size;
  $('.mr-visible-count').textContent='当前 '+shown.size+' / '+items.length+' 套';
  const total=selected().length;
  $('.mr-selected-count').textContent=repair.hidden?'':'已选 '+total+' 套';
  badge.hidden=!hidden.length;
  badge.firstElementChild.textContent='含隐藏 '+hidden.length+' 套';
  repair.disabled=!total;
  repair.textContent='一键同步自动简称（'+total+' 套）';
  next.disabled=!!errors&&!ack.checked;
  $('.mr-ack').classList.toggle('is-checked',ack.checked);
  $('.mr-ack-status').textContent=ack.checked?'已确认，可继续输出':'勾选后解锁继续输出';
 }
 // 观察容器宽度，避免仅凭字数判断中英文混排标题是否溢出。
 const observer=new ResizeObserver(entries=>{
  for(const {target} of entries){
   const group=target.closest('.mr-group');
   if(group.hidden||group.classList.contains('is-title-expanded'))continue;
   const title=target.querySelector('.mr-link-title');
   target.querySelector('button').hidden=title.scrollWidth<=target.clientWidth;
  }
 });
 for(const {title} of groups)observer.observe(title.parentElement);
 $('.mr-close-btn').onclick=()=>dialog.close();
 $('.mr-search-clear').onclick=()=>{search.value='';refresh(true);search.focus();};
 search.oninput=()=>refresh(true);
 dialog.onchange=()=>refresh();
 refresh();
 return new Promise(resolve=>{
  dialog.onclose=()=>{observer.disconnect();dialog.remove();resolve(dialog.returnValue==='continue');if(locateTarget)locate(locateTarget);};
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
 const review=(rows,title,sync,sheet=false)=>confirmMemoryConsistency(rows.filter(row=>row.issues.length),{title,locate,sheet,sync:editable()?sync:null});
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
   return review(sheetMemoryRows(snapshot),'同步轻量维护表前内存规格核对',configs=>apply(configs,true),true);
  }
 };
}
