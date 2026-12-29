/** 全店按唯一 SPU 固定每批 30 链接分批导出模型、同目录失败仅重试执行器、真实回执登记与换图草稿衔接模块。 */
import {defaultPosterWidth,renderPoster} from './poster.js';
import {canOpenImageFolder,openImageFolderSession,saveImageFolder} from './folder-export.js';
import {buildExportManifest,buildExportManifestMeta,normalizeManifestRelativePath,sha256HexBytes} from './image-export-manifest.js';
import {imageConfigFilename,imageFolderName} from './image-export-order.js';
import {skuImageConfig} from './sku-image-mode.js';
import {applyShopPosterTemplateToConfig,normalizeShopPosterTemplate,resolveShopPosterDisplayName} from './shop-poster-template.js';
import {buildFrozenLinkPlan,createReplaceJob,TASK_SOURCES} from './detail-replace-model.js';
import {createReplaceStore} from './detail-replace-store.js';
import {makeZip} from './zip.js';

/** 固定分批硬规则：每批最多 30 个唯一 SPU 链接，同链接绝不拆跨两批，尾批不足 30 按实际数量归批。 */
export const BATCH_LINK_LIMIT=30;

const cleanText=v=>typeof v==='string'?v.trim():Number.isSafeInteger(v)?String(v):'';
const safeSegment=raw=>String(raw||'未命名链接').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').slice(0,72)||'未命名链接';

/** 规范化导出目录路径，用于跨轮次严格比对是否为同一导出目录（兼容 Windows 盘符大小写与斜杠差异）。 */
export function normalizeDirectoryPath(dir){
 const raw=cleanText(dir);
 if(!raw)return '';
 let normalized=raw.replace(/\\/g,'/').replace(/\/{2,}/g,(m,offset)=>offset===0?'//':'/');
 if(normalized.length>1&&!/^[a-zA-Z]:\/$/.test(normalized)){
  normalized=normalized.replace(/\/+$/,'');
 }
 if(/^[a-zA-Z]:/.test(normalized)||normalized.startsWith('//')){
  return normalized.toLowerCase();
 }
 return normalized;
}

/** 严格判断两个目录路径是否指向同一导出目录。 */
export function sameDirectoryPath(a,b){
 const na=normalizeDirectoryPath(a),nb=normalizeDirectoryPath(b);
 return Boolean(na&&nb&&na===nb);
}

/**
 * 识别原生 export_session.rs（如第 24/34/41 行）或桌面桥接返回的会话令牌失效错误；
 * 严格区分普通文件写入错误、磁盘权限错误与目录不一致阻断，绝不误判。
 */
export function isExpiredExportSessionError(errorOrReceipt){
 if(!errorOrReceipt)return false;
 if(typeof errorOrReceipt==='object'){
  if(errorOrReceipt.sessionExpired===true||errorOrReceipt.code==='EXPORT_SESSION_EXPIRED')return true;
 }
 const message=typeof errorOrReceipt==='string'
  ? errorOrReceipt
  : cleanText(errorOrReceipt?.error||errorOrReceipt?.message||'');
 if(!message)return false;
 if(/导出会话已结束|导出会话不存在|导出会话已失效|缺少导出会话|会话已失效|会话已结束|会话不存在/.test(message)){
  return true;
 }
 return /\bexport[\s_-]*session\b.*\b(expired|ended|closed|not\s+found|invalid(?:ated)?)\b/i.test(message)
  || /\bsession\b.*\b(expired|ended|invalidated)\b/i.test(message);
}

/** 判断真实落盘路径是否与请求路径匹配（支持原生 export_session.rs 避让重名追加 `_2`～`_1000` 后缀）。 */
function matchesRequestedOrSuffixed(actualRel,requestedRel){
 const actual=normalizeManifestRelativePath(actualRel);
 const requested=normalizeManifestRelativePath(requestedRel);
 if(!actual||!requested)return false;
 if(actual.toLowerCase()===requested.toLowerCase())return true;
 const splitPath=p=>{
  const idx=p.lastIndexOf('/');
  const dir=idx>=0?p.slice(0,idx):'';
  const leaf=idx>=0?p.slice(idx+1):p;
  const dot=leaf.lastIndexOf('.');
  const stem=dot>=0?leaf.slice(0,dot):leaf;
  const ext=dot>=0?leaf.slice(dot):'';
  return {dir,stem,ext};
 };
 const a=splitPath(actual),r=splitPath(requested);
 if(a.dir.toLowerCase()!==r.dir.toLowerCase())return false;
 if(a.ext.toLowerCase()!==r.ext.toLowerCase())return false;
 const prefix=`${r.stem.toLowerCase()}_`;
 const actualStemLower=a.stem.toLowerCase();
 if(!actualStemLower.startsWith(prefix))return false;
 const suffix=actualStemLower.slice(prefix.length);
 return /^[1-9]\d{0,3}$/.test(suffix);
}

/**
 * 严格校验单文件写入回执并解析真实落盘相对路径（例如重名避让后实际写入的 `*_2.png`）。
 * 严禁忽略 `ok: false` 或缺少有效文件确认的回执。
 */
export function extractWrittenRelativePath(receipt,requestedName,previousFiles=[]){
 if(!receipt||receipt.ok!==true){
  throw Error(receipt?.error||`文件落盘未确认：${requestedName}`);
 }
 const explicitPath=cleanText(receipt.savedPath||receipt.actualName||receipt.writtenName||'');
 if(explicitPath){
  const norm=normalizeManifestRelativePath(explicitPath);
  if(norm&&matchesRequestedOrSuffixed(norm,requestedName))return norm;
 }
 if(!Array.isArray(receipt.files)||receipt.files.length===0){
  throw Error(`写入回执缺少已落盘文件确认：${requestedName}`);
 }
 const normalizedList=receipt.files.map(normalizeManifestRelativePath).filter(Boolean);
 const prevCount=Array.isArray(previousFiles)?previousFiles.length:0;

 // 1. 优先取本次新增到原生累积 `session.saved` 列表末尾的真实路径（export_session.rs 标准契约）。
 if(normalizedList.length>prevCount){
  const added=normalizedList.slice(prevCount);
  for(let i=added.length-1;i>=0;i--){
   if(matchesRequestedOrSuffixed(added[i],requestedName))return added[i];
  }
 }
 // 2. 兼容单文件回执仅返回 `[actualName]` 的实现。
 if(normalizedList.length===1&&matchesRequestedOrSuffixed(normalizedList[0],requestedName)){
  return normalizedList[0];
 }
 // 3. 在整个返回数组中倒序查找匹配本请求路径（含 `_2` 重名后缀）的已确认条目。
 for(let i=normalizedList.length-1;i>=0;i--){
  if(matchesRequestedOrSuffixed(normalizedList[i],requestedName))return normalizedList[i];
 }
 throw Error(`写入回执未确认目标文件落盘：${requestedName}`);
}

