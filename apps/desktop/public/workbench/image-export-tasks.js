import {createTaskCard} from './task-card.js';
/** 图片任务独立于业务弹窗：固定输入快照，记录实际交付，失败重试不重复成功文件。 */
import {renderPoster} from './poster.js';
import {saveImageFolder,openImageFolderSession} from './folder-export.js';
import {buildExportManifest,buildExportManifestMeta,sha256HexBytes} from './image-export-manifest.js';
import {makeZip} from './zip.js';

const tasks=new Map(),listeners=new Set();let serial=0;
const copy=value=>JSON.parse(JSON.stringify(value));
const cancelled=()=>new DOMException('图片导出已取消','AbortError');
const delivered=item=>['saved','downloaded'].includes(item.state);
const emit=()=>{for(const listener of listeners)listener();};
export const imageExportTasks=()=>[...tasks.values()];

/** 任务只在当前工作台会话保留，不把业务快照或图片写入浏览器存储。 */
export function startImageExportTask({entries,name,title='批量图片导出',width=1400,renderImage=renderPoster,saveFolder=saveImageFolder,openFolder=saveFolder===saveImageFolder?openImageFolderSession:null,download,status=()=>{},signal,report={},runAttempt,onReceipt}){
 if(!entries.length)throw Error('本次没有可导出的链接配置');
 const task={id:++serial,title,name,phase:'queued',message:'等待生成',items:entries.map(entry=>({...copy(entry),state:'pending',error:'',bytes:null})),busy:false,attempt:0,controller:null};
 // 后续执行只持有任务自己的副本，不额外延长调用方整批配置的生命周期。
 entries=null;
 const notify=message=>{task.message=message;try{status(message);}catch{/* 旧弹窗已卸载时仍继续任务。 */}emit();};
 const active=()=>{if(task.controller.signal.aborted)throw cancelled();};
 // 只把交付状态和路径交给记录库，配置和 PNG 不进入回执。
 const checkpoint=()=>onReceipt?.({phase:task.phase,directory:task.directory,items:task.items.map(
  ({key,name,state,error,directory})=>({key,name,state,error,directory}))},task);
 task.abandon=()=>{
  task.abandoned=true;
  for(const item of task.items){item.config=null;item.bytes=null;}
 };
 task.syncDelivery=(files,phase,directory)=>{
  if(task.busy)return;
  const confirmed=new Map(files.filter(delivered).map(file=>[file.key,file]));
  let changed=false;
  for(const item of task.items){
   if(delivered(item)||!confirmed.has(item.key))continue;
   Object.assign(item,confirmed.get(item.key),{config:null,bytes:null,error:''});
   changed=true;
  }
  const count=task.items.filter(delivered).length;
  if(phase==='completed'&&count===task.items.length){
   if(task.phase==='completed'&&!changed)return;
   task.phase='completed';task.directory=directory;
   task.message='已交付 '+count+'/'+task.items.length+' 张图片。';
  }else if(changed){
   task.message='已交付 '+count+'/'+task.items.length+' 张图片。';
  }else return;
  emit();
 };
 // 原生会话逐张写盘，任务中心只保留失败项的配置快照，不保留 PNG。
 async function stream(selected,session){
  let receipt,failure;
  const manifestName=task.attempt===1?'导出清单.json':`导出清单_重试${task.attempt-1}.json`;
  let manifestSaved=false;
  const reconcile=result=>{
   if(!Array.isArray(result?.files))return;
   const written=new Set(result.files);
   if(written.has(manifestName))manifestSaved=true;
   for(const item of selected)if(written.has(item.name)&&!delivered(item)){
    item.state='saved';item.bytes=null;item.config=null;item.error='';
    item.directory=result.directory||session.directory;
   }
  };
  try{
   for(const [index,item] of selected.entries()){
    active();task.phase='rendering';item.state='rendering';item.error='';notify(`正在生成并保存 ${index+1}/${selected.length}：${item.name}`);
    let result;
    try{
     result=await renderImage(copy(item.config),width);active();
     if(result.overflow)throw Error('图片内容超出，请调整模块或字号');
     const blob=await new Promise(resolve=>result.canvas.toBlob(resolve,'image/png'));active();if(!blob)throw Error('图片生成失败');
     item.bytes=new Uint8Array(await blob.arrayBuffer());active();
     const pngSha=await sha256HexBytes(item.bytes);active();
     // 历史任务在落盘前核验实际 PNG，不把新版本文件当作旧图交付。
     if(item.expectedSha256&&item.expectedSha256!==pngSha){item.bytes=null;throw Error('与原任务图片摘要不符');}
     item.manifestMeta=buildExportManifestMeta(item,{report,sha256:pngSha,width:result.canvas?.width||0,height:result.canvas?.height||0,bytes:item.bytes.byteLength});
    }catch(error){active();item.state='failed';item.error=error.message;continue;}
    finally{
     // renderPoster 每次返回独立画布；PNG 编码结束即释放位图，不触碰预览或素材缓存。
     if(result?.canvas){result.canvas.width=0;result.canvas.height=0;}
     result=null;
    }
    task.phase='saving';item.state='generated';
    try{
     receipt=await session.append({name:item.name,bytes:item.bytes});reconcile(receipt);
     if(delivered(item)&&onReceipt)await checkpoint();
     if(!receipt?.ok||!delivered(item))throw Error(receipt?.error||'未收到图片保存确认');
    }finally{item.bytes=null;}
    emit();
   }
   active();task.phase='saving';
   const manifest=buildExportManifest({report,deliveredItems:selected.filter(delivered),failedItems:task.items.filter(item=>item.state==='failed')});
   receipt=await session.append({name:manifestName,bytes:new TextEncoder().encode(JSON.stringify(manifest,null,2))});reconcile(receipt);
   if(!receipt?.ok)throw Error(receipt?.error||'导出清单未保存');
  }catch(error){failure=error;}
  finally{
   try{receipt=await session.finish();reconcile(receipt);if(!receipt?.ok)failure??=Error(receipt?.error||'图片未完整保存');}catch(error){failure??=error;}
   for(const item of selected){item.bytes=null;if(!delivered(item)&&item.state!=='failed'){item.state=task.controller.signal.aborted?'pending':'failed';item.error=task.controller.signal.aborted?'':('保存未确认：'+(failure?.message||'图片未写出'));}}
  }
  const succeeded=selected.filter(delivered).length,failed=task.items.filter(item=>item.state==='failed').length;
  task.manifestSaved=manifestSaved;
  task.directory=receipt?.directory||session.directory;
  if(task.controller.signal.aborted&&selected.some(item=>!delivered(item))){task.phase='cancelled';notify(`已取消图片导出，已保存 ${succeeded} 张，可继续未完成项。`);return task;}
  task.phase=failed||failure||!manifestSaved?'partial':'completed';
  notify(`已导出 ${succeeded} 张图片，失败 ${failed} 张。文件夹：${task.directory}${failure?'；'+failure.message:''}${!manifestSaved?'；导出清单未确认保存，本次导出未完整完成（已保存图片有效）。':''}`);
  return task;
 }
 async function run(mode){
  if(task.busy)return task.done;
  const selected=task.items.filter(item=>mode==='failed'?item.state==='failed':!delivered(item));
  if(!selected.length)return task;
  task.busy=true;task.controller=new AbortController();task.attempt++;task.phase='rendering';
  // 外部取消只约束首次运行；重试由任务中心创建新的取消控制器。
  const abort=()=>task.controller.abort();if(task.attempt===1){if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});}
  try{
   if(openFolder){
    active();task.phase='saving';notify('正在选择图片导出位置…');
    const session=await openFolder(name);
    if(session?.cancelled){task.phase='cancelled';notify('已取消图片导出，可在任务中心重新选择位置。');return task;}
    if(session)return await stream(selected,session);
    task.phase='rendering';
   }
   for(const [index,item] of selected.entries()){
    active();if(item.bytes){item.state='generated';continue;}
    item.state='rendering';item.error='';notify(`正在生成 ${index+1}/${selected.length}：${item.name}`);
    try{
     // 渲染器获得副本，避免第三方绘图修改任务保存的起始快照。
     const result=await renderImage(copy(item.config),width);active();
     if(result.overflow)throw Error('图片内容超出，请调整模块或字号');
     const blob=await new Promise(resolve=>result.canvas.toBlob(resolve,'image/png'));active();if(!blob)throw Error('图片生成失败');
     item.bytes=new Uint8Array(await blob.arrayBuffer());active();
     const pngSha=await sha256HexBytes(item.bytes);active();
     // 历史任务在落盘前核验实际 PNG，不把新版本文件当作旧图交付。
     if(item.expectedSha256&&item.expectedSha256!==pngSha){item.bytes=null;throw Error('与原任务图片摘要不符');}
     item.manifestMeta=buildExportManifestMeta(item,{report,sha256:pngSha,width:result.canvas?.width||0,height:result.canvas?.height||0,bytes:item.bytes.byteLength});
     item.state='generated';
    }catch(error){active();item.state='failed';item.error=error.message;}
    emit();
   }
   const ready=selected.filter(item=>item.state==='generated');
   if(!ready.length)throw Error('全部图片生成失败：'+selected.map(item=>[item.name,item.error].join(' · ')).join('；'));
   const failures=task.items.filter(item=>item.state==='failed').map(item=>({name:item.name,error:item.error}));
   const files=ready.map(item=>({name:item.name,bytes:item.bytes}));
   // 重试清单使用独立名称；仅收录本次实际生成并交付的文件，已交付或失败项不混入。
   const manifest=buildExportManifest({report,deliveredItems:ready,failedItems:failures});
   files.push({name:task.attempt===1?'导出清单.json':`导出清单_重试${task.attempt-1}.json`,bytes:new TextEncoder().encode(JSON.stringify(manifest,null,2))});
   active();task.phase='saving';notify('正在选择图片导出位置…');
   let folder;
   try{folder=await saveFolder(files,name,{signal:task.controller.signal});}
   catch(error){for(const item of ready){item.state='failed';item.error='保存未确认：'+error.message;}throw error;}
   // 原生写入一旦返回成功即如实记账，不能因迟到取消而把已交付文件列入重试。
   if(folder?.cancelled){task.phase='cancelled';notify('已取消图片导出，未保存的图片已保留，可在任务中心重新导出。');return task;}
   if(!folder){active();try{if(!download)throw Error('当前环境不支持下载');await download(makeZip(files),name.replace(/\.zip$/i,'')+'.zip');}catch(error){for(const item of ready){item.state='failed';item.error='下载未启动：'+error.message;}throw error;}}
   // 原生部分写出回执以逐文件清单为准，仅把未交付项交给失败重试。
   const written=folder&&Array.isArray(folder.files)?new Set(folder.files):null;
   for(const item of ready){
    if(folder&&(written?!written.has(item.name):folder.ok===false)){item.state='failed';item.error=folder.error||'图片未写出';}
    else{item.state=folder?'saved':'downloaded';item.bytes=null;item.config=null;item.error='';item.directory=folder?.directory;}
   }
   const failed=task.items.filter(item=>item.state==='failed').length,succeeded=ready.filter(delivered).length;
   task.directory=folder?.directory;task.phase=failed?'partial':'completed';
   notify(folder?`已导出 ${succeeded} 张图片，失败 ${failed} 张。文件夹：${folder.directory}`:`已发起 ${succeeded} 张图片的 ZIP 下载，失败 ${failed} 张；下载是否保存请查看浏览器。`);return task;
  }catch(error){
   if(task.controller.signal.aborted){for(const item of selected)if(item.state==='rendering')item.state=item.bytes?'generated':'pending';task.phase='cancelled';notify('已取消图片导出，可在任务中心继续未完成项。');throw cancelled();}
   task.phase='failed';notify(error.message);throw error;
  }finally{
   try{if(onReceipt)await checkpoint();}
   finally{task.busy=false;signal?.removeEventListener('abort',abort);emit();}
  }
 }
 task.cancel=()=>{if(task.busy&&task.phase!=='saving')task.controller.abort();};
 // 保存阶段不能打断原生文件写入，以免误报未保存；按钮明确展示此边界。
 task.retryFailed=()=>launch('failed');task.resume=()=>launch('unfinished');
 let starting=false;
 function launch(mode){
  if(starting||task.busy)return task.done;
  // 即使调用方保留了旧按钮回调，未建批即失效的任务也不能再次启动。
  if(task.abandoned)return Promise.reject(Error(task.message||'此导出未启动，请重新操作。'));
  starting=true;
  let entered=false;
  const execute=()=>{entered=true;return run(mode);};
  task.done=(runAttempt?Promise.resolve().then(()=>runAttempt(execute,task)):execute())
   .catch(error=>{if(!entered){if(task.phase==='queued')task.phase='failed';notify(error.message);}throw error;})
   .finally(()=>{starting=false;emit();});
  task.done.catch(()=>{});return task.done;
 }
 tasks.set(task.id,task);ensureTaskCenter();launch('unfinished');return task;
}

