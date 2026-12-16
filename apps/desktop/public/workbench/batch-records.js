import {configurationStock} from './inventory-check-data.js';
import {stockTime} from './inventory-check-view.js';
import {actualParts} from './actual-parts.js';
import {isSpecialComponent} from './special-components.js';
import {matchChoice,matchRecord,writable} from './batch-record-erp.js';
import {imageExportTasks} from './image-export-tasks.js';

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
  save:(record,images)=>transaction(true,(r,i)=>{if(images)i.put(images,record.id);return r.put(record,record.id);})};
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
      // 先落盘固定计划，再允许打开保存目录。主动完整重导只能替换用户看到的上一批。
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

const labels={pending:'待匹配',done:'已核验',blocked:'已阻断',retry:'可重试',unknown:'未知待回读',
 create:'新建并绑定',update:'更新原套餐',reuse:'复用并绑定',updateBind:'改料并绑定',already:'已一致',conflict:'异常',
 completed:'已导出',partial:'部分导出',failed:'导出失败',cancelled:'取消导出',idle:'未导出',running:'导出待确认'};
const count=(r,state)=>r.rows.filter(row=>row.state===state).length;
export function mountRecords(api,host,diff){
 if(!api.history)return null;
 const {shopId,esc,history}=api;
 const db=database(shopId);
 const entry=document.createElement('button');
 entry.type='button';entry.textContent='任务记录';host.prepend(entry);
 const save=async(plan,configs,options)=>{
  try{
   const costs=Map.groupBy(api.getCosts?.()||[],row=>row.goodsId);
   const rows=plan.changes.map(change=>{
    const c=change.after;
    return {id:c.id,name:c.name,product:c.product,spu:String(c.spu??''),sku:String(c.skuId??''),state:c.productDraft||c.emptyLinkDraft?'blocked':'pending',reason:c.productDraft||c.emptyLinkDraft?'草稿链接不可匹配':'',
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
  modal.innerHTML=`<header class="stock-header"><strong>任务记录 · ${esc(api.shopName)}</strong><button data-back>返回新建换件 ×</button></header>
  <section><aside><input type="search" placeholder="搜索链接、配置、SKU、配件"><select data-days><option value="0">全部时间</option><option value="1">今天</option><option value="7">近 7 天</option><option value="30">近 30 天</option></select>
  <select data-state><option value="">全部状态</option><option value="open">ERP 待处理</option><option value="blocked">含异常</option><option value="done">全部完成</option></select><nav></nav></aside>
  <main><div data-stage></div><div data-tools><button data-all>全选可处理项</button><button data-clear>清空</button>
  <select data-kind><option value="both">配置图和 SKU 图</option><option value="long">配置图</option><option value="square">SKU 图</option></select>
  <select data-range><option value="changed">仅变动配置</option><option value="all">所选链接全部配置</option></select>
  <select data-style><option value="saved">按链接样式</option><option value="dedicated">专用 SKU 排版</option><option value="padded">详情补白</option></select>
  <button data-export>完整重导</button><button data-fill-images hidden>仅补缺图</button></div><div data-rows></div></main></section>
  <footer><span role="status"></span><button hidden data-stop>停止</button><button class="primary" data-match></button></footer>`;
  document.body.append(modal);modal.showModal();
  const $=s=>modal.querySelector(s),msg=text=>$('[role=status]').textContent=text;
  let records=[],current,picked=new Set(),controller;
  const match=$('[data-match]'),stop=$('[data-stop]');
  modal.oncancel=e=>{if(controller)e.preventDefault();};
  modal.onclose=()=>modal.remove();
  $('[data-back]').onclick=()=>modal.close();
  const description=r=>[r.product,r.name,'SPU '+r.spu,'SKU '+r.sku,'保存时可销 '+(r.stock??'未知'),labels[r.action],r.goodsId&&'#'+r.goodsId,r.reason].filter(Boolean).join(' · ');
  const detail=r=>esc([r.change,r.diffTotal>r.diff?.length?'ERP 差异共 '+r.diffTotal+' 项，仅显示前 '+r.diff.length+' 项':'',...(r.diff||[]).map(d=>'ERP #'+d.goodsId+' ×'+d.before+' → ×'+d.after)].filter(Boolean).join('\n'));
  // 未知回执与普通匹配互斥，清空后任何请求都不能发起。
  const selectable=r=>r?.rows.some(row=>row.state==='unknown')?row=>row.state==='unknown':writable;
  function button(){
   const choice=matchChoice(current?.rows||[],picked);
   match.disabled=!!controller||!choice.rows.length;
   match.textContent=choice.label+'（'+choice.rows.length+'）';
  }
  function draw(){
   const r=current;
   $('main').hidden=!r;button();
   if(!r)return;
   $('[data-fill-images]').hidden=!r.imageBatch?.files.some(file=>!delivered(file));
   $('[data-stage]').innerHTML=`<b>① 已保存 · ${r.links.length} 链 ${r.rows.length} 套</b><b>② ${labels[r.image]} ${esc(r.quantity||'')} ${esc(r.directory||'')}</b><b>③ ERP 已核验 ${count(r,'done')}/${r.rows.length} · 阻断 ${count(r,'blocked')}</b>`;
   const enabled=selectable(r);
   $('[data-rows]').innerHTML=r.rows.map((row,i)=>`<article class="history-item-box"><input aria-label="选择配置" type="checkbox" value="${i}" ${enabled(row)?'':'disabled'} ${picked.has(row.id)&&enabled(row)?'checked':''}>
    <details><summary><b>${labels[row.state]}</b> · ${esc(description(row))}</summary><pre>${detail(row)}</pre></details></article>`).join('');
  }
  function select(r){
   current=r;picked=new Set(r?.rows.filter(selectable(r)).map(row=>row.id));msg('');
   if(r){
    $('[data-style]').value=r.options.skuMode;$('[data-kind]').value=r.options.imageKind;
    $('[data-range]').value=r.options.configIds?'changed':'all';
   }
   draw();
  }
  function list(){
   const days=Number($('[data-days]').value),start=new Date();start.setHours(0,0,0,0);start.setDate(start.getDate()-days+1);
   const q=$('input[type=search]').value.trim().toLowerCase(),state=$('[data-state]').value;
   const visible=records.filter(r=>(!days||r.time>=start)&&(!state||(state==='blocked'?count(r,'blocked'):(count(r,'done')===r.rows.length)===(state==='done')))&&
    (!q||r.rows.some(row=>(description(row)+row.change).toLowerCase().includes(q))));
   if(!visible.includes(current))select(visible[0]);
   $('nav').innerHTML=visible.map(r=>`<button aria-pressed="${current===r}">${stockTime(r.time)} · ${r.rows.length} 套<br>${esc(r.rows[0].product)} · ERP ${count(r,'done')}/${r.rows.length}</button>`).join('')||'暂无记录';
   [...$('nav').children].forEach((b,i)=>b.onclick=()=>{select(visible[i]);list();});
  }
  $('aside').oninput=list;
  $('[data-rows]').onchange=e=>{const row=current.rows[e.target.value];if(e.target.checked)picked.add(row.id);else picked.delete(row.id);button();};
  $('[data-all]').onclick=()=>{picked=new Set(current.rows.filter(selectable(current)).map(r=>r.id));draw();};
  $('[data-clear]').onclick=()=>{picked.clear();draw();};
  stop.onclick=()=>{controller.abort();stop.disabled=true;msg('正在停止，等待当前回执…');};
  function confirm(rows){
   const prompt=document.createElement('dialog');prompt.className='batch-confirm';
   prompt.innerHTML=`<h3>确认匹配 ${rows.filter(writable).length} 套 · 不修复订单</h3><p>跳过已一致和阻断项。本店共用套餐（含下架 SKU）禁止修改。</p>
    <div>${rows.map(r=>`<details><summary>${esc(description(r))}</summary><pre>${detail(r)}</pre></details>`).join('')}</div>
    <form method="dialog"><button autofocus value="cancel">取消</button><button value="ok" class="primary">确认执行</button></form>`;
   document.body.append(prompt);prompt.showModal();
   return new Promise(resolve=>{prompt.onclose=()=>{prompt.remove();resolve(prompt.returnValue==='ok');};});
  }
  const read=async()=>(await db.list()).filter(r=>r.shopId===shopId).sort((a,b)=>b.time-a.time);
  async function run(mode){
   if(controller||!current)return;
   const exporting=mode!=='match';
   controller=new AbortController();const signal=controller.signal;
   $('section').inert=true;$('[data-back]').disabled=true;stop.hidden=false;stop.disabled=false;button();
   try{
    await navigator.locks.request(exporting?'diy-batch-images:'+current.id:'diy-batch-erp',{ifAvailable:true},async lock=>{
     if(!lock)throw Error('已有批量任务正在执行。');
     records=await read();const latest=records.find(r=>r.id===current.id);
     if(JSON.stringify(latest)!==JSON.stringify(current)){select(latest);throw Error('记录已更新，请重新选择。');}
     records[records.indexOf(latest)]=current;
     if(exporting){
      if(mode==='fill'){
       const {record,plan}=await db.imageBatch(current.id);
       if(!plan||record?.shopId!==shopId||record.imageBatch?.id!==current.imageBatch?.id||
        plan.entries.some(entry=>entry.config.shopId!==shopId))throw Error('原导图计划已变化或不完整，请重新打开记录。');
       const missing=new Set(record.imageBatch.files.filter(file=>!delivered(file)).map(file=>file.key));
       if(!missing.size){msg('图片已全部交付。');return;}
       const entries=plan.entries.filter(entry=>missing.has(entry.key));
       if(entries.length!==missing.size)throw Error('原导图计划缺少文件，请核对任务记录。');
       await history.export(current.links,msg,{signal,preparedImages:{...plan,entries},
        prepareImageTask:images(current,current.options,record.imageBatch.id)});
      }else{
       const snapshots=await db.images(current.id);
       if(!snapshots?.length||snapshots.some(c=>c.shopId!==shopId))throw Error('原图配置快照不完整。');
       const options={imageKind:$('[data-kind]').value,skuMode:$('[data-style]').value,configIds:$('[data-range]').value==='changed'?current.rows.map(r=>r.id):null};
       await history.export(current.links,msg,{...options,snapshots,signal,prepareImageTask:images(current,options)});
      }
     }else{
      if(!current.rows.some(r=>r.state==='unknown')&&records.some(r=>r.rows.some(row=>row.state==='unknown')))
       throw Error('本店存在未知回执，请先打开原任务只读回读。');
      msg('正在核对本店已保存配置与 ERP 回执…');
      await matchRecord(current,picked,{...history,signal,confirm,progress:msg,save:async()=>{await db.erp(current);draw();}});
      msg(signal.aborted?'已停止，请核对各配置回执。':'请查看各配置的匹配结果。');
     }
    });
   }catch(e){msg(e.message);}
   finally{controller=null;$('section').inert=false;$('[data-back]').disabled=false;stop.hidden=true;draw();list();}
  }
  match.onclick=()=>run('match');$('[data-export]').onclick=()=>run('full');$('[data-fill-images]').onclick=()=>run('fill');
  select(null);
  try{records=await read();list();}catch(e){msg(e.message);}
 };
 return {save,images};
}