/** 筛选当前店铺真实在用可导出配置（排除回收站、已归档、纯未发布草稿与主机模板）。 */
export function isShopExportableConfig(config,shopId=null){
 if(!config||typeof config!=='object')return false;
 if(shopId&&config.shopId!==shopId)return false;
 if(config.deletedAt||config.archived||config.productDraft||config.emptyLinkDraft||config.isTemplate||config.productCategory==='主机模板')return false;
 return true;
}

/**
 * 按唯一 SPU 归组并按固定每批 30 链接分批：
 * - 同一唯一 SPU 下的全部配置与图片归属同一链接组，绝不拆跨两批；
 * - 暂未填 SPU 的链接按唯一 productId 归为独立一组，标记 `missingSpu: true`（仅支持本地导出，暂不可直接衔接换图）；
 * - 严格保持工作台原有链接顺序，组内配置按编号稳定排序。
 */
export function buildShopBatchExportPlan(configs,{shopId=null,batchLimit=BATCH_LINK_LIMIT,skuMode=null}={}){
 const limit=Number.isSafeInteger(batchLimit)&&batchLimit>0?batchLimit:BATCH_LINK_LIMIT;
 const active=(Array.isArray(configs)?configs:[]).filter(c=>isShopExportableConfig(c,shopId));
 const groupMap=new Map();

 for(const config of active){
  const spu=cleanText(config.spu);
  const productId=cleanText(config.productId)||cleanText(config.id);
  const groupKey=spu?`spu:${spu}`:`pid:${productId}`;
  let group=groupMap.get(groupKey);
  if(!group){
   group={
    groupKey,
    shopId:cleanText(config.shopId)||cleanText(shopId),
    spu,
    missingSpu:!spu,
    productId,
    productIds:[],
    productName:cleanText(config.product)||'未命名链接',
    configs:[],
    handoffEligible:Boolean(spu),
    handoffNote:spu?'':'未填 SPU，暂不可直接衔接换图，仅支持本地导出'
   };
   groupMap.set(groupKey,group);
  }
  if(productId&&!group.productIds.includes(productId))group.productIds.push(productId);
  if(!group.productName&&cleanText(config.product))group.productName=cleanText(config.product);
  group.configs.push(config);
 }

 // 组内配置按「配置N」编号稳定排序（即使重复 SPU 来自不同内部链接键也统一排顺），并为每个链接组分配不冲突的导出文件夹基础名。
 const configNumber=c=>/^配置\s*(\d+)(?:\D|$)/.exec(c?.name||'')?.[1];
 const sortGroupConfigs=list=>list.map((c,i)=>({c,i})).sort((a,b)=>{
  const x=configNumber(a.c),y=configNumber(b.c);
  if(x!==undefined&&y!==undefined)return Number(x)-Number(y)||a.i-b.i;
  if(x!==undefined||y!==undefined)return x!==undefined?-1:1;
  return a.i-b.i;
 }).map(v=>v.c);
 const usedFolders=new Set();
 const links=[...groupMap.values()].map(group=>{
  const ordered=sortGroupConfigs(group.configs);
  const baseTitle=group.spu?`${safeSegment(group.productName)}_${group.spu}`:safeSegment(group.productName);
  let folderBase=baseTitle.slice(0,80);
  let seq=1;
  while(usedFolders.has(folderBase.toLowerCase())){
   folderBase=`${baseTitle.slice(0,72)}_${++seq}`;
  }
  usedFolders.add(folderBase.toLowerCase());
  const configCount=ordered.length;
  return {
   ...group,
   configs:ordered,
   folderBase,
   configCount,
   imageCount:configCount*2
  };
 });

 const batches=[];
 for(let start=0;start<links.length;start+=limit){
  const slice=links.slice(start,start+limit);
  const batchIndex=batches.length+1;
  const configCount=slice.reduce((sum,l)=>sum+l.configCount,0);
  const imageCount=slice.reduce((sum,l)=>sum+l.imageCount,0);
  const firstSpu=slice.find(l=>l.spu)?.spu||'';
  const lastSpu=[...slice].reverse().find(l=>l.spu)?.spu||'';
  const isFullBatch=slice.length===limit;
  const isTailBatch=start+limit>=links.length&&slice.length<limit;
  batches.push({
   batchIndex,
   batchKey:`batch-${batchIndex}`,
   batchLabel:`第 ${batchIndex} 批`,
   links:slice,
   linkCount:slice.length,
   configCount,
   imageCount,
   isFullBatch,
   isTailBatch,
   spuRangeLabel:firstSpu&&lastSpu&&firstSpu!==lastSpu?`SPU ${firstSpu} ～ ${lastSpu}`:firstSpu?`SPU ${firstSpu}`:`共 ${slice.length} 个链接`
  });
 }

 const totalConfigs=links.reduce((sum,l)=>sum+l.configCount,0);
 return {
  shopId:cleanText(shopId)||(links[0]?.shopId||''),
  batchLimit:limit,
  skuMode,
  totalLinks:links.length,
  totalConfigs,
  totalImages:totalConfigs*2,
  totalBatches:batches.length,
  missingSpuLinks:links.filter(l=>l.missingSpu).length,
  links,
  batches
 };
}

/** 将 Canvas 转为 PNG 字节，兼容浏览器 canvas.toBlob 与测试桩对象。 */
async function canvasToPngBytes(canvas){
 if(canvas instanceof Uint8Array)return canvas;
 if(canvas?.pngBytes instanceof Uint8Array)return canvas.pngBytes;
 if(typeof canvas?.toBlob==='function'){
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  if(!blob)throw Error('PNG 编码失败');
  return new Uint8Array(await blob.arrayBuffer());
 }
 throw Error('当前渲染结果不支持 PNG 输出');
}

