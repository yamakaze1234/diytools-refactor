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

// 模块级共享记录锁：即使运行环境没有 navigator.locks，也能确保同店同记录在 snapshot / latest / 多实例间严格互斥。
const sharedInMemoryLocks=new Set();

const layoutDisplayName=layout=>layout==='square'?'SKU 图':'配置图';

/** 分批只读拉取已保存配置详情：每批 ≤12 套、并发 ≤3，仅对只读 GET 的 503/超时指数退避重试。 */
export async function readLatestSavedConfigsBatched(client,shopId,configIds,{batchSize=12,concurrency=3,signal,retryOptions,onProgress}={}){
 const unique=[...new Set(configIds)].filter(Boolean);
 const step=Math.max(1,Math.min(12,batchSize));
 const width=Math.max(1,Math.min(4,concurrency));
 const configs=[],skipped=[];
 const emitFetch=()=>onProgress?.({
  loaded:configs.length+skipped.length,
  total:unique.length,
  fetchedCount:configs.length,
  skippedCount:skipped.length,
 });
 emitFetch();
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
      return {skipped:{id,name:doc?.name||'',reason:doc&&isProductDraft(doc)?'配置已移入商品草稿，已跳过':'配置已删除或不可用，已跳过'}};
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
   emitFetch();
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
  locks:Object.hasOwn(readOnlyApi,'locks')?readOnlyApi.locks:(globalThis.navigator?.locks??null),
  chunkSize:Math.max(1,Math.min(32,readOnlyApi.chunkSize??16)),
  yieldFrame:readOnlyApi.yieldFrame??(()=>new Promise(resolve=>setTimeout(resolve,0))),
  errorText:readOnlyApi.errorText??(error=>error?.message??String(error)),
 });
 // 防御性断言：执行器内部能力对象绝不包含任何业务写入或同步方法。
 for(const key of forbiddenWriteKeys){
  if(Object.hasOwn(capability,key))throw Error('仅重导图片执行器禁止注入写或同步能力：'+key);
 }

 async function withRecordLock(lockKey,run){
  if(capability.locks?.request){
   return capability.locks.request(lockKey,{ifAvailable:true},lock=>{
    if(!lock)throw Error('该任务记录的图片正在导出中，请等待当前导出结束。');
    return run();
   });
  }
  if(sharedInMemoryLocks.has(lockKey))throw Error('该任务记录的图片正在导出中，请等待当前导出结束。');
  sharedInMemoryLocks.add(lockKey);
  try{return await run();}
  finally{sharedInMemoryLocks.delete(lockKey);}
 }

 /**
  * 执行图片导出：
  * - source: 'snapshot'（默认，0 网络请求）| 'latest'（仅只读 GET，跳过草稿）
  * - mode: 'full'（新批次重导整批）| 'missing'（仅补缺/重导失败项，单调合并）
  * - onProgress: 可选结构化阶段与真实进度回调（与原 onStatus 并存，完全向后兼容）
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
  onProgress=null,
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
   const recordConfigNames=new Map((record.configs??[]).map(item=>[item.id,item.name||'']));
   const hasPersistentReceipt=typeof capability.updateImageReceipt==='function';
   let terminalEmitted=false,lastProgressMeta={deliveryMode:'unknown',total:null,completed:0,savedCount:0,failedCount:0,imageFailedCount:0,manifestFailedCount:0,skippedCount:0,directory:'',failures:[],skippedItems:[],zeroOutput:false};

   const emitProgress=detail=>{
    const payload={
     phase:detail.phase,
     stageLabel:detail.stageLabel,
     subphase:detail.subphase??'',
     message:detail.message??'',
     source,
     mode,
     deliveryMode:detail.deliveryMode??lastProgressMeta.deliveryMode??'unknown',
     total:detail.total!==undefined?detail.total:lastProgressMeta.total,
     completed:detail.completed??0,
     attemptIndex:detail.attemptIndex??0,
     savedCount:detail.savedCount??0,
     attemptSavedCount:detail.attemptSavedCount??detail.completed??0,
     historicalSavedCount:detail.historicalSavedCount??0,
     failedCount:detail.failedCount??0,
     imageFailedCount:detail.imageFailedCount??0,
     manifestFailedCount:detail.manifestFailedCount??0,
     skippedCount:detail.skippedCount??0,
     zeroOutput:Boolean(detail.zeroOutput),
     currentItem:detail.currentItem?{...detail.currentItem}:null,
     fetchProgress:detail.fetchProgress?{...detail.fetchProgress}:null,
     directory:detail.directory??'',
     zipDownloaded:Boolean(detail.zipDownloaded),
     zipFileName:detail.zipFileName??'',
     failures:Array.isArray(detail.failures)?detail.failures.map(item=>({...item})):[],
     skippedItems:Array.isArray(detail.skippedItems)?detail.skippedItems.map(item=>({...item})):[],
    };
    lastProgressMeta={
     deliveryMode:payload.deliveryMode,
     total:payload.total,
     completed:payload.completed,
     savedCount:payload.savedCount,
     failedCount:payload.failedCount,
     imageFailedCount:payload.imageFailedCount,
     manifestFailedCount:payload.manifestFailedCount,
     skippedCount:payload.skippedCount,
     directory:payload.directory,
     failures:payload.failures,
     skippedItems:payload.skippedItems,
     zeroOutput:payload.zeroOutput,
    };
    if(['completed','partial','failed','cancelled','skipped'].includes(payload.phase))terminalEmitted=true;
    if(typeof onProgress==='function')onProgress(payload);
   };

   try{

   // 1. 仅只读获取待渲染配置：快照模式 0 网络；最新模式分批只读 GET 且跳过草稿。
   // 在真实目标条目清单算出之前，total 严格为 null，严禁使用假总数。
   let configs=[],skippedConfigs=[];
   if(source==='latest'){
    if(typeof capability.readLatestConfigs!=='function')throw Error('当前环境不支持读取最新已保存配置。');
    const latestStartText='正在分批只读读取当前最新已保存配置（忽略未保存草稿，不修改配置）…';
    emitProgress({
     phase:'preparing',
     stageLabel:'准备中',
     subphase:'reading_latest',
     message:latestStartText,
     total:null,
     completed:0,
    });
    onStatus(latestStartText);
    const latest=await capability.readLatestConfigs(record,{
     exportScope,
     signal,
     onProgress:fetch=>{
      if(!fetch)return;
      const loaded=Number(fetch.loaded)||0;
      const fetchTotal=Number(fetch.total)||0;
      const skippedNow=Number(fetch.skippedCount)||0;
      const text=fetchTotal>0
       ?`正在分批只读读取最新已保存配置（${loaded}/${fetchTotal} 套${skippedNow?`，跳过 ${skippedNow} 套`:''}）…`
       :latestStartText;
      emitProgress({
       phase:'preparing',
       stageLabel:'准备中',
       subphase:'reading_latest',
       message:text,
       total:null,
       completed:0,
       skippedCount:skippedNow,
       fetchProgress:{
        loaded,
        total:fetchTotal,
        fetchedCount:Number(fetch.fetchedCount)||0,
        skippedCount:skippedNow,
       },
      });
      onStatus(text);
     },
    });
    configs=Array.isArray(latest)?latest:(latest?.configs??[]);
    skippedConfigs=Array.isArray(latest?.skipped)?latest.skipped:[];
   }else{
    const snapshotText='正在读取当时历史配置快照（零网络请求）…';
    emitProgress({
     phase:'preparing',
     stageLabel:'准备中',
     subphase:'reading_snapshot',
     message:snapshotText,
     total:null,
     completed:0,
    });
    const snapshots=await capability.readSnapshots(record.id);
    if(!Array.isArray(snapshots)||!snapshots.length)throw Error('该历史记录没有保存当时配置快照，请切换为「按当前最新已保存配置重导」。');
    configs=snapshots;
   }

   const allEntries=buildStockExportEntries(configs,record,{exportScope,layouts,skuMode});
   const skippedItems=skippedConfigs.flatMap(skip=>layouts.map(layout=>{
    const configName=skip.name||recordConfigNames.get(skip.id)||skip.id;
    const reason=skip.reason||'配置已删除或处于草稿区，已跳过';
    return {
     key:stockImageEntryKey(skip.id,layout),
     configId:skip.id,
     configName,
     productId:'',
     product:'',
     layout,
     layoutLabel:layoutDisplayName(layout),
     name:configName,
     state:'skipped',
     reason,
     error:reason,
     directory:'',
     updatedAt:new Date().toISOString(),
    };
   }));
   const publicSkippedItems=skippedItems.map(item=>({
    key:item.key,
    configId:item.configId,
    configName:item.configName,
    layout:item.layout,
    layoutLabel:item.layoutLabel,
    name:item.name,
    reason:item.reason,
   }));

   const deliveredKeys=new Set(mode==='missing'?(existingBatch?.files??[]).filter(deliveredImageFile).map(f=>f.key):[]);
   const targetEntries=mode==='missing'?allEntries.filter(entry=>!deliveredKeys.has(entry.key)):allEntries;
   const targetTotal=targetEntries.length;
   // 仅补缺模式下，本次实际跳过清单仅统计尚未交付的目标条目，避免把原批次已成功项混入本次跳过统计。
   const attemptSkippedItems=mode==='missing'
    ?publicSkippedItems.filter(item=>!deliveredKeys.has(item.key))
    :publicSkippedItems;

   // 初始化逐图交付状态清单（仅保存期传入 updateImageReceipt 时回写原记录，历史本机重导绝不篡改原记录）。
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
    if(!hasPersistentReceipt)return;
    await capability.updateImageReceipt(record.id,batchId,{
     batchId,source,phase,directory,items:[...itemStates.values()],
    });
   };

   // 零输出三类场景严格区分：全跳过优先于无需补缺，均不打开目录会话、不标 100% 完成、不把旧目录冒充为本次输出。
   if(!targetTotal){
    if(attemptSkippedItems.length){
     const skipOnlyText=`本次无可导出图片（已跳过 ${attemptSkippedItems.length} 项：配置已删除或处于草稿区），未生成本地文件。`;
     emitProgress({
      phase:'skipped',
      stageLabel:'无可导出项',
      subphase:'all_skipped',
      message:skipOnlyText,
      deliveryMode:'unknown',
      total:0,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:attemptSkippedItems.length,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      failures:[],
      skippedItems:attemptSkippedItems,
     });
     onStatus(skipOnlyText);
     return {
      batchId,
      phase:'skipped',
      subphase:'all_skipped',
      total:0,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:attemptSkippedItems.length,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      zipFileName:'',
      failures:[],
      skippedItems:attemptSkippedItems,
      source,
      mode,
     };
    }
    if(mode==='missing'&&allEntries.length>0){
     const noMissingText='当前所选范围在原保存记录中均已交付，本次无需补缺（未生成新文件）。';
     emitProgress({
      phase:'completed',
      stageLabel:'无需补缺',
      subphase:'no_missing',
      message:noMissingText,
      deliveryMode:'unknown',
      total:0,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:0,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      failures:[],
      skippedItems:[],
     });
     onStatus(noMissingText);
     return {
      batchId,
      phase:'completed',
      subphase:'no_missing',
      total:0,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:0,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      zipFileName:'',
      failures:[],
      skippedItems:[],
      source,
      mode,
     };
    }
    const emptyText='当前所选范围没有可导出的正式配置图，未生成本地文件。';
    emitProgress({
     phase:'skipped',
     stageLabel:'无可导出项',
     subphase:'empty',
     message:emptyText,
     deliveryMode:'unknown',
     total:0,
     completed:0,
     savedCount:hasPersistentReceipt?deliveredKeys.size:0,
     attemptSavedCount:0,
     historicalSavedCount:deliveredKeys.size,
     failedCount:0,
     imageFailedCount:0,
     manifestFailedCount:0,
     skippedCount:0,
     zeroOutput:true,
     directory:'',
     zipDownloaded:false,
     failures:[],
     skippedItems:[],
    });
    onStatus(emptyText);
    return {
     batchId,
     phase:'skipped',
     subphase:'empty',
     total:0,
     completed:0,
     savedCount:hasPersistentReceipt?deliveredKeys.size:0,
     attemptSavedCount:0,
     historicalSavedCount:deliveredKeys.size,
     failedCount:0,
     imageFailedCount:0,
     manifestFailedCount:0,
     skippedCount:0,
     zeroOutput:true,
     directory:'',
     zipDownloaded:false,
     zipFileName:'',
     failures:[],
     skippedItems:[],
     source,
     mode,
    };
   }

   await emitReceipt('queued',existingBatch?.directory||'');

   // 2. 打开原生导出目录会话（若环境支持），否则走本地 ZIP 下载。
   let native=preselectedFolder||null,openedHere=false;
   const supportsFolder=Boolean(native||capability.canOpenFolder());
   let deliveryMode=supportsFolder?'folder':'zip';
   if(!native&&capability.canOpenFolder()){
    const selectText=`已确认共 ${targetTotal} 张图片，正在选择保存文件夹（仅导出本地图片，不修改配置）…`;
    emitProgress({
     phase:'preparing',
     stageLabel:'准备中',
     subphase:'selecting_folder',
     message:selectText,
     deliveryMode:'folder',
     total:targetTotal,
     completed:0,
     savedCount:0,
     attemptSavedCount:0,
     historicalSavedCount:deliveredKeys.size,
     failedCount:0,
     skippedCount:attemptSkippedItems.length,
     skippedItems:attemptSkippedItems,
    });
    onStatus('正在选择图片保存文件夹（仅导出本地图片，不修改配置）…');
    native=await capability.openFolder(folderName,{direct:true});
    if(native?.cancelled){
     await emitReceipt('cancelled',existingBatch?.directory||'');
     const cancelText='已取消选择文件夹，未导出图片，任务记录已保留。';
     emitProgress({
      phase:'cancelled',
      stageLabel:'已取消',
      subphase:'done',
      message:cancelText,
      deliveryMode:'folder',
      total:targetTotal,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:attemptSkippedItems.length,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      failures:[],
      skippedItems:attemptSkippedItems,
     });
     onStatus(cancelText);
     return {
      batchId,
      phase:'cancelled',
      total:targetTotal,
      completed:0,
      savedCount:hasPersistentReceipt?deliveredKeys.size:0,
      attemptSavedCount:0,
      historicalSavedCount:deliveredKeys.size,
      failedCount:0,
      imageFailedCount:0,
      manifestFailedCount:0,
      skippedCount:attemptSkippedItems.length,
      zeroOutput:true,
      directory:'',
      zipDownloaded:false,
      zipFileName:'',
      failures:[],
      skippedItems:attemptSkippedItems,
      source,
      mode,
     };
    }
    openedHere=Boolean(native);
    if(!native)deliveryMode='zip';
   }else{
    emitProgress({
     phase:'preparing',
     stageLabel:'准备中',
     subphase:'ready',
     message:native?`已确认共 ${targetTotal} 张图片，准备写入本地文件夹…`:`已确认共 ${targetTotal} 张图片，准备渲染并打包 ZIP…`,
     deliveryMode,
     total:targetTotal,
     completed:0,
     savedCount:0,
     attemptSavedCount:0,
     historicalSavedCount:deliveredKeys.size,
     failedCount:0,
     skippedCount:attemptSkippedItems.length,
     directory:native?.directory||'',
     skippedItems:attemptSkippedItems,
    });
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

   // 3. 分片逐张渲染、立即释放 Canvas、真实确认写盘/装包后再递增完成数、单张失败记录错误并继续其余张。
   // 本次重导结果（attemptDelivered / attemptImageFailures / manifestFailures）与历史批次严格隔离。
   const zipFiles=[],attemptDelivered=[],attemptImageFailures=[],manifestFailures=[];
   let attemptIndex=0,confirmedInAttempt=0,cancelled=false,zipDownloaded=false;
   const snapshotFailures=()=>[...attemptImageFailures,...manifestFailures];
   try{
    for(let chunkStart=0;chunkStart<targetTotal;chunkStart+=capability.chunkSize){
     if(signal?.aborted){cancelled=true;break;}
     const chunk=targetEntries.slice(chunkStart,chunkStart+capability.chunkSize);
     for(const entry of chunk){
      if(signal?.aborted){cancelled=true;break;}
      attemptIndex++;
      const current=itemStates.get(entry.key);
      const layoutLabel=layoutDisplayName(entry.layout);
      const configName=entry.config.name||entry.name;
      const currentItem={
       key:entry.key,
       configId:entry.configId,
       configName,
       product:entry.product,
       layout:entry.layout,
       layoutLabel,
       fileName:entry.name,
      };
      const renderText=`正在渲染第 ${attemptIndex}/${targetTotal} 张：${configName}（${layoutLabel}）`;
      // 渲染开始时 completed 保持真实已确认完成数，严禁提前 +1。
      emitProgress({
       phase:'rendering',
       stageLabel:'渲染中',
       subphase:'rendering_image',
       message:renderText,
       deliveryMode,
       total:targetTotal,
       completed:confirmedInAttempt,
       attemptIndex,
       savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
       attemptSavedCount:confirmedInAttempt,
       historicalSavedCount:deliveredKeys.size,
       failedCount:attemptImageFailures.length,
       imageFailedCount:attemptImageFailures.length,
       manifestFailedCount:manifestFailures.length,
       skippedCount:attemptSkippedItems.length,
       currentItem,
       directory:native?.directory||'',
       failures:snapshotFailures(),
       skippedItems:attemptSkippedItems,
      });
      onStatus(`正在导出图片 ${attemptIndex}/${targetTotal}：${configName}（${layoutLabel}）`);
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
        // 原生目录模式：调用 native.append 前发 writing，收到有效回执后才将 completed + 1。
        emitProgress({
         phase:'writing',
         stageLabel:'写盘中',
         subphase:'writing_image',
         message:`正在写入本地文件 ${attemptIndex}/${targetTotal}：${configName}（${layoutLabel}）`,
         deliveryMode:'folder',
         total:targetTotal,
         completed:confirmedInAttempt,
         attemptIndex,
         savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
         attemptSavedCount:confirmedInAttempt,
         historicalSavedCount:deliveredKeys.size,
         failedCount:attemptImageFailures.length,
         imageFailedCount:attemptImageFailures.length,
         manifestFailedCount:manifestFailures.length,
         skippedCount:attemptSkippedItems.length,
         currentItem,
         directory:native.directory||'',
         failures:snapshotFailures(),
         skippedItems:attemptSkippedItems,
        });
        const receipt=await native.append(file);
        if(!receipt?.ok||!receipt.files?.length)throw Error(receipt?.error||'未收到图片保存回执');
        confirmedInAttempt++;
        const confirmedDir=receipt.directory||native.directory||'';
        attemptDelivered.push({key:entry.key,name:entry.name,directory:confirmedDir});
        itemStates.set(entry.key,{...current,state:'saved',error:'',directory:confirmedDir,updatedAt:new Date().toISOString()});
        emitProgress({
         phase:'writing',
         stageLabel:'写盘中',
         subphase:'wrote_image',
         message:`已写盘确认 ${confirmedInAttempt}/${targetTotal}：${configName}（${layoutLabel}）`,
         deliveryMode:'folder',
         total:targetTotal,
         completed:confirmedInAttempt,
         attemptIndex,
         savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
         attemptSavedCount:confirmedInAttempt,
         historicalSavedCount:deliveredKeys.size,
         failedCount:attemptImageFailures.length,
         imageFailedCount:attemptImageFailures.length,
         manifestFailedCount:manifestFailures.length,
         skippedCount:attemptSkippedItems.length,
         currentItem,
         directory:confirmedDir,
         failures:snapshotFailures(),
         skippedItems:attemptSkippedItems,
        });
       }else{
        zipFiles.push(file);
        confirmedInAttempt++;
        attemptDelivered.push({key:entry.key,name:entry.name,directory:''});
        itemStates.set(entry.key,{...current,state:'downloaded',error:'',directory:'已发起 ZIP 下载',updatedAt:new Date().toISOString()});
        emitProgress({
         phase:'rendering',
         stageLabel:'渲染中',
         subphase:'packed_image',
         message:`已完成单张渲染装包 ${confirmedInAttempt}/${targetTotal}：${configName}（${layoutLabel}）`,
         deliveryMode:'zip',
         total:targetTotal,
         completed:confirmedInAttempt,
         attemptIndex,
         savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
         attemptSavedCount:confirmedInAttempt,
         historicalSavedCount:deliveredKeys.size,
         failedCount:attemptImageFailures.length,
         imageFailedCount:attemptImageFailures.length,
         manifestFailedCount:manifestFailures.length,
         skippedCount:attemptSkippedItems.length,
         currentItem,
         directory:'',
         failures:snapshotFailures(),
         skippedItems:attemptSkippedItems,
        });
       }
      }catch(error){
       const reason=capability.errorText(error);
       attemptImageFailures.push({
        key:entry.key,
        kind:'image',
        configId:entry.configId,
        configName,
        layout:entry.layout,
        layoutLabel,
        name:entry.name,
        error:reason,
       });
       itemStates.set(entry.key,{...current,state:'failed',error:reason,updatedAt:new Date().toISOString()});
      }finally{
       // 逐张立即释放 Canvas 位图内存，防止大图批次 OOM。
       if(result?.canvas){result.canvas.width=0;result.canvas.height=0;}
       result=null;
      }
      await emitReceipt('running',native?.directory||'');
     }
     if(chunkStart+capability.chunkSize<targetTotal&&!cancelled){
      await capability.yieldFrame();
     }
    }

    // 区分本次实际写入清单与历史批次累计清单：补缺清单中 delivered 仅列本次写入新目录的文件，原目录旧图单独标明来源。
    const previousDelivered=mode==='missing'
     ?(existingBatch?.files??[]).filter(deliveredImageFile).map(item=>({
      name:item.name,
      directory:item.directory||existingBatch?.directory||'',
     }))
     :[];
    const summary={
     createdAt:new Date().toISOString(),
     source,
     mode,
     expected:targetTotal,
     delivered:attemptDelivered.map(item=>item.name),
     ...(mode==='missing'&&previousDelivered.length?{previousDelivered}:{}),
     skipped:attemptSkippedItems.map(item=>({name:item.name,layout:item.layoutLabel,reason:item.reason})),
     failures:attemptImageFailures.map(item=>({name:item.name,error:item.error})),
    };
    const manifestName=mode==='missing'?'导出清单_补缺.json':'导出结果.json';
    const manifestBytes=new TextEncoder().encode(JSON.stringify(summary,null,2));
    const zipFileName=folderName+'.zip';

    if(native){
     emitProgress({
      phase:'writing',
      stageLabel:'写盘中',
      subphase:'writing_manifest',
      message:`正在写入导出清单（${manifestName}）…`,
      deliveryMode:'folder',
      total:targetTotal,
      completed:confirmedInAttempt,
      attemptIndex,
      savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
      attemptSavedCount:confirmedInAttempt,
      historicalSavedCount:deliveredKeys.size,
      failedCount:attemptImageFailures.length,
      imageFailedCount:attemptImageFailures.length,
      manifestFailedCount:manifestFailures.length,
      skippedCount:attemptSkippedItems.length,
      currentItem:{key:manifestName,configId:'',configName:manifestName,product:'',layout:'manifest',layoutLabel:'导出清单',fileName:manifestName},
      directory:native.directory||'',
      failures:snapshotFailures(),
      skippedItems:attemptSkippedItems,
     });
     const mReceipt=await native.append({name:manifestName,bytes:manifestBytes});
     if(!mReceipt?.ok){
      manifestFailures.push({
       key:manifestName,
       kind:'manifest',
       configId:'',
       configName:manifestName,
       layout:'manifest',
       layoutLabel:'导出清单',
       name:manifestName,
       error:mReceipt?.error||'导出清单未确认保存',
      });
     }
    }else if(zipFiles.length&&!cancelled){
     if(typeof capability.download!=='function')throw Error('当前环境不支持 ZIP 下载');
     emitProgress({
      phase:'writing',
      stageLabel:'ZIP 打包中',
      subphase:'packing_zip',
      message:`正在打包 ZIP（共 ${zipFiles.length} 张图片与导出清单）…`,
      deliveryMode:'zip',
      total:targetTotal,
      completed:confirmedInAttempt,
      attemptIndex,
      savedCount:hasPersistentReceipt?deliveredKeys.size+confirmedInAttempt:confirmedInAttempt,
      attemptSavedCount:confirmedInAttempt,
      historicalSavedCount:deliveredKeys.size,
      failedCount:attemptImageFailures.length,
      imageFailedCount:attemptImageFailures.length,
      manifestFailedCount:manifestFailures.length,
      skippedCount:attemptSkippedItems.length,
      currentItem:{key:zipFileName,configId:'',configName:zipFileName,product:'',layout:'zip',layoutLabel:'ZIP 压缩包',fileName:zipFileName},
      directory:'',
      failures:snapshotFailures(),
      skippedItems:attemptSkippedItems,
     });
     const archive=[...zipFiles,{name:manifestName,bytes:manifestBytes}].map(file=>({...file,name:folderName+'/'+file.name}));
     capability.download(makeZip(archive),zipFileName);
     zipDownloaded=true;
    }

    // 本次终态严格按本次实际选区与实际回执判定，严禁把原批次历史成功或未选历史失败混入本次终态。
    const attemptFailures=[...attemptImageFailures,...manifestFailures];
    const onlyManifestFailed=confirmedInAttempt===targetTotal&&attemptImageFailures.length===0&&manifestFailures.length>0;
    const attemptPhase=cancelled?'cancelled':
     attemptFailures.length===0&&confirmedInAttempt>=targetTotal?'completed':
     confirmedInAttempt>0?'partial':'failed';

    // 保存期持久回执仍按单调合并语义计算全批次状态；历史重导无 updateImageReceipt，不会执行此回写。
    const allItems=[...itemStates.values()];
    const cumulativeDelivered=allItems.filter(deliveredImageFile);
    const cumulativeFailed=allItems.filter(item=>item.state==='failed');
    const receiptPhase=cancelled?'cancelled':
     cumulativeFailed.length===0&&manifestFailures.length===0&&cumulativeDelivered.length+skippedItems.length>=allItems.length?'completed':
     cumulativeDelivered.length>0?'partial':'failed';
    const receiptDirectory=native?.directory||(zipDownloaded?'已发起 ZIP 下载':existingBatch?.directory||'');
    await emitReceipt(receiptPhase,receiptDirectory);

    // 仅当本次有实际写入目录的图片时才回报输出目录；全失败 0 张落盘不以目录冒充图片产出。
    const progressDirectory=native&&confirmedInAttempt>0?(native.directory||''):'';
    const finalStageLabel=attemptPhase==='completed'?(zipDownloaded?'已发起 ZIP 下载':'重导完成'):
     onlyManifestFailed?'图片已完成（清单写入失败）':
     attemptPhase==='partial'?(zipDownloaded?'部分完成（已发起 ZIP 下载）':'部分完成'):
     attemptPhase==='cancelled'?'已取消':'重导失败';

    const actionNoun=mode==='missing'?'补缺图片':'图片';
    const retryHint=hasPersistentReceipt?'可点击「仅补缺 / 重导失败项」':'可展开查看失败明细或重新点击「仅重新导出图片」';
    const statusText=attemptPhase==='completed'
     ?(zipDownloaded
      ?`${actionNoun}已完成 ${confirmedInAttempt}/${targetTotal} 张打包${attemptSkippedItems.length?`（跳过 ${attemptSkippedItems.length} 项）`:''}，并已发起浏览器 ZIP 下载。`
      :`${actionNoun}导出完成：本次写盘 ${confirmedInAttempt}/${targetTotal} 张${attemptSkippedItems.length?`（跳过 ${attemptSkippedItems.length} 项）`:''}${progressDirectory?` · ${progressDirectory}`:''}`)
     :onlyManifestFailed
     ?`图片已全部写盘（${confirmedInAttempt}/${targetTotal} 张），但导出清单（${manifestName}）写入失败：${manifestFailures[0]?.error||'清单未确认保存'}。`
     :attemptPhase==='partial'
     ?(zipDownloaded
      ?`已发起部分 ZIP 下载（${zipFileName}）：本次成功 ${confirmedInAttempt}/${targetTotal} 张，失败 ${attemptImageFailures.length} 项，${retryHint}。`
      :`${actionNoun}部分导出：本次写盘 ${confirmedInAttempt}/${targetTotal} 张，失败 ${attemptImageFailures.length} 项${manifestFailures.length?`（清单失败 ${manifestFailures.length} 项）`:''}，${retryHint}。`)
     :attemptPhase==='cancelled'
     ?`${actionNoun}导出已取消：本次已确认 ${confirmedInAttempt}/${targetTotal} 张，${retryHint}。`
     :`${actionNoun}导出失败：本次成功 ${confirmedInAttempt}/${targetTotal} 张，失败 ${attemptFailures.length} 项（${attemptFailures[0]?.error||'请展开查看错误详情'}）。`;

    const reportedSavedCount=hasPersistentReceipt?cumulativeDelivered.length:confirmedInAttempt;
    emitProgress({
     phase:attemptPhase,
     stageLabel:finalStageLabel,
     subphase:onlyManifestFailed?'manifest_failed':'done',
     message:statusText,
     deliveryMode,
     total:targetTotal,
     completed:confirmedInAttempt,
     attemptIndex,
     savedCount:reportedSavedCount,
     attemptSavedCount:confirmedInAttempt,
     historicalSavedCount:deliveredKeys.size,
     failedCount:attemptFailures.length,
     imageFailedCount:attemptImageFailures.length,
     manifestFailedCount:manifestFailures.length,
     skippedCount:attemptSkippedItems.length,
     zeroOutput:confirmedInAttempt===0&&!zipDownloaded,
     currentItem:null,
     directory:progressDirectory,
     zipDownloaded,
     zipFileName:zipDownloaded?zipFileName:'',
     failures:attemptFailures,
     skippedItems:attemptSkippedItems,
    });
    onStatus(statusText);
    return {
     batchId,
     phase:attemptPhase,
     subphase:onlyManifestFailed?'manifest_failed':'done',
     total:targetTotal,
     completed:confirmedInAttempt,
     savedCount:reportedSavedCount,
     attemptSavedCount:confirmedInAttempt,
     historicalSavedCount:deliveredKeys.size,
     failedCount:attemptFailures.length,
     imageFailedCount:attemptImageFailures.length,
     manifestFailedCount:manifestFailures.length,
     skippedCount:attemptSkippedItems.length,
     zeroOutput:confirmedInAttempt===0&&!zipDownloaded,
     directory:progressDirectory,
     zipDownloaded,
     zipFileName:zipDownloaded?zipFileName:'',
     failures:attemptFailures,
     skippedItems:attemptSkippedItems,
     source,
     mode,
    };
   }finally{
    if(openedHere)await native?.finish?.().catch(()=>{});
   }
   }catch(error){
    if(!terminalEmitted){
     const aborted=error?.name==='AbortError'||signal?.aborted===true;
     const reason=capability.errorText(error);
     emitProgress({
      phase:aborted?'cancelled':'failed',
      stageLabel:aborted?'已取消':'重导失败',
      subphase:aborted?'done':'error',
      message:aborted?'图片导出已取消。':reason,
      deliveryMode:lastProgressMeta.deliveryMode,
      total:lastProgressMeta.total,
      completed:lastProgressMeta.completed,
      savedCount:lastProgressMeta.savedCount,
      failedCount:lastProgressMeta.failedCount,
      skippedCount:lastProgressMeta.skippedCount,
      directory:lastProgressMeta.directory,
      zipDownloaded:false,
      failures:lastProgressMeta.failures,
      skippedItems:lastProgressMeta.skippedItems,
     });
    }
    throw error;
   }
  });
 }

 return Object.freeze({run});
}
