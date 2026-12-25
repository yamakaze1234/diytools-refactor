// 事项 #369：「+ 新建任务」选择导出图片文件夹 —— 统一 v2 清单、严格校验、回退规则、代次防竞态与双主题实机验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {products} from '../public/workbench/detail-map-model.js';
import {matchExternalExportFolder,replaceImageKey} from '../public/workbench/detail-replace-model.js';
import {computeExportConfigDigest,buildExportManifest,buildExportManifestMeta,EXPORT_MANIFEST_SCHEMA_VERSION,sha256HexBytes} from '../public/workbench/image-export-manifest.js';
import {startImageExportTask} from '../public/workbench/image-export-tasks.js';
import {exportSourceImages} from '../public/workbench/source-sync-export.js';

const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};
const SHOP_GIGA={id:'gigabyte',name:'技嘉旗舰店'};

function makeS960Fixture(countPerVersion=10){
 const spu='3836915120076881935';
 const cpus=['i5-12490F','i5-14490F','i5-13400F','i5-14600KF','i7-14700KF','U5 230F','U7 265K','R5 7500F','R7 7700','R7 9700X'];
 const rows=[];
 for(let i=0;i<countPerVersion;i++){
  const cpu=cpus[i%cpus.length];
  rows.push({
   id:`s960-v1-${i+1}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
   skuId:`3836100${String(i+1).padStart(2,'0')}`,name:`配置${i+1}`,version:'进阶版',shortName:'',
   price:1999+i*100,nasVersion:3,workspaceOrder:i*2,
   parts:[{slot:'CPU',name:cpu,qty:1,goodsId:`100${i}`},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'16G DDR4',qty:1,goodsId:'2001'},{slot:'硬盘',name:'500G NVMe',qty:1,goodsId:'3001'}]
  });
  rows.push({
   id:`s960-v2-${i+1}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
   skuId:`3836200${String(i+1).padStart(2,'0')}`,name:`配置${i+1}`,version:'进阶版32G+1T',shortName:'',
   price:2399+i*100,nasVersion:3,workspaceOrder:i*2+1,
   parts:[{slot:'CPU',name:cpu,qty:1,goodsId:`100${i}`},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'},{slot:'内存',name:'32G DDR4',qty:1,goodsId:'2002'},{slot:'硬盘',name:'1T NVMe',qty:1,goodsId:'3002'}]
  });
 }
 const [p]=products(rows,SHOP_INTEL);
 const totalImgs=countPerVersion*2+8;
 const detail=Array.from({length:totalImgs},(_,i)=>({
  position:i+1,
  url:`https://p3-aio.ecombdimg.com/ecom-shop-material/s960_${i+1}.png`,
  pending:false
 }));
 const record={
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,
  workbenchProductId:p.workbenchProductId,doudianProductId:spu,productId:spu,spu,actualSpu:spu,
  start:3,counts:[countPerVersion,countPerVersion],skippedConfigIds:[],detail,
  confirmedAt:'2026-12-23T01:00:00.000Z'
 };
 return {spu,rows,product:{...p,record},record};
}

test('条件 ① · A/B 统一清单生成器：落盘回读含 schemaVersion=2/sha256/configDigest，失败取消不入清单，跨店输出源按店拆分',async()=>{
 const pngA=new Uint8Array([137,80,78,71,13,10,26,10,1,2,3,4]);
 const pngB=new Uint8Array([137,80,78,71,13,10,26,10,5,6,7,8]);
 const shaA=await sha256HexBytes(pngA);
 const shaB=await sha256HexBytes(pngB);
 const makeCanvas=bytes=>({
  width:1000,height:1396,
  toBlob(cb){cb(new Blob([bytes],{type:'image/png'}));}
 });
 const cfgA={id:'c-a',shopId:'intel',productId:'wb-1',spu:'3836915120076881935',skuId:'111',product:'主机A',name:'配置1',version:'进阶版',price:2999,nasVersion:2,layout:'long',parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'10'}]};
 const cfgB={id:'c-b',shopId:'intel',productId:'wb-1',spu:'3836915120076881935',skuId:'222',product:'主机A',name:'配置1',version:'进阶版32G+1T',price:3399,nasVersion:2,layout:'square',skuMode:'dedicated',parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'10'}]};
 const cfgFail={id:'c-fail',shopId:'intel',productId:'wb-1',spu:'3836915120076881935',skuId:'333',product:'主机A',name:'配置2',version:'进阶版',price:3599,nasVersion:2,layout:'long',parts:[]};

 // 模拟原生流式会话（含 1 项渲染失败 + 磁盘上原有 1 个未登记残留文件，验证失败与旧残留绝不进入清单）
 const writtenFiles=new Map();
 const fakeOpenFolder=async()=>({
  directory:'D:\\export\\test',
  async append(file){
   writtenFiles.set(file.name,file.bytes);
   return {ok:true,directory:'D:\\export\\test',files:['stale_old_residual.png',...writtenFiles.keys()]};
  },
  async finish(){
   return {ok:true,directory:'D:\\export\\test',files:['stale_old_residual.png',...writtenFiles.keys()]};
  }
 });
 const task=startImageExportTask({
  entries:[
   {name:'配置图/1_配置1.png',config:cfgA},
   {name:'SKU图/1_配置1.png',config:cfgB},
   {name:'配置图/2_配置2.png',config:cfgFail}
  ],
  name:'主机A_配置图和SKU图',
  report:{shopId:'intel',shop:'英特尔官方旗舰店',kind:'both',skuMode:'dedicated'},
  openFolder:fakeOpenFolder,
  renderImage:async cfg=>{
   if(cfg.id==='c-fail')throw Error('排版溢出');
   return {overflow:false,canvas:makeCanvas(cfg.id==='c-a'?pngA:pngB)};
  }
 });
 await task.done;
 assert.equal(task.phase,'partial');
 const mfRaw=writtenFiles.get('导出清单.json');
 assert.ok(mfRaw,'应写出导出清单.json');
 const mf=JSON.parse(new TextDecoder().decode(mfRaw));
 assert.equal(mf.schemaVersion,EXPORT_MANIFEST_SCHEMA_VERSION);
 assert.equal(mf.shopId,'intel');
 assert.deepEqual(mf.success,['配置图/1_配置1.png','SKU图/1_配置1.png'],'失败项与目录旧残留严禁入 success');
 assert.equal(mf.entries.length,2,'失败项与目录旧残留严禁入 entries');
 assert.equal(mf.failures.length,1);
 assert.equal(mf.entries[0].id,'c-a');
 assert.equal(mf.entries[0].kind,'config');
 assert.equal(mf.entries[0].layout,'long');
 assert.equal(mf.entries[0].skuMode,null);
 assert.equal(mf.entries[0].sha256,shaA);
 assert.equal(mf.entries[0].configDigest,computeExportConfigDigest(cfgA));
 assert.equal(mf.entries[1].id,'c-b');
 assert.equal(mf.entries[1].kind,'sku');
 assert.equal(mf.entries[1].layout,'square');
 assert.equal(mf.entries[1].skuMode,'dedicated');
 assert.equal(mf.entries[1].sha256,shaB);
 assert.equal(mf.entries[1].configDigest,computeExportConfigDigest(cfgB));
 assert.ok(task.items.filter(i=>i.state==='saved').every(i=>i.config===null&&i.bytes===null),'成功项应继续释放配置与字节快照');

 // 跨店输出源导出：若未指定单一 shopId 且 changes 含两家店，必须按 shopId 拆分成独立任务与独立清单
 const exportedBatches=[];
 const gigaCfg={...cfgA,id:'c-g1',shopId:'gigabyte',productId:'wb-g1',product:'技嘉主机'};
 await exportSourceImages({
  getConfigs:()=>[cfgA,gigaCfg],
  renderImage:async()=>({overflow:false,canvas:makeCanvas(pngA)}),
  saveFolder:async(files,folderName)=>{
   const mfFile=files.find(f=>f.name==='导出清单.json');
   exportedBatches.push({folderName,manifest:JSON.parse(new TextDecoder().decode(mfFile.bytes))});
   return {ok:true,directory:'D:\\out\\'+folderName,files:files.map(f=>f.name)};
  }
 },[{id:'c-a',before:cfgA},{id:'c-g1',before:gigaCfg}],'',{layouts:['long'],skuMode:'padded',scope:'changed'},()=>{});
 assert.equal(exportedBatches.length,2,'跨店输出源导图必须按店铺拆分独立导出');
 assert.deepEqual(exportedBatches.map(b=>b.manifest.shopId).sort(),['gigabyte','intel']);
});