/** 构造导出相对路径（严格 <= 3 段，完全兼容原生桌面 export_session.rs 路径深度约束）。 */
function batchRelativePath(batchIndex,folderBase,layout,fileName){
 return `第${batchIndex}批/${imageFolderName(folderBase,layout)}/${fileName}`;
}

/**
 * 创建全店按链接分批导出状态机与真实落盘执行器：
 * - 逐批逐套渲染清单图与 SKU 图并真实落盘（原生目录会话优先，浏览器回退 ZIP 下载）；
 * - 保留当前导出目录会话句柄直至整批全部完成或用户关闭弹窗，失败重试默认直接写回同一导出目录；
 * - 若运行环境必须重新经选择器确认目录，严格校验所选目录与原任务目录一致，选错目录直接报错阻断且不覆盖原目录、不写残缺文件；
 * - 严格校验图片与清单写入回执，以回执返回的真实落盘文件名（含原生避让重名 `*_2.png`）登记清单与草稿；
 * - 清单写入失败时批次与任务绝不标为完成、阻断换图草稿，并允许通过「仅重试失败项」补写清单且绝不重跑已成功配置。
 */
export function createShopBatchExportRunner(plan,{
 shopId,
 shopName='',
 shopShortName='',
 shopSettings={},
 serviceText,
 width=0,
 reuseSession=true,
 loadConfigDetails=null,
 projectConfig=null,
 renderImage=renderPoster,
 openFolder=canOpenImageFolder()?openImageFolderSession:null,
 saveFolder=saveImageFolder,
 download=null,
 onProgress=()=>{}
}={}){
 const effectiveShopId=cleanText(shopId)||plan.shopId||'intel';
 const hasSavedTemplate=Boolean(shopSettings?.posterTemplate&&typeof shopSettings.posterTemplate==='object');
 const resolvedTpl=normalizeShopPosterTemplate(effectiveShopId,shopSettings?.posterTemplate);
 const effectiveSkuMode=plan.skuMode||(hasSavedTemplate?resolvedTpl.skuMode:null)||'padded';
 const displayName=resolveShopPosterDisplayName(effectiveShopId,shopSettings);

 const items=[];
 const batchManifestState=new Map();
 for(const batch of plan.batches||[]){
  batchManifestState.set(batch.batchIndex,{
   status:'pending',
   requestedPath:'',
   actualPath:'',
   error:'',
   attempts:0,
   manifest:null,
   directory:''
  });
  for(const link of batch.links){
   link.configs.forEach((config,indexInLink)=>{
    const baseFile=imageConfigFilename(config,indexInLink);
    items.push({
     itemKey:`${batch.batchIndex}:${link.groupKey}:${config.id}`,
     batchIndex:batch.batchIndex,
     batchKey:batch.batchKey,
     groupKey:link.groupKey,
     spu:link.spu,
     missingSpu:link.missingSpu,
     handoffEligible:link.handoffEligible,
     handoffNote:link.handoffNote,
     productId:link.productId,
     productName:link.productName,
     folderBase:link.folderBase,
     configId:config.id,
     configName:cleanText(config.name)||`配置${indexInLink+1}`,
     version:cleanText(config.version),
     shortName:cleanText(config.shortName),
     skuId:cleanText(config.skuId),
     indexInLink,
     detailPath:batchRelativePath(batch.batchIndex,link.folderBase,'long',baseFile),
     skuPath:batchRelativePath(batch.batchIndex,link.folderBase,'square',baseFile),
     config,
     status:'pending',
     error:'',
     attempts:0,
     files:{detail:null,sku:null}
    });
   });
  }
 }

 let running=false;
 let paused=false;
 let pauseRequested=false;
 let attemptRound=0;
 let directory='';
 let cancelled=false;
 let lastError='';
 let activeSession=null;
 let activeSessionFiles=[];

 /** 释放并结束当前持有的原生目录会话句柄。 */
 async function closeActiveSession({verifyOk=false}={}){
  const sess=activeSession;
  activeSession=null;
  activeSessionFiles=[];
  if(!sess||typeof sess.finish!=='function')return null;
  const done=await sess.finish();
  if(verifyOk&&done&&done.ok===false){
   throw Error(done.error||'导出目录会话结束未确认成功');
  }
  return done;
 }

 /** 检查文件记录是否真实落在当前任务主导出目录。 */
 function fileMatchesExportDir(fileRecord){
  if(!fileRecord||!fileRecord.name)return false;
  if(!directory)return true;
  if(!fileRecord.directory)return true;
  return sameDirectoryPath(fileRecord.directory,directory);
 }

 /** 读取当前完整进度快照（供界面与测试实时断言）。 */
 function getSnapshot(){
  const doneConfigs=items.filter(it=>it.status==='done').length;
  const failedConfigs=items.filter(it=>it.status==='failed').length;
  const pendingConfigs=items.filter(it=>it.status==='pending').length;
  const runningConfigs=items.filter(it=>it.status==='running').length;
  const totalConfigs=items.length;
  const totalImages=totalConfigs*2;
  const doneImages=doneConfigs*2;
  const percent=totalConfigs?Math.round(doneConfigs/totalConfigs*100):100;

  const failedManifests=[];
  const batches=(plan.batches||[]).map(batch=>{
   const bItems=items.filter(it=>it.batchIndex===batch.batchIndex);
   const bDone=bItems.filter(it=>it.status==='done').length;
   const bFailed=bItems.filter(it=>it.status==='failed').length;
   const bPending=bItems.filter(it=>it.status==='pending').length;
   const bRunning=bItems.filter(it=>it.status==='running').length;
   const mState=batchManifestState.get(batch.batchIndex)||{
    status:'pending',requestedPath:'',actualPath:'',error:'',attempts:0,manifest:null,directory:''
   };
   const manifestSaved=mState.status==='saved';
   const manifestFailed=mState.status==='failed';
   if(manifestFailed){
    failedManifests.push({
     batchIndex:batch.batchIndex,
     batchLabel:batch.batchLabel,
     path:mState.requestedPath,
     error:mState.error,
     attempts:mState.attempts
    });
   }

   let batchStatus='pending';
   if(bRunning>0)batchStatus='running';
   else if(bDone===bItems.length&&bItems.length>0&&manifestSaved)batchStatus='done';
   else if((bFailed>0||manifestFailed)&&bPending===0)batchStatus='partial';
   else if(bDone>0||bFailed>0||manifestFailed)batchStatus='paused';

   const linkSummaries=batch.links.map(link=>{
    const lItems=bItems.filter(it=>it.groupKey===link.groupKey);
    const lDoneItems=lItems.filter(it=>it.status==='done');
    const lDone=lDoneItems.length;
    const lFailed=lItems.filter(it=>it.status==='failed').length;
    const allInCurrentDir=lDoneItems.every(it=>fileMatchesExportDir(it.files?.detail)&&fileMatchesExportDir(it.files?.sku));
    return {
     ...link,
     batchIndex:batch.batchIndex,
     batchLabel:batch.batchLabel,
     doneConfigs:lDone,
     failedConfigs:lFailed,
     doneImages:lDone*2,
     // 仅当本批导出清单确认落盘且全部成功文件与导出目录一致时，才放行衔接换图草稿。
     readyForHandoff:Boolean(link.handoffEligible&&lDone>0&&manifestSaved&&!manifestFailed&&allInCurrentDir),
     items:lItems.map(it=>({
      itemKey:it.itemKey,
      configId:it.configId,
      configName:it.configName,
      version:it.version,
      shortName:it.shortName,
      skuId:it.skuId,
      status:it.status,
      error:it.error,
      attempts:it.attempts,
      files:it.files
     }))
    };
   });

   return {
    ...batch,
    status:batchStatus,
    doneConfigs:bDone,
    failedConfigs:bFailed,
    pendingConfigs:bPending,
    doneImages:bDone*2,
    failedItems:bItems.filter(it=>it.status==='failed'),
    manifestSaved,
    manifestFailed,
    manifestPath:mState.actualPath||mState.requestedPath,
    manifestError:mState.error,
    manifestAttempts:mState.attempts,
    manifest:mState.manifest,
    links:linkSummaries
   };
  });

  const failedItems=items.filter(it=>it.status==='failed').map(it=>({
   itemKey:it.itemKey,
   batchIndex:it.batchIndex,
   groupKey:it.groupKey,
   spu:it.spu,
   productId:it.productId,
   productName:it.productName,
   configId:it.configId,
   configName:it.configName,
   version:it.version,
   shortName:it.shortName,
   error:it.error,
   attempts:it.attempts
  }));

  const failedManifestCount=failedManifests.length;
  const totalFailedCount=failedConfigs+failedManifestCount;
  const allBatchesManifestSaved=batches.length>0&&batches.every(b=>b.manifestSaved);
  const completed=totalConfigs>0&&doneConfigs===totalConfigs&&totalFailedCount===0&&allBatchesManifestSaved;

  return {
   shopId:effectiveShopId,
   shopName:shopName||displayName,
   displayName,
   skuMode:effectiveSkuMode,
   batchLimit:plan.batchLimit,
   totalLinks:plan.totalLinks,
   totalBatches:plan.totalBatches,
   totalConfigs,
   totalImages,
   doneConfigs,
   doneImages,
   failedConfigs,
   failedManifestCount,
   failedCount:totalFailedCount,
   pendingConfigs,
   runningConfigs,
   percent,
   running,
   paused,
   cancelled,
   completed,
   attemptRound,
   directory,
   exportDir:directory,
   lastError,
   canRetryFailed:!running&&totalFailedCount>0,
   canResume:!running&&paused&&pendingConfigs>0,
   batches,
   failedItems,
   failedManifests
  };
 }

 function emit(){
  try{onProgress(getSnapshot());}catch{/* 界面关闭后不阻断收尾 */}
 }

 /**
  * 将单套配置投影为真实可渲染副本：
  * - 与普通单图/批量出图完全一致，严禁替换旧配置单独保存的服务承诺（`overrideServiceText: false`）；
  * - 若店铺未保存默认图片样式，保持旧配置原有主题、配色、SKU 样式与单独服务承诺不变。
  */
 function buildRenderableConfig(rawConfig){
  const base=projectConfig?projectConfig(rawConfig):rawConfig;
  const styled=applyShopPosterTemplateToConfig(base,shopSettings,{
   serviceText,
   overrideServiceText:false,
   skuMode:hasSavedTemplate?effectiveSkuMode:null
  });
  return styled;
 }

 /** 获取或复用本任务的原生目录会话；若需重新选择目录，严格校验所选目录必须与原任务 directory 一致。 */
 async function acquireFolderSession(folderRootName){
  if(!openFolder)return {session:null,cancelled:false};
  // 优先直接复用未结束的原目录会话，失败重试与暂停继续均直接写回原导出目录，无需重选。
  if(reuseSession&&activeSession){
   return {session:activeSession,cancelled:false};
  }
  const candidate=await openFolder(folderRootName,{direct:true});
  if(candidate?.cancelled){
   return {session:null,cancelled:true};
  }
  const candidateDir=cleanText(candidate?.directory||'');
  // 若原任务已确定导出目录，重新选择时必须严格匹配原目录；异目录立即关闭新会话并阻断重试，绝不覆盖原目录或写残缺文件。
  if(directory&&candidateDir&&!sameDirectoryPath(candidateDir,directory)){
   if(typeof candidate?.finish==='function'){
    await candidate.finish().catch(()=>{});
   }
   throw Object.assign(
    Error(`重试必须选择原导出目录（${directory}），当前所选目录（${candidateDir}）与原目录不一致已阻断；如需更换目录请重新发起全店导出。`),
    {isDirectoryMismatch:true,abortRound:true}
   );
  }
  if(!directory&&candidateDir){
   directory=candidateDir;
  }
  activeSession=candidate;
  activeSessionFiles=[];
  return {session:activeSession,cancelled:false};
 }

 /** 通过原生目录会话写入单个文件并严格校验回执与真实落盘路径（含重名避让 `_2`）。 */
 async function appendVerifiedFile(session,requestedName,bytes){
  const prevFiles=[...activeSessionFiles];
  const receipt=await session.append({name:requestedName,bytes});
  if(!receipt||receipt.ok!==true){
   const err=Error(receipt?.error||`文件落盘未确认：${requestedName}`);
   if(isExpiredExportSessionError(receipt))err.sessionExpired=true;
   throw err;
  }
  const actualPath=extractWrittenRelativePath(receipt,requestedName,prevFiles);
  const receiptDir=cleanText(receipt?.directory||session.directory||directory);
  if(directory&&receiptDir&&!sameDirectoryPath(receiptDir,directory)){
   throw Error(`落盘回执目录（${receiptDir}）与原导出目录（${directory}）不一致`);
  }
  if(!directory&&receiptDir)directory=receiptDir;
  if(Array.isArray(receipt?.files)){
   activeSessionFiles=receipt.files.map(normalizeManifestRelativePath).filter(Boolean);
  }else{
   activeSessionFiles=[...prevFiles,actualPath];
  }
  return {actualPath,directory:receiptDir||directory,receipt};
 }

 /** 执行指定模式：'unfinished' 仅跑未完成项，'failed' 仅重试失败配置与失败清单（绝不重跑已成功配置）。 */
 async function execute(mode='unfinished'){
  if(running)return getSnapshot();
  const targetItems=items.filter(it=>mode==='failed'?it.status==='failed':it.status==='pending');
  const failedManifestBatches=mode==='failed'
   ? (plan.batches||[]).map(b=>b.batchIndex).filter(idx=>batchManifestState.get(idx)?.status==='failed')
   : [];
  if(!targetItems.length&&!failedManifestBatches.length)return getSnapshot();

  running=true;
  paused=false;
  pauseRequested=false;
  cancelled=false;
  lastError='';
  attemptRound++;
  emit();

  const folderRootName=`${safeSegment(shopShortName||displayName)}_全店分批导出_${new Date().toISOString().replace(/[:.]/g,'-').slice(0,19)}`;
  const fallbackZipFiles=[];
  const fallbackBatchIndexes=new Set();
  const fallbackItemMeta=new Map();

  let session=null;
  let sessionRecoveryAttempts=0;

  /**
   * 写入单个文件并处理原生会话令牌失效恢复：
   * - 命中失效令牌立即清空 activeSession，防止死复用失效句柄；
   * - 本轮 execute 最多自动触发 1 次目录选择器重选原目录：
   *   - 同目录：立即以新会话重放当前文件/清单写入；
   *   - 异目录：由 acquireFolderSession 强阻断并中止本轮，零写入新目录、原目录不变；
   *   - 取消：标记 cancelled 并中止本轮，保持失败项可重试；
   * - 新会话若再次失效则不再循环，清空句柄并中止本轮报错。
   */
  async function writeFileWithSessionRecovery(requestedName,bytes){
   try{
    return await appendVerifiedFile(session,requestedName,bytes);
   }catch(error){
    if(!isExpiredExportSessionError(error))throw error;
    // 失效句柄必须立刻废弃，绝不再复用
    activeSession=null;
    activeSessionFiles=[];
    session=null;
    if(sessionRecoveryAttempts>=1||!openFolder){
     throw Object.assign(error,{abortRound:true,sessionExpired:true});
    }
    sessionRecoveryAttempts++;
    const acquired=await acquireFolderSession(folderRootName);
    if(acquired.cancelled){
     cancelled=true;
     throw Object.assign(Error('已取消重新选择导出目录，请重新点击重试并选择原导出目录。'),{
      isSessionRecoveryCancel:true,
      abortRound:true
     });
    }
    session=acquired.session;
    try{
     return await appendVerifiedFile(session,requestedName,bytes);
    }catch(secondError){
     if(isExpiredExportSessionError(secondError)){
      activeSession=null;
      activeSessionFiles=[];
      session=null;
      throw Object.assign(secondError,{abortRound:true,sessionExpired:true});
     }
     throw secondError;
    }
   }
  }

  try{
   if(openFolder){
    try{
     const acquired=await acquireFolderSession(folderRootName);
     if(acquired.cancelled){
      cancelled=true;
      running=false;
      return getSnapshot();
     }
     session=acquired.session;
    }catch(error){
     lastError=error?.message||String(error);
     throw error;
    }
   }

   // 合并需要处理的批次：包含待运行/待重试配置所在批次 + 仅清单写入失败的批次。
   const byBatch=new Map();
   for(const idx of failedManifestBatches){
    if(!byBatch.has(idx))byBatch.set(idx,[]);
   }
   for(const item of targetItems){
    if(!byBatch.has(item.batchIndex))byBatch.set(item.batchIndex,[]);
    byBatch.get(item.batchIndex).push(item);
   }
   const orderedBatches=[...byBatch.entries()].sort((a,b)=>a[0]-b[0]);

   for(const [batchIndex,batchItems] of orderedBatches){
    if(pauseRequested){paused=true;break;}
    if(batchItems.length&&typeof loadConfigDetails==='function'){
     const loadedMap=await loadConfigDetails(batchItems.map(it=>it.configId));
     if(loadedMap instanceof Map){
      for(const it of batchItems){
       if(loadedMap.has(it.configId))it.config=loadedMap.get(it.configId);
      }
     }
    }

    for(const item of batchItems){
     if(pauseRequested){paused=true;break;}
     // 二次防线：已成功项绝不重复渲染或覆写。
     if(item.status==='done')continue;
     item.status='running';
     item.error='';
     item.attempts++;
     emit();

     try{
      const prepared=buildRenderableConfig(item.config);
      const detailCfg={...structuredClone(prepared),layout:'long'};
      const skuCfg={...skuImageConfig(prepared,hasSavedTemplate?effectiveSkuMode:null),layout:'square'};

      // 1. 渲染清单图（long）
      const detailWidth=width||defaultPosterWidth(detailCfg);
      const detailRes=await renderImage(detailCfg,detailWidth);
      let detailBytes,detailW=0,detailH=0;
      try{
       if(detailRes?.overflow)throw Error('清单图内容超出画布范围');
       detailW=detailRes?.canvas?.width||detailWidth;
       detailH=detailRes?.canvas?.height||0;
       detailBytes=await canvasToPngBytes(detailRes.canvas);
      }finally{
       if(detailRes?.canvas&&'width' in detailRes.canvas){detailRes.canvas.width=0;detailRes.canvas.height=0;}
      }
      const detailSha=await sha256HexBytes(detailBytes);

      // 2. 渲染 SKU 图（square）
      const skuWidth=width||defaultPosterWidth(skuCfg);
      const skuRes=await renderImage(skuCfg,skuWidth);
      let skuBytes,skuW=0,skuH=0;
      try{
       if(skuRes?.overflow)throw Error('SKU 图内容超出画布范围');
       skuW=skuRes?.canvas?.width||skuWidth;
       skuH=skuRes?.canvas?.height||skuWidth;
       skuBytes=await canvasToPngBytes(skuRes.canvas);
      }finally{
       if(skuRes?.canvas&&'width' in skuRes.canvas){skuRes.canvas.width=0;skuRes.canvas.height=0;}
      }
      const skuSha=await sha256HexBytes(skuBytes);

      const reportBase={shopId:effectiveShopId,shop:shopName||displayName,source:'全店按链接分批导出',skuMode:effectiveSkuMode,batchIndex};

      // 3. 落盘并严格以回执返回的真实路径（含原生避让重名 `*_2.png`）构建清单条目与已导出记录。
      let actualDetailPath=item.detailPath;
      let actualSkuPath=item.skuPath;
      let writtenDir=directory;
      if(session){
       const w1=await writeFileWithSessionRecovery(item.detailPath,detailBytes);
       actualDetailPath=w1.actualPath;
       writtenDir=w1.directory||writtenDir;
       const w2=await writeFileWithSessionRecovery(item.skuPath,skuBytes);
       actualSkuPath=w2.actualPath;
       writtenDir=w2.directory||writtenDir;
      }else{
       fallbackZipFiles.push({name:item.detailPath,bytes:detailBytes},{name:item.skuPath,bytes:skuBytes});
       fallbackBatchIndexes.add(batchIndex);
       fallbackItemMeta.set(item.itemKey,{detailCfg,skuCfg,detailSha,skuSha,detailW,detailH,skuW,skuH,detailBytesLen:detailBytes.byteLength,skuBytesLen:skuBytes.byteLength,reportBase});
      }

      const detailMeta=buildExportManifestMeta({name:actualDetailPath,config:detailCfg},{report:reportBase,sha256:detailSha,width:detailW,height:detailH,bytes:detailBytes.byteLength});
      const skuMeta=buildExportManifestMeta({name:actualSkuPath,config:skuCfg},{report:reportBase,sha256:skuSha,width:skuW,height:skuH,bytes:skuBytes.byteLength});

      item.files={
       detail:{name:actualDetailPath,directory:writtenDir,sha256:detailSha,width:detailW,height:detailH,bytes:detailBytes.byteLength,manifestMeta:detailMeta},
       sku:{name:actualSkuPath,directory:writtenDir,sha256:skuSha,width:skuW,height:skuH,bytes:skuBytes.byteLength,manifestMeta:skuMeta}
      };
      item.status='done';
      item.error='';
     }catch(error){
      item.status='failed';
      item.error=error?.message||String(error)||'导出失败';
      // 失效令牌恢复中遇到异目录阻断、用户取消或新会话再次失效时，立即中止本轮并上抛（不继续写残缺清单）。
      if(error?.abortRound){
       if(error.isSessionRecoveryCancel){
        running=false;
        return getSnapshot();
       }
       lastError=item.error;
       emit();
       throw error;
      }
     }
     emit();
    }

    // 4. 为当前触及的批次写出真实导出清单 JSON（仅收录当前导出目录中真实已落盘的成功条目，绝不混入失败项或异目录项）。
    const allBatchItems=items.filter(it=>it.batchIndex===batchIndex);
    const deliveredFiles=allBatchItems
     .filter(it=>it.status==='done'&&fileMatchesExportDir(it.files?.detail)&&fileMatchesExportDir(it.files?.sku))
     .flatMap(it=>[
      it.files.detail?{name:it.files.detail.name,manifestMeta:it.files.detail.manifestMeta}:null,
      it.files.sku?{name:it.files.sku.name,manifestMeta:it.files.sku.manifestMeta}:null
     ].filter(Boolean));
    const failedList=allBatchItems
     .filter(it=>it.status==='failed')
     .map(it=>({name:it.detailPath,error:it.error}));
    const manifest=buildExportManifest({
     report:{
      shopId:effectiveShopId,
      shop:shopName||displayName,
      source:'全店按链接分批导出',
      batchIndex,
      batchLimit:plan.batchLimit,
      skuMode:effectiveSkuMode,
      attemptRound
     },
     deliveredItems:deliveredFiles,
     failedItems:failedList
    });
    const mPrev=batchManifestState.get(batchIndex);
    const nextManifestAttempts=(mPrev?.attempts||0)+1;
    const manifestPath=`第${batchIndex}批/${nextManifestAttempts===1?'导出清单.json':`导出清单_重试${nextManifestAttempts-1}.json`}`;
    const manifestBytes=new TextEncoder().encode(JSON.stringify(manifest,null,2));

    if(session){
     try{
      const writtenManifest=await writeFileWithSessionRecovery(manifestPath,manifestBytes);
      batchManifestState.set(batchIndex,{
       status:'saved',
       requestedPath:manifestPath,
       actualPath:writtenManifest.actualPath,
       error:'',
       attempts:nextManifestAttempts,
       manifest,
       directory:writtenManifest.directory||directory
      });
     }catch(error){
      const errMsg=error?.message||String(error)||'导出清单写入失败';
      batchManifestState.set(batchIndex,{
       status:'failed',
       requestedPath:manifestPath,
       actualPath:'',
       error:errMsg,
       attempts:nextManifestAttempts,
       manifest:null,
       directory:''
      });
      if(error?.isSessionRecoveryCancel){
       running=false;
       return getSnapshot();
      }
      lastError=error?.isDirectoryMismatch?errMsg:`第 ${batchIndex} 批导出清单写入失败：${errMsg}`;
      if(error?.abortRound){
       throw error;
      }
     }
    }else if(deliveredFiles.length){
     fallbackZipFiles.push({name:manifestPath,bytes:manifestBytes});
     fallbackBatchIndexes.add(batchIndex);
     batchManifestState.set(batchIndex,{
      status:'pending',
      requestedPath:manifestPath,
      actualPath:'',
      error:'',
      attempts:nextManifestAttempts,
      manifest,
      directory:''
     });
    }
   }

   // 无原生目录会话时，走 saveFolder 或浏览器 ZIP 下载，并严格核验落盘回执。
   if(!session&&fallbackZipFiles.length){
    let saved=null;
    if(typeof saveFolder==='function'){
     saved=await saveFolder(fallbackZipFiles,folderRootName);
    }
    if(saved?.cancelled){
     cancelled=true;
     for(const itemKey of fallbackItemMeta.keys()){
      const it=items.find(row=>row.itemKey===itemKey);
      if(it&&it.status==='done'){it.status='failed';it.error='已取消目录保存';}
     }
     for(const bIdx of fallbackBatchIndexes){
      const cur=batchManifestState.get(bIdx);
      if(cur)batchManifestState.set(bIdx,{...cur,status:'failed',error:'已取消目录保存',manifest:null});
     }
    }else if(saved){
     if(saved.ok!==true||!Array.isArray(saved.files)){
      const errMsg=saved.error||'导出目录未确认保存成功';
      lastError=errMsg;
      for(const itemKey of fallbackItemMeta.keys()){
       const it=items.find(row=>row.itemKey===itemKey);
       if(it){it.status='failed';it.error=errMsg;}
      }
      for(const bIdx of fallbackBatchIndexes){
       const cur=batchManifestState.get(bIdx);
       if(cur)batchManifestState.set(bIdx,{...cur,status:'failed',error:errMsg,manifest:null});
      }
     }else{
      const savedDir=cleanText(saved.directory||'');
      if(directory&&savedDir&&!sameDirectoryPath(savedDir,directory)){
       throw Error(`重试必须选择原导出目录（${directory}），当前所选目录（${savedDir}）不一致已阻断`);
      }
      if(!directory&&savedDir)directory=savedDir;
      // 逐条核对真实回执文件名（含重名后缀）
      for(const [itemKey,meta] of fallbackItemMeta.entries()){
       const it=items.find(row=>row.itemKey===itemKey);
       if(!it)continue;
       try{
        const actualDetail=extractWrittenRelativePath({ok:true,files:saved.files},it.detailPath,[]);
        const actualSku=extractWrittenRelativePath({ok:true,files:saved.files},it.skuPath,[]);
        const detailMeta=buildExportManifestMeta({name:actualDetail,config:meta.detailCfg},{report:meta.reportBase,sha256:meta.detailSha,width:meta.detailW,height:meta.detailH,bytes:meta.detailBytesLen});
        const skuMeta=buildExportManifestMeta({name:actualSku,config:meta.skuCfg},{report:meta.reportBase,sha256:meta.skuSha,width:meta.skuW,height:meta.skuH,bytes:meta.skuBytesLen});
        it.files={
         detail:{name:actualDetail,directory,sha256:meta.detailSha,width:meta.detailW,height:meta.detailH,bytes:meta.detailBytesLen,manifestMeta:detailMeta},
         sku:{name:actualSku,directory,sha256:meta.skuSha,width:meta.skuW,height:meta.skuH,bytes:meta.skuBytesLen,manifestMeta:skuMeta}
        };
       }catch(error){
        it.status='failed';
        it.error=error?.message||'图片落盘未确认';
       }
      }
      for(const bIdx of fallbackBatchIndexes){
       const cur=batchManifestState.get(bIdx);
       if(!cur)continue;
       try{
        const actualManifest=extractWrittenRelativePath({ok:true,files:saved.files},cur.requestedPath,[]);
        batchManifestState.set(bIdx,{...cur,status:'saved',actualPath:actualManifest,error:'',directory});
       }catch(error){
        batchManifestState.set(bIdx,{...cur,status:'failed',actualPath:'',error:error?.message||'导出清单未确认保存',manifest:null});
       }
      }
     }
    }else if(typeof download==='function'){
     await download(makeZip(fallbackZipFiles),`${folderRootName}.zip`);
     directory=`ZIP 下载：${folderRootName}.zip`;
     for(const bIdx of fallbackBatchIndexes){
      const cur=batchManifestState.get(bIdx);
      if(cur)batchManifestState.set(bIdx,{...cur,status:'saved',actualPath:cur.requestedPath,error:'',directory});
     }
    }
   }

   // 若所有配置与所有批次清单均已完整落盘，结束原生会话释放资源；否则保留原目录会话句柄供「仅重试失败项」或「继续导出」直接写回同一目录。
   const snapNow=getSnapshot();
   if(session&&(!reuseSession||snapNow.completed)){
    try{
     await closeActiveSession({verifyOk:snapNow.completed});
    }catch(error){
     lastError=error?.message||String(error);
    }
   }
  }finally{
   running=false;
   emit();
  }

  return getSnapshot();
 }

 return {
  plan,
  getSnapshot,
  start:()=>execute('unfinished'),
  resume:()=>execute('unfinished'),
  retryFailed:()=>execute('failed'),
  pause(){
   if(running)pauseRequested=true;
  },
  closeSession:()=>closeActiveSession({verifyOk:false}),
  dispose:()=>closeActiveSession({verifyOk:false})
 };
}