/** 使用独立的非模态侧面板，关闭或替换业务弹窗不会卸载任务。 */
function ensureTaskCenter(){
 if(typeof document==='undefined'||document.querySelector('#image-task-center-toggle'))return;
 const toggle=document.createElement('button');toggle.id='image-task-center-toggle';
 const card=createTaskCard(toggle,{toggle:true});
 toggle.setAttribute('aria-controls','image-task-center');
 const panel=document.createElement('section');panel.id='image-task-center';panel.setAttribute('aria-label','后台图片任务');
 const hidden=(node,value)=>{if(node.hidden!==value)node.hidden=value;if(node===panel&&toggle.getAttribute('aria-expanded')!==String(!value))toggle.setAttribute('aria-expanded',String(!value));};
 toggle.onclick=()=>{hidden(panel,!panel.hidden);if(!panel.hidden){draw();panel.scrollIntoView({block:'nearest'});close.focus();}};hidden(panel,true);
 const host=document.querySelector('#workbench-background-tasks')??document.body;
 host.append(toggle,panel);
 // 面板展开时也复用行与操作按钮，保留键盘焦点及失败详情的展开状态。
 const rows=new Map();
 const heading=document.createElement('strong');heading.textContent='后台图片任务';
 const close=document.createElement('button');close.textContent='收起';close.onclick=()=>{hidden(panel,true);toggle.focus();};
 const clear=document.createElement('button');clear.textContent='一键清空记录';clear.title='清空未运行的任务记录，正在执行的任务保留';
 clear.onclick=()=>{for(const task of imageExportTasks())if(!task.busy)tasks.delete(task.id);emit();};
 panel.append(heading,close,clear);
 const setText=(el,text)=>{if(el.textContent!==text)el.textContent=text;};
 function buildRow(task){
  const section=document.createElement('div');
  const title=document.createElement('strong'),message=document.createElement('p'),progress=document.createElement('p');
  title.textContent=task.title;
  section.append(title,message,progress);
  const action=(label,run)=>{
   const button=document.createElement('button');
   button.textContent=label;
   button.onclick=()=>Promise.resolve(run()).catch(()=>{});
   section.append(button);
   return button;
  };
  const cancel=action('取消任务',task.cancel);
  const retry=action('只重试失败项',task.retryFailed);
  const resume=action('继续未完成项',task.resume);
  const remove=action('移除记录',()=>{tasks.delete(task.id);emit();});
  const detail=document.createElement('details'),summary=document.createElement('summary'),text=document.createElement('p');
  summary.textContent='失败详情';detail.append(summary,text);section.append(detail);
  panel.insertBefore(section,clear.nextSibling);
  return {section,message,progress,cancel,retry,resume,remove,detail,text};
 }
 const draw=()=>{
  const all=imageExportTasks(),needsAttention=all.some(task=>task.busy||task.phase!=='completed');
  // 已完成记录仍可由调用方读取；任务中心只在还有任务需要关注时显示。
  hidden(toggle,!needsAttention);
  for(const [id,row] of rows)if(!tasks.has(id)||!needsAttention){row.section.remove();rows.delete(id);}
  if(!needsAttention){hidden(panel,true);return;}
  // 多批导出只累计仍需关注的批次，生成完但尚未交付的图片不计入分子。
  const active=all.filter(t=>t.busy||t.phase!=='completed');
  const busy=active.filter(t=>t.busy),current=busy[0]||active[0];
  const items=active.flatMap(t=>t.items),total=items.length;
  const sent=items.filter(delivered).length,pending=items.filter(i=>i.state==='generated').length;
  const failed=items.filter(i=>i.state==='failed').length;
  const issues=active.filter(t=>!t.busy&&t.phase!=='queued').length;
  const pill=issues&&!busy.length&&current.phase==='cancelled'?'已取消':issues?'需处理':current.phase==='saving'?'保存中':busy.length?'导出中':'排队中';
  const stats=`已交付 ${sent} · 待保存 ${pending} · 失败 ${failed} · ${busy.length} 进行中 / ${all.length} 批`;
  card.update({kind:busy.length||!issues?'running':'attention',pill,
   title:'图片导出'+(total?' · '+sent+'/'+total:'')+(active.length>1?' · '+busy.length+'/'+active.length+' 批进行中':current.title==='批量图片导出'?'':' · '+current.title),
   sub:'已交付 '+sent+' · 待保存 '+pending+' · 失败 '+failed,tooltip:stats+' · '+current.message,pct:total?sent/total*100:null});
  if(panel.hidden)return;
  const canClear=all.some(task=>!task.busy);
  if(clear.disabled===canClear)clear.disabled=!canClear;
  for(const task of all){
   if(!rows.has(task.id))rows.set(task.id,buildRow(task));
   const row=rows.get(task.id);
   setText(row.message,task.message);
   const counts=['generated','failed'].map(state=>task.items.filter(i=>i.state===state).length);
   setText(row.progress,'共 '+task.items.length+' 张 · 已交付 '+task.items.filter(delivered).length+' · 待保存 '+counts[0]+' · 失败 '+counts[1]);
   const saving=task.phase==='saving';
   setText(row.cancel,saving?'正在保存，等待完成':'取消任务');
   if(row.cancel.disabled!==saving)row.cancel.disabled=saving;
   hidden(row.cancel,!task.busy);
   hidden(row.retry,task.busy||task.abandoned||!counts[1]);
   hidden(row.resume,task.busy||task.abandoned||!task.items.some(item=>!delivered(item)&&item.state!=='failed'));
   hidden(row.remove,task.busy);
   const failures=task.items.filter(item=>item.error);
   hidden(row.detail,!failures.length);
   setText(row.text,failures.map(item=>item.name+'：'+item.error).join('；'));
  }
 };
 listeners.add(draw);draw();
}