test('条件 ② & ③ · matchExternalExportFolder：双版同名 v2 精准匹配 vs 无清单阻断、篡改/配置变更/越界/大小写冲突/组合后缀全覆盖',()=>{
 const {spu,rows,product}=makeS960Fixture(2);
 const hashV1D='a'.repeat(64),hashV1S='b'.repeat(64),hashV2D='c'.repeat(64),hashV2S='d'.repeat(64);
 const cV1=rows[0],cV2=rows[1];

 // 1. 双版同名商品 + v2 统一清单：精准按 configId 匹配进阶版与进阶版32G+1T
 const v2Manifest=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:'s960无卡黑_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960无卡黑_配置图/1_配置1.png',config:{...cV1,layout:'long'}},{sha256:hashV1D})},
   {name:'s960无卡黑_sku图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960无卡黑_sku图/1_配置1.png',config:{...cV1,layout:'square',skuMode:'padded'}},{sha256:hashV1S})},
   {name:'s960无卡黑_配置图/2_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960无卡黑_配置图/2_配置1.png',config:{...cV2,layout:'long'}},{sha256:hashV2D})},
   {name:'s960无卡黑_sku图/2_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960无卡黑_sku图/2_配置1.png',config:{...cV2,layout:'square',skuMode:'dedicated'}},{sha256:hashV2S})}
  ]
 });
 const okV2=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_s960',
  manifests:[{relPath:'导出清单.json',data:v2Manifest}],
  images:[
   {relPath:'s960无卡黑_配置图/1_配置1.png',assetId:'ast-1',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D},
   {relPath:'s960无卡黑_sku图/1_配置1.png',assetId:'ast-2',width:1400,height:1400,bytes:280000,mime:'image/png',sha256:hashV1S},
   {relPath:'s960无卡黑_配置图/2_配置1.png',assetId:'ast-3',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV2D},
   {relPath:'s960无卡黑_sku图/2_配置1.png',assetId:'ast-4',width:1400,height:1400,bytes:280000,mime:'image/png',sha256:hashV2S}
  ]
 });
 assert.equal(okV2.ok,true);
 assert.equal(okV2.usedV2Manifest,true);
 assert.equal(okV2.hasAmbiguity,false);
 assert.equal(okV2.totals.detailImages,2);
 assert.equal(okV2.totals.skuImages,2);
 assert.equal(okV2.totals.totalActiveConfigs,4);
 assert.equal(okV2.isPartialMatch,true,'仅导出了 2/4 套应标明部分匹配');
 const bucket=okV2.matchedByProduct.get('wb-s960');
 assert.equal(bucket.detailByConfigId.get('s960-v1-1').assetId,'ast-1');
 assert.equal(bucket.detailByConfigId.get('s960-v2-1').assetId,'ast-3');

 // 2. 双版同名商品 + 无 v2 清单（旧目录回退）：直接安全阻断，严禁撞槽或把前缀序号 1_/2_ 当版本号猜测
 const noMfDual=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_old',
  manifests:[],
  images:[
   {relPath:`s960无卡黑${spu}_配置图/1_配置1.png`,width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D},
   {relPath:`s960无卡黑${spu}_配置图/2_配置1.png`,width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV2D}
  ]
 });
 assert.equal(noMfDual.ok,true);
 assert.equal(noMfDual.totals.links,0,'无清单双版同名重号必须阻断，0 命中');
 assert.ok(noMfDual.blockedItems.some(b=>b.code==='duplicate_version_name'));
 assert.ok(noMfDual.warnings.some(w=>/双版同名配置.*请用新版工作台重新导出/.test(w)));

 // 3. 图片磁盘 SHA-256 篡改 -> 阻断且绝不降级猜文件名
 const tampered=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_s960',
  manifests:[{relPath:'导出清单.json',data:v2Manifest}],
  images:[
   {relPath:'s960无卡黑_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:'f'.repeat(64)}
  ]
 });
 assert.equal(tampered.totals.detailImages,0);
 assert.ok(tampered.blockedItems.some(b=>b.code==='sha256_mismatch'));

 // 4. 导出后配置价格/配件变动导致 configDigest 不符 -> 阻断且绝不降级
 const mutatedRows=rows.map(r=>r.id==='s960-v1-1'?{...r,price:r.price+200}:r);
 const staleCfg=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:mutatedRows,folderName:'批量导出图片_s960',
  manifests:[{relPath:'导出清单.json',data:v2Manifest}],
  images:[
   {relPath:'s960无卡黑_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D}
  ]
 });
 assert.equal(staleCfg.totals.detailImages,0);
 assert.ok(staleCfg.blockedItems.some(b=>b.code==='config_digest_mismatch'));
 assert.ok(staleCfg.warnings.some(w=>/导出后已被修改/.test(w)));

 // 5. v2 清单目录中混入未登记的同目录旧残留文件 -> 严禁回退猜测
 const residual=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_s960',
  manifests:[{relPath:'导出清单.json',data:v2Manifest}],
  images:[
   {relPath:'s960无卡黑_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D},
   {relPath:`s960无卡黑${spu}_配置图/3_配置2.png`,width:1000,height:1396,bytes:240000,mime:'image/png',sha256:'e'.repeat(64)}
  ]
 });
 assert.equal(residual.totals.detailImages,1);
 assert.ok(residual.blockedItems.some(b=>b.code==='unlisted_in_v2_manifest'));

 // 6. 路径越界（..）与 Windows 大小写冲突路径拒绝 + 跨店条目阻断
 const badPaths=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_s960',
  manifests:[{relPath:'导出清单.json',data:{schemaVersion:2,shopId:'intel',entries:[{file:'../outside.png',id:'s960-v1-1',kind:'config',sha256:hashV1D}]}}],
  images:[
   {relPath:'s960无卡黑_配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D},
   {relPath:'S960无卡黑_配置图/1_配置1.PNG',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV2D}
  ]
 });
 assert.ok(badPaths.blockedItems.some(b=>b.code==='path_invalid'));
 assert.ok(badPaths.blockedItems.some(b=>b.code==='path_collision'));

 const crossEntry=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'批量导出图片_mix',
  manifests:[{relPath:'导出清单.json',data:{schemaVersion:2,shopId:null,multiShop:true,entries:[{file:'a.png',shopId:'gigabyte',shop:'技嘉旗舰店',id:'x',kind:'config'}]}}],
  images:[]
 });
 assert.equal(crossEntry.ok,false);
 assert.match(crossEntry.error,/跨店|其他店铺/);

 // 7. 旧版 v1 清单（无 configDigest/sha256）可预览但必须标记 isLegacyManifest + requiresScopeConfirm
 const v1Res=matchExternalExportFolder({
  shopId:'intel',products:[product],fullConfigs:rows,folderName:'旧版导出',
  manifests:[{relPath:'导出清单.json',data:{shopId:'intel',entries:[{file:'配置图/1_配置1.png',id:'s960-v1-1',layout:'long',product:product.name}]}}],
  images:[{relPath:'配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D}]
 });
 assert.equal(v1Res.ok,true);
 assert.equal(v1Res.isLegacyManifest,true);
 assert.equal(v1Res.requiresScopeConfirm,true);
 assert.equal(v1Res.totals.detailImages,1);

 // 8. 单链组合后缀「<链接名>_配置图和SKU图」无清单回退识别 + 跳过配置保护
 const singleRows=[
  {id:'u-1',shopId:'intel',productId:'wb-u',product:'O11M黑3834829632184647903',spu:'3834829632184647903',skuId:'901',name:'配置1',version:'一版'},
  {id:'u-2',shopId:'intel',productId:'wb-u',product:'O11M黑3834829632184647903',spu:'3834829632184647903',skuId:'',name:'配置2',version:'一版'}
 ];
 const [singleP]=products(singleRows,SHOP_INTEL);
 const singleRec={
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,workbenchProductId:'wb-u',
  doudianProductId:'3834829632184647903',productId:'3834829632184647903',spu:'3834829632184647903',
  start:1,counts:[1,0],skippedConfigIds:['u-2'],
  detail:[1,2].map(n=>({position:n,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/u_${n}.png`,pending:false})),
  confirmedAt:'2026-12-23T01:00:00.000Z'
 };
 const combinedRes=matchExternalExportFolder({
  shopId:'intel',products:[{...singleP,record:singleRec}],fullConfigs:singleRows,
  folderName:'O11M黑3834829632184647903_配置图和SKU图',
  manifests:[],
  images:[
   {relPath:'配置图/1_配置1.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV1D},
   {relPath:'配置图/2_配置2.png',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:hashV2D}
  ]
 });
 assert.equal(combinedRes.ok,true);
 assert.equal(combinedRes.totals.detailImages,1);
 assert.equal(combinedRes.totals.skuImages,0);
 assert.equal(combinedRes.diagnostics.skippedConfigCount,1,'已跳过的配置2不得纳入换图');
});

test('条件 ④ & ⑤ · 实机 Playwright：「+ 新建任务」外部文件夹入口互斥、代次防竞态、范围确认与自动发布闸门、冻结快照不补内置图及双主题对比度>=4.5',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body style="margin:0;background:#F4F4F2"><div id="host"></div></body></html>'});
    return;
   }
   const rel=u.pathname.replace(/^\//,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  await page.goto('https://test.invalid/');

  const setupRes=await page.evaluate(async()=>{
   const {products}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const {buildFrozenLinkPlan,createReplaceJob,replaceImageKey}=await import('https://test.invalid/detail-replace-model.js');
   const {buildExportManifest,buildExportManifestMeta}=await import('https://test.invalid/image-export-manifest.js');

   const host=document.getElementById('host');
   host.dataset.workbenchTheme='light';
   const root=host.attachShadow({mode:'open'});
   root.innerHTML='<link rel="stylesheet" href="https://test.invalid/detail-map.css">';
   await new Promise(resolve=>{const l=root.querySelector('link');l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const spu='3836915120076881935';
   const rows=[];
   for(let i=0;i<10;i++){
    rows.push({
     id:`s960-v1-${i+1}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
     skuId:`3836100${String(i+1).padStart(2,'0')}`,name:`配置${i+1}`,version:'进阶版',shortName:'',
     price:1999+i*100,nasVersion:3,workspaceOrder:i*2,
     parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'100'},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'}]
    });
    rows.push({
     id:`s960-v2-${i+1}`,shopId:'intel',productId:'wb-s960',product:'s960无卡黑'+spu,spu,
     skuId:`3836200${String(i+1).padStart(2,'0')}`,name:`配置${i+1}`,version:'进阶版32G+1T',shortName:'',
     price:2399+i*100,nasVersion:3,workspaceOrder:i*2+1,
     parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'100'},{slot:'显卡',name:'无显卡',qty:1,goodsId:'0'}]
    });
   }
   const [p]=products(rows,shop);
   const detail=Array.from({length:28},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/s960_${i+1}.png`,pending:false}));
   const savedRec={
    schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:'wb-s960',
    doudianProductId:spu,productId:spu,spu,actualSpu:spu,start:3,counts:[10,10],skippedConfigIds:[],
    detail,confirmedAt:'2026-12-23T01:00:00.000Z'
   };

   // 预先写入 3 条历史内置批量任务，验证外部文件夹绝不挤占或污染历史记录
   const store=createMemoryReplaceStore();
   const basePlan=buildFrozenLinkPlan({
    product:p,fullConfigs:rows,savedRecord:savedRec,
    candidate:{shopId:'intel',workbenchProductId:'wb-s960',allConfigs:false,configIds:['s960-v1-1'],sources:['global_batch'],operationIds:[],salesFreezeIds:[]},
    wantDetail:true,wantSku:true
   });
   for(let k=3;k>=1;k--){
    await store.saveJob(createReplaceJob({
     shopId:'intel',shop:shop.name,mode:'phase2-grayscale',submitMode:'manual-takeover',
     plans:[structuredClone(basePlan)],source:'batch-parts',title:`历史内置任务 #${k}`,
     jobId:`hist-task-${k}`,createdAt:1700000000000+k*1000
    }));
   }

   // 构造 3/20 套精准 v2 外部导出文件夹 + 1 份带冲突/旧版清单的文件夹
   const h1='1'.repeat(64),h2='2'.repeat(64),h3='3'.repeat(64),h4='4'.repeat(64),h5='5'.repeat(64),h6='6'.repeat(64);
   const pickedConfigs=[rows[0],rows[1],rows[2]];
   const v2PartialManifest=buildExportManifest({
    report:{shopId:'intel',shop:shop.name},
    deliveredItems:[
     {name:'s960_配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960_配置图/1_配置1.png',config:{...pickedConfigs[0],layout:'long'}},{sha256:h1})},
     {name:'s960_sku图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960_sku图/1_配置1.png',config:{...pickedConfigs[0],layout:'square',skuMode:'padded'}},{sha256:h2})},
     {name:'s960_配置图/2_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960_配置图/2_配置1.png',config:{...pickedConfigs[1],layout:'long'}},{sha256:h3})},
     {name:'s960_sku图/2_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960_sku图/2_配置1.png',config:{...pickedConfigs[1],layout:'square',skuMode:'padded'}},{sha256:h4})},
     {name:'s960_配置图/3_配置2.png',manifestMeta:buildExportManifestMeta({name:'s960_配置图/3_配置2.png',config:{...pickedConfigs[2],layout:'long'}},{sha256:h5})},
     {name:'s960_sku图/3_配置1.png',manifestMeta:buildExportManifestMeta({name:'s960_sku图/3_配置1.png',config:{...pickedConfigs[2],layout:'square',skuMode:'padded'}},{sha256:h6})}
    ]
   });

   const scans={
    v2Partial:{
     cancelled:false,
     selectionId:'sel-v2-partial-001',
     folderToken:'11111111-1111-4111-8111-111111111111',
     folderName:'批量导出图片_s960_部分3套',
     folderPath:'D:\\导出\\批量导出图片_s960_部分3套',
     manifests:[{relPath:'导出清单.json',data:v2PartialManifest}],
     images:[
      {relPath:'s960_配置图/1_配置1.png',assetId:'ast-d1',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:h1},
      {relPath:'s960_sku图/1_配置1.png',assetId:'ast-s1',width:1400,height:1400,bytes:280000,mime:'image/png',sha256:h2},
      {relPath:'s960_配置图/2_配置1.png',assetId:'ast-d2',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:h3},
      {relPath:'s960_sku图/2_配置1.png',assetId:'ast-s2',width:1400,height:1400,bytes:280000,mime:'image/png',sha256:h4},
      {relPath:'s960_配置图/3_配置2.png',assetId:'ast-d3',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:h5},
      {relPath:'s960_sku图/3_配置1.png',assetId:'ast-s3',width:1400,height:1400,bytes:280000,mime:'image/png',sha256:h6}
     ]
    },
    legacyMissingSku:{
     cancelled:false,
     selectionId:'sel-legacy-002',
     folderToken:'22222222-2222-4222-8222-222222222222',
     folderName:'旧版导出_s960_仅配置图',
     folderPath:'D:\\导出\\旧版导出_s960_仅配置图',
     manifests:[{relPath:'导出清单.json',data:{shopId:'intel',entries:[{file:'配置图/1_配置1.png',id:'s960-v1-1',layout:'long',product:p.name}]}}],
     images:[
      {relPath:'配置图/1_配置1.png',assetId:'ast-old-1',width:1000,height:1396,bytes:240000,mime:'image/png',sha256:h1}
     ]
    }
   };

   let nextPickMode='hold';
   let resolveHeldPick=null;
   let builtinRenderCalls=0;
   const stagedCalls=[];
   const takeoverCalls=[];
   let lastTargetIdxSet=new Set([2,3,4]);
   const toasts=[];

   const ctrl=createReplaceTaskController({
    mountRoot:root,
    shop:()=>shop,
    readFullConfigs:()=>rows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>structuredClone(savedRec),
    saveDetailMapRecord:async(_l,next)=>structuredClone(next),
    readLiveSnapshot:async()=>({frozenBasis:basePlan.frozenBasis,hasDirtyDraft:false}),
    renderReplaceAssets:async()=>{builtinRenderCalls++;return new Map();},
    invoke:async req=>{
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-cleanup-staging'||req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-pick-external-folder'){
      if(nextPickMode==='hold'){
       return await new Promise(resolve=>{resolveHeldPick=()=>resolve(scans.v2Partial);});
      }
      return scans[nextPickMode];
     }
     if(req.action==='replace-stage-external-asset'){
      stagedCalls.push({selectionId:req.selectionId,assetId:req.assetId,folderToken:req.folderToken,relPath:req.relPath,expectedSha256:req.expectedSha256});
      return {ok:true,fileName:req.fileName,sha256:req.expectedSha256,bytes:240000};
     }
     if(req.action==='replace-takeover'){
      takeoverCalls.push({autoPublish:req.autoPublish,detailCount:req.detailOps.length,skuCount:req.skuOps.length});
      lastTargetIdxSet=new Set(req.detailOps.map(op=>op.position-1));
      const afterKeys=savedRec.detail.map((d,i)=>lastTargetIdxSet.has(i)?replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${i}.png`):replaceImageKey(d.url));
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:savedRec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:afterKeys,
       detailReplaced:req.detailOps.map(op=>({position:op.position,newUrl:`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${op.position-1}.png`,newKey:replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${op.position-1}.png`)})),
       skuReplaced:req.skuOps.map(op=>{
        const u=`https://p3-aio.ecombdimg.com/ecom-shop-material/new_sku_${op.skuId}.png`;
        return {skuId:op.skuId,specValueId:'v-'+op.skuId,oldImgKey:'https://p3-aio.ecombdimg.com/ecom-shop-material/old_sku.png',newImgKey:replaceImageKey(u)};
       }),
       expectedSkuIds:req.skuOps.map(op=>op.skuId),
       expectedSkus:req.skuOps.map(op=>({skuId:op.skuId,specDetailIds:['v-'+op.skuId]}))
      };
     }
     if(req.action==='replace-reconcile'){
      const items=savedRec.detail.map((d,i)=>{
       const u=lastTargetIdxSet.has(i)?`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${i}.png`:d.url;
       return {index:i,instanceId:`$instance-id$slot-${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false};
      });
      const vals=pickedConfigs.map(c=>{
       const u=`https://p3-aio.ecombdimg.com/ecom-shop-material/new_sku_${c.skuId}.png`;
       return {id:'v-'+c.skuId,name:c.name,hasImg:true,imgUrl:u,imgKey:replaceImageKey(u),referencedSkuIds:[c.skuId],referencedSkuCount:1};
      });
      const skus=pickedConfigs.map(c=>({skuId:c.skuId,specDetailIds:['v-'+c.skuId]}));
      return {
       ready:true,stage:'post-submit',routeId:spu,originProductId:spu,shop:shop.name,spu,
       hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
       liveDescEqualsOrigin:true,maxUploadCount:46,detailItems:items,
       liveDescReadable:true,originDescKeys:items.map(x=>x.key),liveDescKeys:items.map(x=>x.key),
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
       originSkus:skus,formSkus:skus,auditStatus:'normal',
       formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return {};
    },
    toast:msg=>toasts.push(msg),
    storeFactory:()=>store
   });

   await ctrl.openDialog({productsList:[{...p,record:savedRec}],fullConfigs:rows});
   const dlg=root.getElementById('dd-replace-dialog');
   window.__extTest={
    host,root,dlg,ctrl,store,shop,toasts,stagedCalls,takeoverCalls,
    getBuiltinRenderCalls:()=>builtinRenderCalls,
    setPickMode:m=>{nextPickMode=m;},
    releaseHeldPick:()=>resolveHeldPick?.()
   };
   return {
    onHistoryCardPickBtnHidden:dlg.querySelector('#ddr-pick-folder').hidden,
    historyCards:(await store.listJobs('intel')).map(t=>t.jobId)
   };
  });

  assert.equal(setupRes.onHistoryCardPickBtnHidden,true,'历史内置任务卡上必须隐藏「选择导出图片文件夹」入口');
  assert.deepEqual(setupRes.historyCards,['hist-task-3','hist-task-2','hist-task-1']);

  // 1. 点「+ 新建任务」后入口显示；测试迟到异步选目录回调被代次号丢弃
  const raceCheck=await page.evaluate(async()=>{
   const {dlg,releaseHeldPick}=window.__extTest;
   dlg.querySelector('#ddr-new-task').click();
   const visibleInNewTask=!dlg.querySelector('#ddr-pick-folder').hidden;
   // 发起一次挂起的选目录
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,20));
   // 趁选目录未返回，切回历史任务 #1 再回到新建任务
   dlg.querySelector('.dd-replace-task-card[data-task-id="hist-task-1"]').click();
   const hiddenAgainOnHist=dlg.querySelector('#ddr-pick-folder').hidden;
   dlg.querySelector('#ddr-new-task').click();
   // 放行旧的迟到选目录回调
   releaseHeldPick();
   await new Promise(r=>setTimeout(r,40));
   return {
    visibleInNewTask,
    hiddenAgainOnHist,
    extBarStillHidden:dlg.querySelector('#ddr-external-bar').hidden,
    runStillDisabled:dlg.querySelector('#ddr-run').disabled
   };
  });
  assert.equal(raceCheck.visibleInNewTask,true);
  assert.equal(raceCheck.hiddenAgainOnHist,true);
  assert.equal(raceCheck.extBarStillHidden,true,'切任务后迟到的异步选目录回调必须被代次号丢弃');
  assert.equal(raceCheck.runStillDisabled,true);

  // 2. 载入旧版 v1 单图种（仅配置图 1/20）文件夹：验证强制关闭自动发布 + 禁用自动发布开关 + 需勾选范围确认
  const legacyCheck=await page.evaluate(async()=>{
   const {dlg,setPickMode}=window.__extTest;
   setPickMode('legacyMissingSku');
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,60));
   return {
    extBarVisible:!dlg.querySelector('#ddr-external-bar').hidden,
    extStats:dlg.querySelector('.dd-replace-ext-stats')?.textContent||'',
    autoPublishChecked:dlg.querySelector('#ddr-auto-publish').checked,
    autoPublishDisabled:dlg.querySelector('#ddr-auto-publish').disabled,
    runDisabledBeforeConfirm:dlg.querySelector('#ddr-run').disabled,
    wantDetailChecked:dlg.querySelector('#ddr-want-detail').checked,
    wantSkuChecked:dlg.querySelector('#ddr-want-sku').checked
   };
  });
  assert.equal(legacyCheck.extBarVisible,true);
  assert.match(legacyCheck.extStats,/配置图 1\/20 套 · SKU 图 0\/20 套/);
  assert.equal(legacyCheck.autoPublishChecked,false,'旧版清单必须强制关闭自动发布');
  assert.equal(legacyCheck.autoPublishDisabled,true,'旧版清单必须禁用自动发布开关');
  assert.equal(legacyCheck.runDisabledBeforeConfirm,true,'未勾选范围确认前禁止开始换图');
  assert.equal(legacyCheck.wantDetailChecked,true);
  assert.equal(legacyCheck.wantSkuChecked,false);

  // 3. 更换为精准 v2 部分匹配（3/20 套，配置图 3/20 + SKU 图 3/20）：验证双主题对比度 >= 4.5 与 0 溢出 + 实测截图
  await page.evaluate(async()=>{
   const {dlg,setPickMode}=window.__extTest;
   setPickMode('v2Partial');
   dlg.querySelector('#ddr-pick-folder').click();
   await new Promise(r=>setTimeout(r,60));
  });

  const auditContrast=async(theme,vp)=>{
   await page.setViewportSize(vp);
   await page.evaluate(async th=>{
    document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
    window.__extTest.host.dataset.workbenchTheme=th;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
   },theme);
   await page.waitForTimeout(80);
   return page.evaluate(()=>{
    const parse=str=>{
     const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
     return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
    };
    const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
    const effectiveBg=el=>{
     const chain=[];let cur=el;
     while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
     let bg=window.__extTest.host.dataset.workbenchTheme==='dark'?[25,25,25,1]:[244,244,242,1];
     for(let i=chain.length-1;i>=0;i--){const c=parse(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
     return bg;
    };
    const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const {dlg}=window.__extTest;
    const targets=[
     ['pick-folder-btn',dlg.querySelector('#ddr-pick-folder')],
     ['ext-stats',dlg.querySelector('.dd-replace-ext-stats')],
     ['ext-confirm',dlg.querySelector('.dd-replace-ext-confirm')],
     ['ext-clear-btn',dlg.querySelector('#ddr-clear-external')],
     ['run-btn',dlg.querySelector('#ddr-run')]
    ].filter(([,el])=>el&&!el.hidden).map(([label,el])=>{
     const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
    });
    const overflows=[
     ['dialog',dlg],
     ['ext-bar',dlg.querySelector('#ddr-external-bar')],
     ['right',dlg.querySelector('#ddr-right-pane')]
    ].map(([name,el])=>({name,overflow:Math.max(0,el.scrollWidth-el.clientWidth)}));
    return {
     minRatio:Math.min(...targets.map(x=>x.ratio)),
     worst:targets.reduce((a,b)=>a.ratio<=b.ratio?a:b),
     maxOverflow:Math.max(...overflows.map(x=>x.overflow)),
     overflows
    };
   });
  };

  for(const vp of [{width:1440,height:880},{width:1280,height:760}]){
   for(const theme of ['light','dark']){
    const res=await auditContrast(theme,vp);
    assert.ok(res.minRatio>=4.5,`${theme}@${vp.width}x${vp.height} 最低对比度不达标：${res.worst.label}=${res.minRatio.toFixed(2)}`);
    assert.ok(res.maxOverflow<=1,`${theme}@${vp.width}x${vp.height} 横向溢出：${JSON.stringify(res.overflows)}`);
    t.diagnostic(`pick-folder@${theme}@${vp.width}x${vp.height} 最低对比度=${res.minRatio.toFixed(2)} (${res.worst.label}) · 溢出=${res.maxOverflow}px`);
   }
  }

  if(process.env.SAVE_VERIFY_SCREENSHOTS==='1'){
   const dir=process.env.VERIFY_SCREENSHOT_DIR||'C:\\Users\\d1832\\AppData\\Roaming\\orca\\agy-sessions\\13d95696a470606fb194446c7d1a306b\\brain\\b16a281f-1995-4aef-bded-869918df02a1\\scratch';
   fs.mkdirSync(dir,{recursive:true});
   await page.setViewportSize({width:1440,height:880});
   for(const theme of ['light','dark']){
    await page.evaluate(th=>{
     document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
     window.__extTest.host.dataset.workbenchTheme=th;
     const cb=window.__extTest.dlg.querySelector('#ddr-ext-confirm');
     if(cb&&!cb.checked)cb.click();
    },theme);
    await page.waitForTimeout(150);
    await page.screenshot({path:path.join(dir,`verify-pick-folder-${theme}.png`)});
   }
   await page.evaluate(()=>{
    const cb=window.__extTest.dlg.querySelector('#ddr-ext-confirm');
    if(cb?.checked)cb.click();
    window.__extTest.host.dataset.workbenchTheme='light';
   });
  }

  // 4. 勾选范围确认并执行换图：验证透传 selectionId+assetId、0 次内置出图、不污染历史 3 条内置任务
  const runResult=await page.evaluate(async()=>{
   const {dlg,ctrl,store,stagedCalls,takeoverCalls,getBuiltinRenderCalls}=window.__extTest;
   const disabledBefore=dlg.querySelector('#ddr-run').disabled;
   dlg.querySelector('#ddr-ext-confirm').click();
   const disabledAfter=dlg.querySelector('#ddr-run').disabled;
   dlg.querySelector('#ddr-run').click();
   while(ctrl.isPending()&&ctrl.getCurrentJob().links.some(l=>['queued','preflight','replacing'].includes(l.status))){
    await new Promise(r=>setTimeout(r,20));
   }
   await new Promise(r=>setTimeout(r,40));
   const storedList=await store.listJobs('intel');
   const storedAfterRun=storedList.map(t=>t.jobId);
   return {
    disabledBefore,disabledAfter,
    finalStatus:ctrl.getCurrentJob().links[0]?.status,
    builtinRenderCalls:getBuiltinRenderCalls(),
    stagedCalls,takeoverCalls,storedAfterRun,
    latestStored:storedList[0]?{source:storedList[0].source,folderName:storedList[0].folderName,status:storedList[0].links?.[0]?.status}:null
   };
  });
  assert.equal(runResult.disabledBefore,true,'部分匹配未勾选确认前禁止开始换图');
  assert.equal(runResult.disabledAfter,false);
  assert.equal(runResult.finalStatus,'committed');
  assert.equal(runResult.builtinRenderCalls,0,'外部导出文件夹换图绝不得调用内置出图');
  assert.equal(runResult.stagedCalls.length,6,'应仅暂存命中的 3 套配置图 + 3 套 SKU 图');
  assert.ok(runResult.stagedCalls.every(c=>c.selectionId==='sel-v2-partial-001'&&Boolean(c.assetId)),'暂存调用必须携带受限引用 selectionId 与 assetId');
  assert.equal(runResult.latestStored?.source,'external-folder','外部文件夹换图应自动写入本店换图记录首位');
  assert.equal(runResult.latestStored?.status,'committed');
  assert.deepEqual(runResult.storedAfterRun.slice(1),['hist-task-3','hist-task-2','hist-task-1'],'历史 3 条内置任务须完整保留不被覆盖');
 }finally{
  await browser.close();
 }
});

