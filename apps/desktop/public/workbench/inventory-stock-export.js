/**
 * 检查库存「仅重新导出图片」与分批导图执行器（架构级硬隔离）：
 * - 严禁注入、持有或调用任何保存、换件、草稿写、销售端发布或 ERP 匹配写方法；
 * - 默认按当时历史快照重导（0 网络请求）；可选按当前最新已保存配置重导（仅分批只读 GET，忽略草稿）；
 * - 逐张渲染并立即释放 Canvas、实时写交付回执、单张失败记录错误并继续其余张；
 * - 支持「仅补缺 / 重导失败项」（单调合并，不回退已成功项）与独立锁防并发重复点击。
 */
import {isProductDraft} from './product-drafts.js';
import {inventoryLinks} from './inventory-export.js';
import {sourceImageEntries} from './source-sync-data.js';
import {renderPoster} from './poster.js';
import {makeZip} from './zip.js';
import {openImageFolderSession,canOpenImageFolder} from './folder-export.js';
import {retryReadOnlyGet} from './nas-api-client.js';
import {deliveredImageFile} from './inventory-check-history.js';

export const stockImageEntryKey=(configId,layout)=>JSON.stringify([configId,layout]);

/** 分批只读拉取已保存配置详情：每批 ≤12 套、并发 ≤3，仅对只读 GET 的 503/超时指数退避重试。 */
export async function readLatestSavedConfigsBatched(client,shopId,configIds,{batchSize=12,concurrency=3,signal,retryOptions}={}){
 const unique=[...new Set(configIds)].filter(Boolean);
 const step=Math.max(1,Math.min(12,batchSize));
 const width=Math.max(1,Math.min(4,concurrency));
 const configs=[],skipped=[];
 for(let start=0;start<unique.length;start+=step){
  signal?.throwIfAborted();
  const batch=unique.slice(start,start+step);
  for(let i=0;i<batch.length;i+=width){
   signal?.throwIfAborted();
   const settled=await Promise.all(batch.slice(i,i+width).map(async id=>{
    try{
     const detail=await retryReadOnlyGet(()=>client.detail(id,{shop:shopId,signal}),{maxRetries:3,baseDelayMs:300,signal,...retryOptions});
     const doc=detail?.document;
     if(!doc||doc.shopId!==shopId||doc.deletedAt||isProductDraft(doc)){
      return {skipped:{id,reason:doc&&isProductDraft(doc)?'配置已移入商品草稿，已跳过':'配置已删除或不可用，已跳过'}};
     }
     return {config:doc};
    }catch(error){
     if(error?.status===404||error?.code==='NOT_FOUND')return {skipped:{id,reason:'配置已删除或已归档，已跳过'}};
     throw error;
    }
   }));
   for(const row of settled){
    if(row.config)configs.push(row.config);
    else if(row.skipped)skipped.push(row.skipped);
   }
  }
 }
 return {configs,skipped};
}

/** 根据配置快照与导出选项构造带 [configId, layout] 唯一键的导出条目。 */
export function buildStockExportEntries(configs,record,{exportScope='changed',layouts=['long','square'],skuMode='padded'}={}){
 const shopId=record.shopId;
 const productIds=new Set((record.configs??[]).map(c=>c.productId).filter(Boolean));
 const changedIds=(record.configs??[]).map(c=>c.id);
 const liveGroups=inventoryLinks(configs,shopId).filter(g=>!productIds.size||productIds.has(g.id));
 const scopedConfigs=liveGroups.flatMap(g=>g.configs);
 const rawEntries=sourceImageEntries(scopedConfigs,exportScope==='changed'?changedIds:null,skuMode,layouts,{nested:true});
 return rawEntries.map(entry=>({
  key:stockImageEntryKey(entry.config.id,entry.config.layout),
  configId:entry.config.id,
  productId:entry.config.productId??'',
  product:entry.config.product??'',
  layout:entry.config.layout,
  name:entry.name,
  config:entry.config,
 }));
}

const forbiddenWriteKeys=['apply','applyBatchChanges','commitNasConfigs','salesHoldFor','salesPublish',
 'save','saveSkuMode','rematch','notifyDetailReplaceSaved','workspaceWrite','saveCatalog','writeDraft'];

