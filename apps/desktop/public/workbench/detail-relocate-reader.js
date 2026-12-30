import {replaceImageKey} from './detail-map-model.js';

// 与 detail_lab.rs 的 READER_BUSY 严格匹配。只有这类拒绝发生在原生读取被接收之前。
const readerBusy='请先完成当前读取或手动关闭原窗口';
const busyTimeoutMs=6000;

/** 同一轮批量重定位只借用一个后台读取器。暂停后续读会另开一批，绝不接管其他窗口。 */
export async function withRelocateReader({invoke,shopId,signal,valid,onWaiting},consume){
 let batchId,closing,closed;
 const close=()=>{
  // 打开回执可能晚于取消。此时由 finally 取得刚返回的 ID 再关闭。
  if(batchId&&!closing){
   closing=Promise.resolve().then(()=>invoke({action:'close-reader-batch',batchId}))
    .then(result=>result?.closed===true,()=>false);
  }
  return closing;
 };
 signal.addEventListener('abort',close,{once:true});
 const request=async payload=>{
  const deadline=performance.now()+busyTimeoutMs;
  for(let delay=150;valid();delay=Math.min(750,delay*2)){
   if(performance.now()>=deadline)return {busy:true};
   try{
    return await invoke(payload);
   }catch(error){
    if((error?.message??error)!==readerBusy)throw error;
   }
   if(!valid())break;
   const left=deadline-performance.now();
   if(left<=0)return {busy:true};
   onWaiting();
   await new Promise(resolve=>setTimeout(resolve,Math.min(left,delay)));
  }
  return {cancelled:true};
 };
 try{
  const opened=await request({action:'open-reader-batch',shopId});
  if(opened?.busy)return '抖店读取器仍在使用中，请等当前读取结束再继续';
  batchId=opened?.batchId;
  if(typeof batchId!=='string'||!batchId.trim()){
   batchId=null;
   return '未能开启本批读取，请稍后继续';
  }
  if(valid())await consume(payload=>request({...payload,batchId}));
 }finally{
  signal.removeEventListener('abort',close);
  closed=await close();
 }
 // 关闭回执异常时不自动进入换图。已结束的批次可能返回 closed:false，也不能改用全局取消。
 if(closed===false)return '未确认本批读取器已关闭，请等待释放后再操作';
}

/** 详情定位独立于规格换图。skuBlocker 只限制含规格图的任务，disabled 仅表示已明确关闭。 */
// 表单可能不展示独立开关。只允许本次表单中完整、唯一、相互印证的规格图进入实时预检。
// 不写回推断的开关状态，也不拿业务 SKU 编号推测图位。真实开关关闭和冲突仍优先阻断。
function completeFormImages({source,specs,skus,shared,skuImagesEnabled,skuImageSwitchConflict}){
 if(source!=='表单'||skuImagesEnabled!=null||skuImageSwitchConflict||!Array.isArray(shared)||
    shared.some(s=>!Array.isArray(s?.skuIds)||s.skuIds.length>1)||
    !Array.isArray(specs)||!specs.length||specs.length!==skus.length)return false;
 const names=new Map(),ids=new Set(),images=new Set();
 for(const s of specs){
  const name=String(s?.name||'').trim(),id=String(s?.id||'').trim(),key=replaceImageKey(s?.image);
  if(!name||!id||!key||names.has(name)||ids.has(id)||images.has(key))return false;
  names.set(name,key);ids.add(id);images.add(key);
 }
 for(const row of skus){
  if(!Array.isArray(row.names)||row.names.length!==1||row.images.length!==1)return false;
  const name=String(row.names[0]||'').trim();
  if(!names.has(name)||names.get(name)!==replaceImageKey(row.images[0]))return false;
  names.delete(name);
 }
 return !names.size;
}

export function inspectRelocateSku(capture,product,skipped=[],saved,{detail=saved?.detail,targetConfigIds}={}){
 const hold=note=>({note,skuBlocker:note,targets:[]});
 if(!capture)return hold('本次快照未读取 SKU 图，状态待核');
 // 缺整份线上规格数据时不能回退旧快照。行内 SKU 编号可以为空，且不参与配置配对。
 const rows=capture.skus;
 if(!Array.isArray(rows)||!rows.length)return {error:'未读到商品规格列表，请重新抓取'};
 if(rows.some(row=>!Array.isArray(row?.images)))return {error:'未读到完整 SKU 图片字段，请重新抓取'};
 if(capture.skuImageSwitchConflict)return hold('SKU 图开关状态冲突，请核对');
 const withImage=rows.filter(row=>row.images.some(url=>typeof url==='string'&&url.trim())).length;
 if(rows.every(row=>!row.images.length)&&capture.skuImagesEnabled===false&&Array.isArray(capture.specs)&&
    !capture.specs.some(spec=>spec?.image)&&Array.isArray(capture.shared)&&!capture.shared.length){
  return {...hold('抖店未开启 SKU 图，可更新详情图定位'),disabled:true};
 }
 if(capture.skuImagesEnabled===false)return hold('SKU 图与开关状态不一致，请核对');
 if(capture.skuImagesEnabled!==true&&!completeFormImages(capture))return hold(withImage?'SKU 图开关状态待核':'未读到 SKU 图，开关状态待核');
 if(!withImage)return hold('已开启 SKU 图，但未读到图片，请核对');
 if(withImage!==rows.length)return hold(`有 ${rows.length-withImage} 个 SKU 未读到图片，请核对`);

 // 原生表单按页面顺序返回 specs。多组、缺组或规格数不明确时绝不猜测，也不按 SKU 编号补位。
 const specs=capture.specs;
 if(!Array.isArray(specs)||!specs.length||specs.some(s=>typeof s?.group!=='string'||!s.group.trim()||s.group.trim()==='默认')||
    new Set(specs.map(s=>s.group.trim())).size!==1)return hold('未能确定唯一商品规格组，请核对');
 if(!Array.isArray(detail)||!Array.isArray(product?.configs))return hold('未读到已绑定的详情配置图，请核对');
 const active=new Set(product.configs.filter(c=>!skipped.includes(c.id)).map(c=>c.id));
 const bound=detail.filter(row=>row&&!row.protected&&['v1','v2'].includes(row.role)&&
  !['protect','unassigned'].includes(row.manualBinding)&&!skipped.includes(row.configId)).sort((a,b)=>a.position-b.position);
 if(!bound.length||bound.some((row,i)=>!row.configId||!active.has(row.configId)||row.pending||row.conflict||
    !Number.isSafeInteger(row.position)||row.position<1||row.position===bound[i-1]?.position)||
    new Set(bound.map(row=>row.configId)).size!==bound.length)return hold('详情配置图绑定不完整或重复，请核对');
 if(specs.length!==bound.length||rows.length!==specs.length)return hold('商品规格数量与已绑定的详情配置图数量不一致，请核对');

 // 先按全量有效图位编号，再取局部目标。手绑乱序、固定间隔及未参与本次替换的配置均不改变原序号。
 const targets=bound.map(({configId,position},specIndex)=>({configId,position,specIndex}));
 if(targetConfigIds===undefined)return {targets};
 if(!Array.isArray(targetConfigIds)||!targetConfigIds.length||new Set(targetConfigIds).size!==targetConfigIds.length)
  return hold('请核对本次要替换的配置');
 const selected=targets.filter(t=>targetConfigIds.includes(t.configId));
 if(selected.length!==targetConfigIds.length)return hold('本次目标包含未绑定详情图的配置，请核对');
 return {targets:selected};
}