test('外部配置图宽度上限 620–1600px：1400×1912 批量导出配置图通过，619px 与 1601px 严格拦截',()=>{
 const spu='3819083981337526321';
 const rows=[
  {id:'p80-c1',shopId:'intel',productId:'wb-p80',product:'P80白'+spu,spu,skuId:'3393936904897001',name:'配置1',version:'进阶版',price:5999,nasVersion:1,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'p80-c2',shopId:'intel',productId:'wb-p80',product:'P80白'+spu,spu,skuId:'3393936904897002',name:'配置2',version:'进阶版',price:6599,nasVersion:1,workspaceOrder:2,parts:[{slot:'CPU',name:'i7-14700KF',qty:1,goodsId:'2'}]},
  {id:'p80-c3',shopId:'intel',productId:'wb-p80',product:'P80白'+spu,spu,skuId:'3393936904897003',name:'配置3',version:'进阶版',price:7199,nasVersion:1,workspaceOrder:3,parts:[{slot:'CPU',name:'U7 265K',qty:1,goodsId:'3'}]}
 ];
 const [p]=products(rows,SHOP_INTEL);
 const record={
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,
  workbenchProductId:p.workbenchProductId,doudianProductId:spu,productId:spu,spu,actualSpu:spu,
  start:3,counts:[3,0],skippedConfigIds:[],
  detail:Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/p80_${i+1}.png`,pending:false})),
  confirmedAt:'2026-12-24T01:00:00.000Z'
 };
 const matched=matchExternalExportFolder({
  shopId:'intel',
  products:[{...p,record}],
  fullConfigs:rows,
  folderName:'本店输出源更新图片_1797989647570',
  manifests:[],
  images:[
   {relPath:`P80白${spu}_配置图/1_配置1.png`,assetId:'a1',sha256:'1'.repeat(64),width:1400,height:1912,bytes:706925,mime:'image/png'},
   {relPath:`P80白${spu}_配置图/2_配置2.png`,assetId:'a2',sha256:'2'.repeat(64),width:619,height:1200,bytes:300000,mime:'image/png'},
   {relPath:`P80白${spu}_配置图/3_配置3.png`,assetId:'a3',sha256:'3'.repeat(64),width:1601,height:2000,bytes:800000,mime:'image/png'}
  ]
 });
 assert.equal(matched.ok,true);
 assert.equal(matched.totals.detailImages,1,'1400×1912 配置图必须顺利通过校验');
 const bucket=matched.matchedByProduct.get(p.workbenchProductId);
 assert.equal(bucket.detailByConfigId.has('p80-c1'),true);
 assert.equal(bucket.detailByConfigId.has('p80-c2'),false,'619px 必须拦截');
 assert.equal(bucket.detailByConfigId.has('p80-c3'),false,'1601px 必须拦截');
 const dimBlocks=matched.blockedItems.filter(b=>b.code==='dim_invalid');
 assert.equal(dimBlocks.length,2);
 assert.ok(dimBlocks.every(b=>b.reason.includes('620–1600px')),'拦截文案应明确提示 620–1600px');
});