/**
 * 创建严格只读的库存任务图片导出器：
 * 仅白名单提取只读与本地写盘能力，即使调用方误传任何业务写/同步方法也会被彻底忽略。
 */
export function createStockImageExporter(readOnlyApi){
 const capability=Object.freeze({
  readSnapshots:readOnlyApi.readSnapshots,
  readLatestConfigs:readOnlyApi.readLatestConfigs??null,
  renderImage:readOnlyApi.renderImage??renderPoster,
  openFolder:readOnlyApi.openFolder??openImageFolderSession,
  canOpenFolder:readOnlyApi.canOpenFolder??canOpenImageFolder,
  download:readOnlyApi.download,
  updateImageReceipt:readOnlyApi.updateImageReceipt,
  locks:readOnlyApi.locks??globalThis.navigator?.locks??null,
  chunkSize:Math.max(1,Math.min(32,readOnlyApi.chunkSize??16)),
  yieldFrame:readOnlyApi.yieldFrame??(()=>new Promise(resolve=>setTimeout(resolve,0))),
  errorText:readOnlyApi.errorText??(error=>error?.message??String(error)),
 });
 // 防御性断言：执行器内部能力对象绝不包含任何业务写入或同步方法。
 for(const key of forbiddenWriteKeys){
  if(Object.hasOwn(capability,key))throw Error('仅重导图片执行器禁止注入写或同步能力：'+key);
 }

 const inMemoryLocks=new Set();
 async function withRecordLock(lockKey,run){
  if(capability.locks?.request){
   return capability.locks.request(lockKey,{ifAvailable:true},lock=>{
    if(!lock)throw Error('该任务记录的图片正在导出中，请等待当前导出结束。');
    return run();
   });
  }
  if(inMemoryLocks.has(lockKey))throw Error('该任务记录的图片正在导出中，请等待当前导出结束。');
  inMemoryLocks.add(lockKey);
  try{return await run();}
  finally{inMemoryLocks.delete(lockKey);}
 }

 /**
  * 执行图片导出：
  * - source: 'snapshot'（默认，0 网络请求）| 'latest'（仅只读 GET，跳过草稿）
  * - mode: 'full'（新批次重导整批）| 'missing'（仅补缺/重导失败项，单调合并）
  */
 async function run(record,{
  source='snapshot',
  mode='full',
  exportScope=record.exportOptions?.exportScope??'changed',
  layouts=record.exportOptions?.layouts?.length?record.exportOptions.layouts:['long','square'],
  skuMode=record.exportOptions?.skuMode??'padded',
  batchName,
  preselectedFolder=null,
  onStatus=()=>{},
  signal,
 }={}){
  if(!record?.id||!record.shopId)throw Error('任务记录无效，无法导出图片。');
  if(record.savePhase==='failed')throw Error('该记录未保存成功，无法导出图片。');
  if(!Array.isArray(layouts)||!layouts.length)throw Error('请至少勾选一种要导出的图片类型（配置图或 SKU 图）。');

  const lockKey=`diy-stock-image-export:${record.shopId}:${record.id}`;
  return withRecordLock(lockKey,async()=>{
   signal?.throwIfAborted();
   const existingBatch=mode==='missing'?record.imageBatch:null;
   const batchId=existingBatch?.id??crypto.randomUUID();
   const stamp=(record.savedAt??new Date().toISOString()).slice(0,10);
   const folderName=batchName||`批量替换_${stamp}`;

   // 1. 仅只读获取待渲染配置：快照模式 0 网络；最新模式分批只读 GET 且跳过草稿。
   let configs=[],skippedConfigs=[];
   if(source==='latest'){
    if(typeof capability.readLatestConfigs!=='function')throw Error('当前环境不支持读取最新已保存配置。');
    onStatus('正在分批只读读取当前最新已保存配置（忽略未保存草稿，不修改配置）…');
    const latest=await capability.readLatestConfigs(record,{exportScope,signal});
    configs=Array.isArray(latest)?latest:(latest?.configs??[]);
    skippedConfigs=Array.isArray(latest?.skipped)?latest.skipped:[];
   }else{
    const snapshots=await capability.readSnapshots(record.id);
    if(!Array.isArray(snapshots)||!snapshots.length)throw Error('该历史记录没有保存当时配置快照，请切换为「按当前最新已保存配置重导」。');
    configs=snapshots;
   }

   const allEntries=buildStockExportEntries(configs,record,{exportScope,layouts,skuMode});
   const skippedItems=skippedConfigs.flatMap(skip=>layouts.map(layout=>({
    key:stockImageEntryKey(skip.id,layout),
    configId:skip.id,
    productId:'',
    product:'',
    layout,
    name:skip.name||skip.id,
    state:'skipped',
    error:skip.reason||'配置已删除或处于草稿区，已跳过',
    directory:'',
    updatedAt:new Date().toISOString(),
   })));

   if(!allEntries.length&&!skippedItems.length)throw Error('当前没有可导出的正式配置图。');

   const deliveredKeys=new Set(mode==='missing'?(existingBatch?.files??[]).filter(deliveredImageFile).map(f=>f.key):[]);
   const targetEntries=mode==='missing'?allEntries.filter(entry=>!deliveredKeys.has(entry.key)):allEntries;
   if(mode==='missing'&&!targetEntries.length){
    onStatus('该记录的所有图片均已导出完成，无需补缺。');
    return {batchId,phase:'completed',savedCount:deliveredKeys.size,failedCount:0,skippedCount:skippedItems.length,directory:existingBatch?.directory||''};
   }

   // 初始化逐图交付状态清单并立即落盘 queued 状态。
   const itemStates=new Map();
   for(const file of existingBatch?.files??[])itemStates.set(file.key,{...file});
   for(const entry of allEntries){
    if(deliveredKeys.has(entry.key))continue;
    itemStates.set(entry.key,{
     key:entry.key,configId:entry.configId,productId:entry.productId,product:entry.product,
     layout:entry.layout,name:entry.name,state:'pending',error:'',directory:'',updatedAt:new Date().toISOString(),
    });
   }
   for(const skip of skippedItems){
    if(!deliveredKeys.has(skip.key))itemStates.set(skip.key,skip);
   }

   const emitReceipt=async(phase,directory='')=>{
    if(typeof capability.updateImageReceipt!=='function')return;
    await capability.updateImageReceipt(record.id,batchId,{
     batchId,source,phase,directory,items:[...itemStates.values()],
    });
   };

   await emitReceipt('queued',existingBatch?.directory||'');

   // 2. 打开原生导出目录会话（若环境支持），否则走本地 ZIP 下载。
   let native=preselectedFolder||null,openedHere=false;
   if(!native&&capability.canOpenFolder()){
    onStatus('正在选择图片保存文件夹（仅导出本地图片，不修改配置）…');
    native=await capability.openFolder(folderName,{direct:true});
    if(native?.cancelled){
     await emitReceipt('cancelled',existingBatch?.directory||'');
     onStatus('已取消选择文件夹，任务记录已保留，可随时重新导出图片。');
     return {batchId,phase:'cancelled',savedCount:deliveredKeys.size,failedCount:0,skippedCount:skippedItems.length,directory:existingBatch?.directory||''};
    }
    openedHere=Boolean(native);
   }
   if(native&&typeof native.openSubfolder==='function'&&!native._subfolderOpened){
    try{
     await native.openSubfolder(folderName);
     native._subfolderOpened=true;
    }catch(error){
     if(openedHere)await native.finish?.().catch(()=>{});
     await emitReceipt('failed',existingBatch?.directory||'');
     throw error;
    }
   }

   // 3. 分片逐张渲染、立即释放 Canvas、单张失败记录错误并继续其余张、实时写回执。
   const zipFiles=[],failures=[];
   let completedInAttempt=0,cancelled=false;
   try{
    for(let chunkStart=0;chunkStart<targetEntries.length;chunkStart+=capability.chunkSize){
     if(signal?.aborted){cancelled=true;break;}
     const chunk=targetEntries.slice(chunkStart,chunkStart+capability.chunkSize);
     for(const entry of chunk){
      if(signal?.aborted){cancelled=true;break;}
      completedInAttempt++;
      const current=itemStates.get(entry.key);
      onStatus(`正在导出图片 ${completedInAttempt}/${targetEntries.length}：${entry.config.name}（${entry.layout==='square'?'SKU 图':'配置图'}）`);
      let result=null;
      try{
       // 每次传入深拷贝副本，严禁反向修改任务快照；skuMode 仅作用于本次渲染副本。
       result=await capability.renderImage(structuredClone(entry.config),1400);
       if(result?.overflow)throw Error('内容超出画布，请调整版式');
       const blob=await new Promise(resolve=>result.canvas.toBlob(resolve,'image/png'));
       if(!blob)throw Error('图片 PNG 编码失败');
       const bytes=new Uint8Array(await blob.arrayBuffer());
       const file={name:entry.name,bytes};
       if(native){
        const receipt=await native.append(file);
        if(!receipt?.ok||!receipt.files?.length)throw Error(receipt?.error||'未收到图片保存回执');
        itemStates.set(entry.key,{...current,state:'saved',error:'',directory:receipt.directory||native.directory||'',updatedAt:new Date().toISOString()});
       }else{
        zipFiles.push(file);
        itemStates.set(entry.key,{...current,state:'downloaded',error:'',directory:'ZIP 下载',updatedAt:new Date().toISOString()});
       }
      }catch(error){
       const reason=capability.errorText(error);
       failures.push({key:entry.key,name:entry.name,error:reason});
       itemStates.set(entry.key,{...current,state:'failed',error:reason,updatedAt:new Date().toISOString()});
      }finally{
       // 逐张立即释放 Canvas 位图内存，防止大图批次 OOM。
       if(result?.canvas){result.canvas.width=0;result.canvas.height=0;}
       result=null;
      }
      await emitReceipt('running',native?.directory||'');
     }
     if(chunkStart+capability.chunkSize<targetEntries.length&&!cancelled){
      await capability.yieldFrame();
     }
    }

    const allItems=[...itemStates.values()];
    const delivered=allItems.filter(deliveredImageFile);
    const failedItems=allItems.filter(item=>item.state==='failed');
    const summary={
     createdAt:new Date().toISOString(),
     source,
     mode,
     expected:allItems.length,
     delivered:delivered.map(item=>item.name),
     skipped:allItems.filter(item=>item.state==='skipped').map(item=>({name:item.name,reason:item.error})),
     failures:failedItems.map(item=>({name:item.name,error:item.error})),
    };
    const manifestName=mode==='missing'?'导出清单_补缺.json':'导出结果.json';
    const manifestBytes=new TextEncoder().encode(JSON.stringify(summary,null,2));
    if(native){
     const mReceipt=await native.append({name:manifestName,bytes:manifestBytes});
     if(!mReceipt?.ok)failures.push({name:manifestName,error:mReceipt?.error||'导出清单未确认保存'});
    }else if(zipFiles.length){
     if(typeof capability.download!=='function')throw Error('当前环境不支持 ZIP 下载');
     const archive=[...zipFiles,{name:manifestName,bytes:manifestBytes}].map(file=>({...file,name:folderName+'/'+file.name}));
     capability.download(makeZip(archive),folderName+'.zip');
    }

    const directory=native?.directory||(zipFiles.length?'ZIP 下载':existingBatch?.directory||'');
    const finalPhase=cancelled?'cancelled':
     failedItems.length===0&&delivered.length+skippedItems.length>=allItems.length?'completed':
     delivered.length>0?'partial':'failed';
    await emitReceipt(finalPhase,directory);
    onStatus(
     finalPhase==='completed'?`图片导出完成：共 ${delivered.length} 张${skippedItems.length?`（跳过 ${skippedItems.length} 项）`:''} · ${directory}`:
     finalPhase==='partial'?`图片部分导出：成功 ${delivered.length}/${allItems.length} 张，失败 ${failedItems.length} 张，可点击「仅补缺 / 重导失败项」。`:
     finalPhase==='cancelled'?`图片导出已取消：已保存 ${delivered.length} 张，可点击「仅补缺 / 重导失败项」继续。`:
     `图片导出失败：共 ${failedItems.length} 项失败（${failedItems[0]?.error||'请展开查看错误详情'}）。`
    );
    return {
     batchId,
     phase:finalPhase,
     savedCount:delivered.length,
     failedCount:failedItems.length,
     skippedCount:skippedItems.length,
     directory,
     failures:failedItems,
    };
   }finally{
    if(openedHere)await native?.finish?.().catch(()=>{});
   }
  });
 }

 return Object.freeze({run});
}