/**
 * 将已导出批次中的就绪链接真实落入本店「换图任务」持久化草稿队列（createReplaceStore）。
 * - 严格按店隔离，仅生成待审核/待执行草稿任务，绝不自动发起真实抖店上传或发布；
 * - 严格校验所在批次的导出清单已确认落盘，且全部配置图/SKU 图文件路径与当前导出目录一致；
 * - 完整保留回执确认后的真实落盘文件名（含原生避让重名 `*_2.png`）与 SHA-256 映射；
 * - 过滤掉未填 SPU 或尚未导出成功的链接。
 */
export async function createReplaceDraftsFromBatchExport({
 shopId,
 shopName='',
 snapshot,
 selectedGroupKeys=null,
 batchIndex=null,
 store=null,
 readSavedRecord=null,
 readFullConfigs=null,
 readAddonSnapshot=null,
 now=Date.now
}){
 const sid=cleanText(shopId)||cleanText(snapshot?.shopId);
 if(!sid)throw Error('缺少店铺标识，无法生成换图草稿');
 const chosenKeys=selectedGroupKeys?new Set(selectedGroupKeys):null;
 const snapshotDir=cleanText(snapshot?.directory||snapshot?.exportDir||'');

 const readyLinks=[];
 for(const batch of snapshot?.batches||[]){
  if(batchIndex!=null&&batch.batchIndex!==batchIndex)continue;
  // 清单未确认写盘的批次禁止放行生成换图草稿
  if(batch.manifestSaved===false||batch.manifestFailed){
   if(batchIndex!=null){
    throw Error(`${batch.batchLabel||'当前批次'}导出清单写入失败（${batch.manifestError||'未确认落盘'}），请先点击「仅重试失败项」补齐清单后再生成换图草稿`);
   }
   continue;
  }
  for(const link of batch.links||[]){
   if(chosenKeys&&!chosenKeys.has(link.groupKey))continue;
   if(!link.readyForHandoff||link.missingSpu||!link.spu)continue;
   const doneItems=(link.items||[]).filter(it=>it.status==='done');
   if(!doneItems.length)continue;
   // 严格校验每套图片记录均落在当前导出目录中，防止草稿引用失配目录
   for(const it of doneItems){
    const dDir=cleanText(it.files?.detail?.directory||'');
    const sDir=cleanText(it.files?.sku?.directory||'');
    if(snapshotDir&&((dDir&&!sameDirectoryPath(dDir,snapshotDir))||(sDir&&!sameDirectoryPath(sDir,snapshotDir)))){
     throw Error(`配置「${it.configName||it.configId}」已导出文件目录与当前导出目录不一致，已拦截生成换图草稿`);
    }
   }
   readyLinks.push({...link,batchIndex:batch.batchIndex,batchLabel:batch.batchLabel,doneItems});
  }
 }
 if(!readyLinks.length)throw Error('当前未选中可衔接换图的就绪链接（请先完成导出与清单落盘，并确保链接已填写 SPU）');

 const fullConfigs=typeof readFullConfigs==='function'?await readFullConfigs(sid):[];
 const plans=[];
 const exportManifestEntries=[];

 for(const link of readyLinks){
  const configIds=link.doneItems.map(it=>it.configId);
  for(const it of link.doneItems){
   if(it.files?.detail?.manifestMeta)exportManifestEntries.push(it.files.detail.manifestMeta);
   if(it.files?.sku?.manifestMeta)exportManifestEntries.push(it.files.sku.manifestMeta);
  }
  const savedRecord=typeof readSavedRecord==='function'
   ? await readSavedRecord(sid,link.productId,link.spu).catch(()=>null)
   : null;

  if(savedRecord){
   const product={
    shopId:sid,
    shop:shopName||snapshot?.shopName||'',
    workbenchProductId:link.productId,
    name:link.productName,
    spu:link.spu,
    doudianProductId:cleanText(savedRecord.doudianProductId||savedRecord.productId),
    configs:(fullConfigs||[]).filter(c=>c&&!c.deletedAt&&c.shopId===sid&&c.productId===link.productId)
   };
   const addonSnapshot=typeof readAddonSnapshot==='function'?readAddonSnapshot(sid,link.productId):null;
   const frozen=buildFrozenLinkPlan({
    product,
    fullConfigs:product.configs,
    savedRecord,
    candidate:{shopId:sid,workbenchProductId:link.productId,allConfigs:false,configIds,sources:['shop_batch_export'],skuMode:snapshot?.skuMode||'padded'},
    wantDetail:true,
    wantSku:true,
    addonSnapshot
   });
   plans.push(frozen);
  }else{
   // 尚未在详情图定位落盘的链接仍按标准 doudian.replace-job.v1 结构生成待核对草稿，绝不跳过审核或直推线上。
   plans.push({
    shopId:sid,
    shop:shopName||snapshot?.shopName||'',
    workbenchProductId:link.productId,
    productName:link.productName,
    doudianProductId:'',
    expectedSpu:link.spu,
    linkedOriginalSpu:'',
    wantDetail:true,
    wantSku:true,
    requestedConfigIds:configIds,
    skuMode:snapshot?.skuMode||'padded',
    operationIds:[],
    salesFreezeIds:[],
    sources:['shop_batch_export'],
    targets:link.doneItems.map((it,idx)=>({
     configId:it.configId,
     name:it.configName,
     shortName:it.shortName,
     skuId:it.skuId,
     version:it.version,
     number:idx+1,
     wantDetail:true,
     wantSku:true,
     exportedFiles:{
      detail:it.files?.detail?.name||'',
      detailSha256:it.files?.detail?.sha256||'',
      sku:it.files?.sku?.name||'',
      skuSha256:it.files?.sku?.sha256||''
     }
    })),
    skippedItems:[],
    blockedReasons:['待在「换图任务」中核对详情图定位后执行（本草稿不会自动上传发布）'],
    eligible:false,
    recordVersion:'',
    frozenDigest:'',
    frozenBasis:null
   });
  }
 }

 const batchTags=[...new Set(readyLinks.map(l=>l.batchLabel))];
 const titleSuffix=batchTags.length===1?batchTags[0]:`${batchTags[0]}等${batchTags.length}批`;
 const folderName=snapshotDir?snapshotDir.split(/[\\/]/).filter(Boolean).pop()||'全店分批导出':'全店分批导出';
 const job=createReplaceJob({
  shopId:sid,
  shop:shopName||snapshot?.shopName||'',
  mode:'manual-draft',
  submitMode:'manual-takeover',
  plans,
  source:TASK_SOURCES.externalFolder,
  title:`全店分批导出 · ${titleSuffix}（${readyLinks.length} 链接）`,
  folderName,
  folderPath:snapshotDir,
  wantDetail:true,
  wantSku:true,
  selectedProductIds:readyLinks.map(l=>l.productId),
  targetConfigsByPid:Object.fromEntries(readyLinks.map(l=>[l.productId,l.doneItems.map(it=>it.configId)])),
  now
 });
 // 附加导出清单映射与批次标识，方便在换图任务界面与回读校验中追溯来源。
 job.batchExportMeta={
  batchIndexes:[...new Set(readyLinks.map(l=>l.batchIndex))],
  spus:readyLinks.map(l=>l.spu),
  configCount:readyLinks.reduce((sum,l)=>sum+l.doneItems.length,0),
  imageCount:readyLinks.reduce((sum,l)=>sum+l.doneItems.length*2,0),
  skuMode:snapshot?.skuMode||'padded',
  manifestEntries:exportManifestEntries
 };

 const targetStore=store||createReplaceStore(sid);
 const saved=await targetStore.saveJob(job);
 return {
  job:saved,
  spuCount:readyLinks.length,
  configCount:job.batchExportMeta.configCount,
  imageCount:job.batchExportMeta.imageCount,
  spus:job.batchExportMeta.spus,
  batchIndexes:job.batchExportMeta.batchIndexes
 };
}
