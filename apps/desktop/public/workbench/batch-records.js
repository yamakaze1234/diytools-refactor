import {stockMoney,configurationStock} from './inventory-check-data.js';
import {stockTime} from './inventory-check-view.js';
import {actualParts} from './actual-parts.js';
import {isSpecialComponent} from './special-components.js';
import {matchChoice,matchRecord,writable} from './batch-record-erp.js';
import {imageExportTasks} from './image-export-tasks.js';

// 批量修改任务记录保留 30 天；存在未知 ERP 回执或待确认 NAS 计划的记录受保护不被自动清理。
export const BATCH_HISTORY_RETENTION_DAYS=30;

// 重导只读当时的整链快照；缺行、摘要或身份冲突不能向当前编辑器补读。
export function historyImageRange(record,snapshots,kind){
 const rows=Array.isArray(snapshots)?snapshots:[],issues=[],configIds=[],index=new Map(),counts=new Map();
 for(const c of rows)if(c?.id)index.set(c.id,index.has(c.id)?null:c);
 for(const row of record.rows)counts.set(row.id,(counts.get(row.id)||0)+1);
 const label=kind==='long'?'配置图':kind==='square'?'SKU 图':'配置图、SKU 图';
 for(const item of record.rows){
  const c=index.get(item.id);
  let reason;
  if(!c||!item.id)reason='缺少原配置快照';
  else if(counts.get(item.id)!==1||c.shopId!==record.shopId||
   !item.productId||c.productId!==item.productId||!record.links?.includes(c.productId)||!/^\d+$/.test(item.spu)||String(c.spu)!==String(item.spu)||
   String(c.skuId??'')!==String(item.sku??''))reason='原店、链接或配置身份不符';
  else if(c.deletedAt||c.productDraft||c.emptyLinkDraft||![c.parts,c.actualParts,c.modules].every(Array.isArray))reason='原配置详情不完整';
  if(reason)issues.push([item.name,item.id,label,reason].join(' · '));
  else configIds.push(item.id);
 }
 return {issues,configIds};
}
export const BATCH_HISTORY_RETENTION_MS=BATCH_HISTORY_RETENTION_DAYS*86400000;
export const isProtectedBatchRecord=record=>Boolean(record?.pendingNasPlanId)||
 (Array.isArray(record?.rows)&&record.rows.some(row=>row?.state==='unknown'));
export const isExpiredBatchRecord=(record,now=Date.now())=>{
 if(!record||isProtectedBatchRecord(record))return false;
 const stamp=typeof record.time==='number'?record.time:Date.parse(record.savedAt??record.time);
 return Number.isFinite(stamp)&&stamp<now-BATCH_HISTORY_RETENTION_MS;
};

// 导图快照独立存放，打开记录列表时不反序列化整店配置。
export function database(shop){
 let opened;
 const open=()=>opened??=new Promise((resolve,reject)=>{
  const req=indexedDB.open('diy-batch-history-v1:'+shop,1);
  req.onupgradeneeded=()=>{for(const name of ['records','images'])req.result.createObjectStore(name);};
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 async function transaction(write,run){
  const db=await open();
  return new Promise((resolve,reject)=>{
   const tx=db.transaction(['records','images'],write?'readwrite':'readonly');
   tx.onabort=()=>reject(tx.error||Error('本机任务写入失败'));
   try{
    const result=run(tx.objectStore('records'),tx.objectStore('images'));
    tx.oncomplete=()=>resolve(result.result);
   }catch(e){tx.abort();reject(e);}
  });
 }
 return {list:()=>transaction(false,r=>r.getAll()),images:id=>transaction(false,(_,i)=>i.get(id)),
  // 图片任务可能晚于 ERP 完成，只合并图片字段，不能覆盖已核验状态。
  erp:({id,rows})=>transaction(true,r=>{
   const get=r.get(id);
   get.onsuccess=()=>r.put({...get.result,rows},id);
   return get;
  }),
  imageBatch:id=>transaction(false,(r,i)=>{
   const result={result:{}},record=r.get(id),plan=i.get(['export',id]);
   record.onsuccess=()=>{result.result.record=record.result;};
   plan.onsuccess=()=>{result.result.plan=plan.result;};
   return result;
  }),
  startImages:(id,shopId,expectedBatchId,batch,plan,options)=>transaction(true,(r,i)=>{
   const get=r.get(id),result={result:null};
   get.onsuccess=()=>{
    const record=get.result;
    // 检查与写入必须同一事务，任何旧快照都不能先覆盖再核对。
    if(shopId!==shop||record?.shopId!==shop||record.id!==id||(record.imageBatch?.id??null)!==expectedBatchId)return;
    const next={...record,options,image:'running',quantity:'0/'+batch.files.length+' 张',directory:'',imageBatch:batch};
    r.put(next,id);i.put(plan,['export',id]);result.result=next;
   };
   return result;
  }),
  imageReceipt:(id,batchId,receipt)=>transaction(true,r=>{
   const get=r.get(id),result={result:null};
   get.onsuccess=()=>{
    const record=get.result;
    if(record?.shopId!==shop||record.imageBatch?.id!==batchId)return;
    const next=mergeImageReceipt(record,receipt);
    r.put(next,id);result.result=next;
   };
   return result;
  }),
  save:(record,images)=>transaction(true,(r,i)=>{if(images)i.put(images,record.id);return r.put(record,record.id);}),
  // 清理超过 30 天且无未结案回执的批量记录及其关联配置快照/导图计划。
  purgeExpired:(now=Date.now())=>transaction(true,(r,i)=>{
   const all=r.getAll(),result={result:{deletedIds:[],protectedIds:[]}};
   all.onsuccess=()=>{
    for(const record of all.result??[]){
     if(!record||record.shopId!==shop)continue;
     if(isProtectedBatchRecord(record)){result.result.protectedIds.push(record.id);continue;}
     if(isExpiredBatchRecord(record,now)){
      r.delete(record.id);i.delete(record.id);i.delete(['export',record.id]);
      result.result.deletedIds.push(record.id);
     }
    }
   };
   return result;
  })};
}
const delivered=file=>['saved','downloaded'].includes(file.state);

function mergeImageReceipt(record,receipt){
 // 原生回执按同批锁串行落库；即便收到重复的进行中回执，也不能倒退终态。
 if(record.image==='completed'&&record.imageBatch.files.every(delivered))return record;
 const incoming=new Map(receipt.items.map(file=>[file.key,file]));
 // 已确认交付的文件只保留第一次回执。补缺任务的回执只包含部分文件。
 const files=record.imageBatch.files.map(file=>delivered(file)?file:incoming.get(file.key)||file);
 const saved=files.filter(delivered),dirs=[...new Set(saved.map(file=>file.directory).filter(Boolean))];
 const image=['queued','rendering','saving'].includes(receipt.phase)?'running':
  saved.length===files.length&&receipt.phase==='completed'?'completed':
  saved.length&&receipt.phase!=='cancelled'?'partial':receipt.phase;
 return {...record,imageBatch:{...record.imageBatch,files},image,
  quantity:`${saved.length}/${files.length} 张`,directory:dirs.join('；')};
}

export function recordImageTask(db,record,options,existingBatchId){
 if(!record)return undefined;
 const {id,shopId}=record,expectedBatchId=record.imageBatch?.id??null;
 const frozenOptions=structuredClone(options);
 return plan=>{
  const batchId=existingBatchId??crypto.randomUUID();
  const taskKey=JSON.stringify([shopId,id,batchId]);
  const keys=new Set(plan.entries.map(entry=>entry.key));
  if(keys.size!==plan.entries.length||keys.has(undefined))throw Error('图片任务文件编号重复或缺失。');
  if(plan.entries.some(entry=>entry.config.shopId!==shopId))throw Error('导图配置与原记录店铺不符。');
  let unsavedPlan=existingBatchId?null:plan;
  function update(saved){
   if(saved)for(const key of ['options','image','imageBatch','quantity','directory'])record[key]=saved[key];
  }
  function sync(task,saved){
   task.syncDelivery(saved.imageBatch.files,saved.image,saved.directory);
  }
  return {
   runAttempt:async(run,task)=>{
    task.recordImageKey=taskKey;
    const execute=async lock=>{
     if(!lock)throw Error('原记录的图片任务正在运行，请等待当前导出结束。');
     if(unsavedPlan){
      // 先落盘固定计划，再允许打开保存目录。主动按原快照重导只能替换用户看到的上一批。
      const files=unsavedPlan.entries.map(({key,name})=>({key,name,state:'pending'}));
      const saved=await db.startImages(id,shopId,expectedBatchId,{id:batchId,files},unsavedPlan,frozenOptions);
      if(!saved)throw Error('该记录已开始新的完整导出或不可用，请重新打开任务记录。');
      unsavedPlan=null;update(saved);
     }
     const {record:latest}=await db.imageBatch(id);
     if(latest?.shopId!==shopId||latest.imageBatch?.id!==batchId)throw Error('该记录已开始新的完整导出，请打开最新记录。');
     sync(task,latest);
     return run();
    };
    try{return await navigator.locks.request(`diy-batch-image-run:${shopId}:${id}`,{ifAvailable:true},execute);}
    catch(error){
     if(unsavedPlan){
      // 未建立批次的拒锁或过期计划只能从记录重新发起，旧回调不能再次初始化。
      unsavedPlan=null;task.abandon();
     }
     throw error;
    }
   },
   onReceipt:async(receipt,source)=>{
    const saved=await db.imageReceipt(id,batchId,receipt);
    if(!saved)return;
    update(saved);
    // 记录窗口补完图片后，同批停止等待的后台任务同步交付状态。
    for(const task of imageExportTasks())if(task!==source&&task.recordImageKey===taskKey)sync(task,saved);
   }
  };
 };
}

const labels={unbound:'未绑定',pending:'待匹配',done:'已核验',blocked:'已阻断',retry:'可重试',unknown:'未知待回读',
 create:'新建并绑定',update:'更新原套餐',reuse:'复用并绑定',updateBind:'改料并绑定',already:'已一致',conflict:'异常',
 completed:'已导出',partial:'部分导出',failed:'导出失败',cancelled:'取消导出',idle:'未导出',running:'导出待确认'};
const count=(r,state)=>r.rows.filter(row=>row.state===state).length;
// 只从保存时的实际配件提取换件摘要，不从当前目录回填历史价格。
function partChanges(change){
 const before=actualParts(change.before),after=actualParts(change.after);
 const part=p=>p&&({name:p.name,goodsId:p.goodsId,qty:p.qty,erp:p.erpMissing||p.erpUnknown?null:p.erp,tax:p.taxOverride?.value??p.tax});
 return [...new Set([...before,...after].map(p=>p.slot))].flatMap(slot=>{
  const from=part(before.find(p=>p.slot===slot)),to=part(after.find(p=>p.slot===slot));
  if(JSON.stringify(from)===JSON.stringify(to))return [];
  const delta=change.comparisons?.find(c=>c.slot===slot);
  return [{slot,from,to,erp:delta?.erp,tax:delta?.tax}];
 });
}

// 沿用库存换件记录的原件、替换箭头、价差标签和逐链接展开顺序。
function historyChanges(record,esc){
 const amount=value=>value==null||value===''?'—':'¥'+stockMoney(Number(value));
 const part=p=>p?`<b>${esc(p.name||'未命名')} ×${esc(p.qty??1)}</b> <small>#${esc(p.goodsId||'未绑定')} · ERP ${amount(p.erp)} · 核算 ${amount(p.tax)}</small>`:'无';
 const delta=value=>Number.isFinite(value)?(value>0?'+':'')+stockMoney(value)+' 元':'待补';
 const adjustments=new Set(record.rows.map(row=>row.adjustment));
 const adjustment=adjustments.size===1?record.rows[0].adjustment:null;
 const changes=[...new Map(record.rows.flatMap(row=>row.parts??[]).map(c=>[JSON.stringify(c),c])).values()];
 const item=c=>`<div class="history-item-box"><div>${part(c.from)}</div>
  <div class="history-arrow">↳ ${c.to?'替换为':'删除'}：${part(c.to)}</div>
  <div class="history-tags"><span class="badge badge-cat">${esc(c.slot)} · ${!c.from?'新增':!c.to?'删除':c.from.qty===c.to.qty?'保持数量':'数量变更'}</span>
   <span class="badge badge-transit">ERP 价差 ${delta(c.erp)}</span><span class="badge badge-transit">核算价差 ${delta(c.tax)}</span>${adjustment&&changes.length===1?`<span class="badge badge-low">到手价 ${delta(adjustment)}</span>`:''}</div></div>`;
 // 旧记录只有文本，保留原始差异，不能把第一套配置的价格当成全批价格。
 const sample=record.rows[0]?.change||'';
 if(!changes.length)return `<div class="history-item-box"><small>首套配置 · 保存时的修改明细</small><pre>${esc(sample)}</pre></div>`;
 return item(changes[0])+(changes.length>1?`<details><summary>其他换件明细（${changes.length-1}）</summary>${changes.slice(1).map(item).join('')}</details>`:'');
}
export function mountRecords(api,host,diff){
 if(!api.history)return null;
 const {shopId,esc,history}=api;
 const db=database(shopId);
 const entry=document.createElement('button');
 entry.type='button';entry.textContent='任务记录';host.prepend(entry);
 if(host.classList.contains('gb-intro')){
  const tabs=document.createElement('div');tabs.className='record-tabs';
  tabs.innerHTML='<button type="button" aria-pressed="true">当前任务</button>';
  tabs.append(entry);
  // 放在同一标题位置来回切换，关闭后不把入口留给复用弹窗的其他页面。
  const dialog=host.closest('dialog'),title=dialog?.querySelector('#dialog-title');
  if(title){
   title.after(tabs);dialog.addEventListener('close',()=>tabs.remove(),{once:true});
  }else host.prepend(tabs);
 }
 const save=async(plan,configs,options)=>{
  try{
   const costs=Map.groupBy(api.getCosts?.()||[],row=>row.goodsId);
   const rows=plan.changes.map(change=>{
    const c=change.after;
    const adjustment=[change.before.price,c.price].every(v=>v!=null&&String(v).trim()&&Number.isFinite(Number(v)))?Number(c.price)-Number(change.before.price):null;
    return {id:c.id,adjustment,productId:c.productId,parts:partChanges(change),name:c.name,product:c.product,spu:String(c.spu??''),sku:String(c.skuId??''),state:c.productDraft||c.emptyLinkDraft?'blocked':'pending',reason:c.productDraft||c.emptyLinkDraft?'草稿链接不可匹配':'',
     stock:configurationStock(c,costs).stockAvailable,
     bom:actualParts(c).filter(p=>isSpecialComponent(p)||String(p.name??'').trim()||String(p.goodsId??'').trim())
      .map(p=>[String(p.goodsId??''),Number(p.qty)]),change:diff(change)};
   });
   const record={shopId,id:crypto.randomUUID(),time:Date.now(),rows,options,image:'idle',
    links:[...new Set(plan.changes.map(c=>c.after.productId))]};
   await db.save(record,configs.filter(c=>c.shopId===shopId&&record.links.includes(c.productId)));
   return record;
  }catch(e){api.toast('配置已保存，任务记录写入失败：'+e.message);return null;}
 };
 const images=(record,options,existingBatchId)=>recordImageTask(db,record,options,existingBatchId);
 entry.onclick=async()=>{
  const modal=document.createElement('dialog');
  modal.className='batch-records';
  modal.setAttribute('aria-label','批量修改配件与导图 · 任务记录');
  modal.innerHTML=`<header><strong>批量修改配件与导图</strong><div class="record-tabs"><button data-back>当前任务</button><button aria-pressed="true">任务记录</button></div></header>
   <div class="record-filter"><input type="search" placeholder="搜索链接、SPU、SKU、配件" aria-label="检索任务记录">
    <select data-days aria-label="记录时间"><option value="0">全部时间</option><option value="1">今天</option><option value="7">近 7 天</option><option value="30">近 30 天</option></select>
    <select data-state aria-label="匹配状态"><option value="">全部状态</option><option value="open">ERP 待处理</option><option value="blocked">含异常</option><option value="done">全部完成</option></select>
    <small data-count></small></div><main><span role="status">正在读取记录…</span></main>`;
  document.body.append(modal);modal.showModal();
  const find=s=>modal.querySelector(s),main=find('main'),back=find('[data-back]');
  let controller=null;
  modal.oncancel=e=>{if(controller)e.preventDefault();};
  modal.onclose=()=>modal.remove();
  back.onclick=()=>modal.close();
  const read=async()=>{
   await db.purgeExpired().catch(()=>{});
   return (await db.list()).filter(r=>r.shopId===shopId).sort((a,b)=>b.time-a.time);
  };
  const description=r=>[r.product,r.name,'SPU '+r.spu,'SKU '+r.sku,'保存时可销 '+(r.stock??'未知'),labels[r.action],r.goodsId&&'#'+r.goodsId,r.reason,r.change,JSON.stringify(r.parts??[])].filter(Boolean).join(' · ');
  const detail=r=>esc([r.change,r.diffTotal>r.diff?.length?'ERP 差异共 '+r.diffTotal+' 项，仅显示前 '+r.diff.length+' 项':'',...(r.diff||[]).map(d=>'ERP #'+d.goodsId+' ×'+d.before+' → ×'+d.after)].filter(Boolean).join('\n'));
  const selectable=r=>r.rows.some(row=>row.state==='unknown')?row=>row.state==='unknown':writable;

  // 筛选只隐藏卡片，不重建其他任务的选项、勾选和展开状态。
  function filter(){
   const days=Number(find('[data-days]').value),start=new Date();start.setHours(0,0,0,0);start.setDate(start.getDate()-days+1);
   const q=find('input[type=search]').value.trim().toLowerCase(),state=find('[data-state]').value;
   let visible=0;
   for(const entry of cards){
    const r=entry.record;
    const matches=!state||(state==='blocked'?count(r,'blocked')+count(r,'unbound'):state==='open'?r.rows.some(row=>writable(row)||row.state==='unknown'):count(r,'done')===r.rows.length);
    entry.card.hidden=!!(days&&r.time<start)||!matches||!!q&&!r.rows.some(row=>description(row).toLowerCase().includes(q));
    if(!entry.card.hidden)visible++;
   }
   find('[data-count]').textContent=visible+' / '+cards.length;
   find('main>[role=status]').hidden=!!visible;
  }
  function mountCard(record){
   const card=document.createElement('article');card.className='history-card';card.dataset.recordId=record.id;
   const entry={card,record},$=s=>card.querySelector(s);
   const picked=new Set(record.rows.filter(selectable(record)).map(row=>row.id));
   card.innerHTML=`<header class="history-card-head"><div><strong>${stockTime(record.time)}</strong><span class="badge badge-cat">${esc(api.shopName)}</span></div>
     <small>${record.links.length} 个链接 · ${record.rows.length} 套</small></header>
    <div class="history-card-body">
     ${historyChanges(record,esc)}
     <div class="history-export-note"><span data-image></span><button class="wb-btn wb-btn-sm" data-options aria-expanded="false">重导设置 ▾</button></div>
     <div data-tools hidden><select data-kind aria-label="导图类型"><option value="both">配置图和 SKU 图</option><option value="long">配置图</option><option value="square">SKU 图</option></select>
      <span>仅原变动配置</span>
      <select data-style aria-label="SKU 图样式"><option value="saved">按链接样式</option><option value="dedicated">专用 SKU 排版</option><option value="padded">详情补白</option></select>
      <button class="wb-btn" data-export>按原快照重导</button><button class="wb-btn" data-fill-images hidden>仅补缺图</button></div>
     <details data-links><summary class="history-links-toggle">涉及链接与配置 <span data-erp></span></summary>
      <div class="record-erp"><button class="wb-btn wb-btn-sm" data-all>全选可处理项</button><button class="wb-btn wb-btn-sm" data-clear>清空</button></div>
      <div data-rows></div></details>
     <div class="record-progress"><span role="status"></span><button class="wb-btn" hidden data-stop>停止</button></div>
     <div class="history-card-actions"><small>仅更新原套餐，不修复订单</small><button class="wb-btn wb-btn-primary wb-btn-sm" data-match></button></div>
    </div>`;
   const match=$('[data-match]'),stop=$('[data-stop]'),msg=text=>$('[role=status]').textContent=text;
   function restoreOptions(){
    $('[data-style]').value=record.options?.skuMode||'saved';$('[data-kind]').value=record.options?.imageKind||'both';

   }
   restoreOptions();
   $('[data-options]').onclick=e=>{
    const tools=$('[data-tools]');tools.hidden=!tools.hidden;
    e.currentTarget.setAttribute('aria-expanded',String(!tools.hidden));
    e.currentTarget.textContent=tools.hidden?'重导设置 ▾':'收起设置 ▴';
   };
   function button(){
    const choice=matchChoice(record.rows,picked);
    let skipped=0;
    if(!choice.read&&history.matchingScope){
     // 失效身份仍由提交入口给出错误，不能在按钮统计时静默忽略。
     try{skipped=history.matchingScope(choice.rows.map(row=>row.id),record.shopId).skipped;}catch{}
    }
    match.disabled=!!controller||choice.rows.length===skipped;
    match.textContent=choice.label+'（'+(choice.rows.length-skipped)+' 套）'+(skipped?' · 跳过草稿 '+skipped+' 套':'');
   }
   function draw(){
    $('[data-fill-images]').hidden=!record.imageBatch?.files.some(file=>!delivered(file));
    $('[data-image]').textContent=record.image==='idle'?'本次未导出图片':[labels[record.image],record.quantity,record.directory].filter(Boolean).join(' · ');
    $('[data-erp]').textContent=[`ERP 已核验 ${count(record,'done')}/${record.rows.length}`,
     ...['blocked','unbound','unknown','retry'].filter(state=>count(record,state)).map(state=>labels[state]+' '+count(record,state))].join(' · ');
    button();
    // 大批记录按需展开，只在当前卡内查找配置，避免不同任务的同名 SKU 互串。
    if(!$('[data-links]').open)return;
    const enabled=selectable(record);
    const groups=Map.groupBy(record.rows.map((row,i)=>({row,i})),({row})=>row.productId||row.spu||row.product);
    const rowHtml=({row,i})=>`<article class="record-sku"><input aria-label="选择配置 ${esc(row.name)}" type="checkbox" value="${i}" ${enabled(row)?'':'disabled'} ${picked.has(row.id)&&enabled(row)?'checked':''}>
     <details><summary><span class="badge ${row.state==='done'?'badge-ok':row.state==='pending'?'badge-transit':'badge-low'}">${labels[row.state]}</span>
      <b>${esc(row.name)}</b><span>SKU ${esc(row.sku||'未填写')}</span><span>保存时可销 ${esc(row.stock??'未知')}</span>
      <span>${esc([labels[row.action],row.goodsId&&'#'+row.goodsId,row.reason].filter(Boolean).join(' · '))}</span></summary>
      <pre>${detail(row)}</pre></details></article>`;
    $('[data-rows]').innerHTML=[...groups.values()].map(group=>{
     const first=group[0].row;
     return `<strong>${esc(first.product)} · SPU ${esc(first.spu||'未填写')} · ${group.length} 套</strong>${group.map(rowHtml).join('')}`;
    }).join('');
   }
   $('[data-links]').ontoggle=()=>{if(!controller)draw();};
   $('[data-rows]').onchange=e=>{const row=record.rows[e.target.value];if(e.target.checked)picked.add(row.id);else picked.delete(row.id);button();};
   $('[data-all]').onclick=()=>{for(const row of record.rows.filter(selectable(record)))picked.add(row.id);draw();};
   $('[data-clear]').onclick=()=>{picked.clear();draw();};
   stop.onclick=()=>{controller.abort();stop.disabled=true;msg('正在停止，等待当前回执…');};
   async function run(mode){
    if(controller||card.hidden)return;
    // 锁定本次操作引用，回执只写回发起操作的卡片。
    const current=record;
    const exporting=mode!=='match';
    controller=new AbortController();const signal=controller.signal;
    back.disabled=true;find('.record-filter').inert=true;
    for(const other of cards)other.card.inert=other.card!==card;
    stop.hidden=false;stop.disabled=false;button();
    $('[data-links]').inert=true;$('[data-tools]').inert=true;$('[data-options]').disabled=true;
    try{
     await navigator.locks.request(exporting?'diy-batch-images:'+current.id:'diy-batch-erp',{ifAvailable:true},async lock=>{
      if(!lock)throw Error('已有批量任务正在执行。');
      const records=await read();const latest=records.find(r=>r.id===current.id);
      if(JSON.stringify(latest)!==JSON.stringify(current)){
       if(latest){
        record=entry.record=latest;picked.clear();
        restoreOptions();
       }
       else{cards.splice(cards.indexOf(entry),1);card.remove();}
       throw Error('记录已更新，请重新选择。');
      }
      if(exporting){
       if(mode==='fill'){
        const {record,plan}=await db.imageBatch(current.id);
        if(!plan||record?.shopId!==shopId||record.imageBatch?.id!==current.imageBatch?.id||
         plan.entries.some(entry=>entry.config.shopId!==shopId))throw Error('原导图计划已变化或不完整，请重新打开记录。');
        const missing=new Set(record.imageBatch.files.filter(file=>!delivered(file)).map(file=>file.key));
        if(!missing.size){msg('图片已全部交付。');return;}
        const entries=plan.entries.filter(entry=>missing.has(entry.key));
        if(entries.length!==missing.size)throw Error('原导图计划缺少文件，请核对任务记录。');
        await history.export(current.links,msg,{signal,preparedImages:{...plan,entries}});
       }else{
        const snapshots=await db.images(current.id);
        const imageKind=$('[data-kind]').value,{configIds,issues}=historyImageRange(current,snapshots,imageKind);
        if(!configIds.length)throw Error(issues.join('；')||'没有可证明的原变动配置。');
        const result=await history.export(current.links,msg,{imageKind,skuMode:$('[data-style]').value,configIds,signal,
         snapshots:snapshots.filter(c=>c?.shopId===shopId&&current.links.includes(c.productId))});
        for(const item of result?.items??[])if(item.error)issues.push(item.name+' · '+item.error);
        if(issues.length)msg([result?.message,...issues].filter(Boolean).join('；'));
       }
      }else{
       if(!current.rows.some(r=>r.state==='unknown')&&records.some(r=>r.rows.some(row=>row.state==='unknown')))
        throw Error('本店存在未知回执，请先打开原任务只读回读。');
       msg('正在核对本店已保存配置与 ERP 回执…');
       await matchRecord(current,picked,{...history,signal,progress:msg,save:()=>db.erp(current)});
       msg(signal.aborted?'已停止，请核对各配置回执。':'请查看各配置的匹配结果。');
      }
     });
    }catch(e){msg(e.message);}
    finally{
     controller=null;back.disabled=false;find('.record-filter').inert=false;
     for(const other of cards)other.card.inert=false;
     stop.hidden=true;
     $('[data-links]').inert=false;$('[data-tools]').inert=false;$('[data-options]').disabled=false;
     draw();filter();
    }
   }
   match.onclick=()=>run('match');$('[data-export]').onclick=()=>run('full');$('[data-fill-images]').onclick=()=>run('fill');
   draw();return entry;
  }
  const cards=[];
  try{
   for(const record of await read())cards.push(mountCard(record));
   main.firstElementChild.textContent='暂无记录';
   main.append(...cards.map(entry=>entry.card));
   find('.record-filter').oninput=filter;filter();
  }catch(e){main.firstElementChild.textContent=e.message;}
 };
 return {save,images};
}
