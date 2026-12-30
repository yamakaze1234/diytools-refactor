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
   const {products,plan}=await import('https://test.invalid/detail-map-model.js');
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
    bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
    detail:plan(detail,3,[10,10]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null})),confirmedAt:'2026-12-23T01:00:00.000Z'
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
    readLiveSnapshot:async()=>({frozenBasis:basePlan.frozenBasis,hasDirtyDraft:false,fullConfigs:rows}),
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
      // 原生端依配置图位解析规格，不从请求读取业务 SKU。对账返回同一完整清单。
      const expectedSkus=pickedConfigs.map(c=>({skuId:c.skuId,specDetailIds:['v-'+c.skuId]}));
      return {
       status:'submitted_by_user',exposedToUser:true,
       beforeDetailKeys:savedRec.detail.map(d=>replaceImageKey(d.url)),
       afterDetailKeys:afterKeys,
       detailReplaced:req.detailOps.map(op=>({position:op.position,newUrl:`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${op.position-1}.png`,newKey:replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/new_${op.position-1}.png`)})),
       skuReplaced:req.skuOps.map(op=>{
        const skuId=rows.find(c=>c.id===op.configId).skuId;
        const u=`https://p3-aio.ecombdimg.com/ecom-shop-material/new_sku_${skuId}.png`;
        return {skuId,specValueId:'v-'+skuId,oldImgKey:'https://p3-aio.ecombdimg.com/ecom-shop-material/old_sku.png',newImgKey:replaceImageKey(u)};
       }),
       expectedSkuIds:expectedSkus.map(s=>s.skuId),
       expectedSkus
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

  assert.equal(setupRes.onHistoryCardPickBtnHidden,false,'待换历史任务可重新关联已校验的最新导出图');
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
  assert.equal(raceCheck.hiddenAgainOnHist,false);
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
    blockers:ctrl.getCurrentJob().links[0]?.blockers,
    builtinRenderCalls:getBuiltinRenderCalls(),
    stagedCalls,takeoverCalls,storedAfterRun,
    latestStored:storedList[0]?{source:storedList[0].source,folderName:storedList[0].folderName,status:storedList[0].links?.[0]?.status}:null
   };
  });
  assert.equal(runResult.disabledBefore,true,'部分匹配未勾选确认前禁止开始换图');
  assert.equal(runResult.disabledAfter,false);
  assert.equal(runResult.finalStatus,'committed',JSON.stringify(runResult.blockers));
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

test('主卡 507 散图保护：含自定义编号链接无有效导出清单时整链停止回退，带完整 v2 清单精确放行，正常链接不受影响',()=>{
 const spuCustom='3819083981337526507';
 const spuNormal='3819083981337526508';
 const customRows=[
  {id:'cust-1',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spuCustom,spu:spuCustom,skuId:'507001',name:'主推A',version:'旗舰版',shortName:'主推A：14600KF+5060Ti丨旗舰版',price:5499,nasVersion:2,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'cust-2',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spuCustom,spu:spuCustom,skuId:'507002',name:'配置2',version:'豪华版',shortName:'配置2：14600KF+5060丨豪华版',price:4999,nasVersion:2,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'cust-3',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spuCustom,spu:spuCustom,skuId:'507003',name:'配置3',version:'进阶版',shortName:'配置3：14600KF+4060丨进阶版',price:4599,nasVersion:2,workspaceOrder:3,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]}
 ];
 const normalRows=[
  {id:'norm-1',shopId:'intel',productId:'wb-norm',product:'标准三套'+spuNormal,spu:spuNormal,skuId:'508001',name:'配置1',version:'标准版',shortName:'配置1：14490F+5060丨标准版',price:3999,nasVersion:1,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14490F',qty:1,goodsId:'2'}]},
  {id:'norm-2',shopId:'intel',productId:'wb-norm',product:'标准三套'+spuNormal,spu:spuNormal,skuId:'508002',name:'配置2',version:'进阶版',shortName:'配置2：14600KF+5060丨进阶版',price:4399,nasVersion:1,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'norm-3',shopId:'intel',productId:'wb-norm',product:'标准三套'+spuNormal,spu:spuNormal,skuId:'508003',name:'配置3',version:'豪华版',shortName:'配置3：14700KF+5060Ti丨豪华版',price:5299,nasVersion:1,workspaceOrder:3,parts:[{slot:'CPU',name:'i7-14700KF',qty:1,goodsId:'3'}]},
  // 跳过的升级展示页不应使全标准配置链接被误判为自定义编号
  {id:'norm-up',shopId:'intel',productId:'wb-norm',product:'标准三套'+spuNormal,spu:spuNormal,skuId:'',name:'颜值升级包',version:'',shortName:'颜值升级包',price:0,nasVersion:1,workspaceOrder:4,parts:[]}
 ];
 const [pCustom]=products(customRows,SHOP_INTEL);
 const [pNormal]=products(normalRows,SHOP_INTEL);
 const recCustom={
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,
  workbenchProductId:pCustom.workbenchProductId,doudianProductId:spuCustom,productId:spuCustom,spu:spuCustom,actualSpu:spuCustom,
  start:3,counts:[3,0],skippedConfigIds:[],
  detail:Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/cust_${i+1}.png`,pending:false})),
  confirmedAt:'2026-12-28T01:00:00.000Z'
 };
 const recNormal={
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,
  workbenchProductId:pNormal.workbenchProductId,doudianProductId:spuNormal,productId:spuNormal,spu:spuNormal,actualSpu:spuNormal,
  start:3,counts:[3,0],skippedConfigIds:['norm-up'],
  detail:Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/norm_${i+1}.png`,pending:false})),
  confirmedAt:'2026-12-28T01:00:00.000Z'
 };
 const customProd={...pCustom,record:recCustom};
 const normalProd={...pNormal,record:recNormal};
 const h1='a'.repeat(64),h2='b'.repeat(64),h3='c'.repeat(64),hn1='d'.repeat(64),hn2='e'.repeat(64),hn3='f'.repeat(64);

 // 场景 1（核心反例）：局部导出 [c1="主推A", c3="配置3"] 产出 1_配置3.png 与 2_配置2.png（无导出清单.json）
 // 必须整链阻断（custom_name_requires_manifest），匹配数=0，c2 绝不被静默错配
 const partialLoose=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:`海景房主推${spuCustom}_配置图`,
  manifests:[],
  images:[
   {relPath:'配置图/1_配置3.png',assetId:'p1',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/2_配置2.png',assetId:'p2',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(partialLoose.ok,true);
 assert.equal(partialLoose.totals.links,0,'局部散图缺清单必须整链停止匹配');
 assert.equal(partialLoose.totals.detailImages,0);
 assert.equal(partialLoose.matchedByProduct.size,0,'c2 绝不得被静默错配');
 assert.ok(partialLoose.blockedItems.some(b=>b.code==='custom_name_requires_manifest'&&b.workbenchProductId==='wb-cust'));
 assert.ok(partialLoose.warnings.some(w=>w.includes('自定义配置编号')&&w.includes('导出清单.json')));

 // 场景 2：全量散图无清单导入 -> 整链阻断、匹配数为 0、提示带完整导出清单.json 重导
 const fullLoose=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'散图根目录',
  manifests:[],
  images:[
   {relPath:`海景房主推${spuCustom}_配置图/1_配置1.png`,assetId:'f1',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:`海景房主推${spuCustom}_配置图/2_配置2.png`,assetId:'f2',sha256:h2,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:`海景房主推${spuCustom}_配置图/3_配置3.png`,assetId:'f3',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(fullLoose.ok,true);
 assert.equal(fullLoose.totals.links,0);
 assert.equal(fullLoose.totals.detailImages,0);
 assert.ok(fullLoose.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 // 场景 3：旧清单无配置 ID（!ent.id）-> 整链阻断、匹配数为 0，绝不回退猜编号
 const legacyNoId=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'旧版导出目录',
  manifests:[{
   relPath:'导出清单.json',
   data:{
    schemaVersion:1,shopId:'intel',
    entries:[
     {file:'配置图/1_配置3.png',layout:'long',product:customProd.name,config:'配置3'},
     {file:'配置图/2_配置2.png',layout:'long',product:customProd.name,config:'配置2'}
    ]
   }
  }],
  images:[
   {relPath:'配置图/1_配置3.png',assetId:'l1',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/2_配置2.png',assetId:'l2',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(legacyNoId.ok,true);
 assert.equal(legacyNoId.totals.links,0,'旧清单缺少配置 ID 必须整链阻断');
 assert.equal(legacyNoId.totals.detailImages,0);
 assert.ok(legacyNoId.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 // 场景 4a：损坏 JSON 清单 -> 整链阻断、匹配数为 0
 const brokenJson=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:`海景房主推${spuCustom}_配置图`,
  manifests:[{relPath:'导出清单.json',data:'{broken json',error:'SyntaxError'}],
  images:[
   {relPath:'配置图/1_配置3.png',assetId:'b1',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(brokenJson.totals.links,0,'损坏清单必须整链停止匹配');
 assert.ok(brokenJson.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 // 场景 4b：旧版 v1 清单虽含 id 但缺 sha256/configDigest -> 整链停止匹配
 const legacyV1MissingDigest=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'旧v1清单',
  manifests:[{
   relPath:'导出清单.json',
   data:{
    schemaVersion:1,shopId:'intel',
    entries:[{file:'配置图/1_配置1.png',id:'cust-1',kind:'config',layout:'long',product:customProd.name}]
   }
  }],
  images:[
   {relPath:'配置图/1_配置1.png',assetId:'v1-1',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(legacyV1MissingDigest.totals.links,0,'旧版 v1 缺摘要清单不得放行自定义编号链接');
 assert.ok(legacyV1MissingDigest.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 // 场景 4c：部分清单（v2 清单仅登记 c1，同目录混入未登记散图 2_配置2.png）-> 清理已累积部分结果，整链停止匹配
 const partialManifestWithLoose=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:'配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'配置图/1_配置1.png',config:{...customRows[0],layout:'long'}},{sha256:h1})}
  ]
 });
 const mixedPartial=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'部分清单混散图',
  manifests:[{relPath:'导出清单.json',data:partialManifestWithLoose}],
  images:[
   {relPath:'配置图/1_配置1.png',assetId:'m1',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/2_配置2.png',assetId:'m2',sha256:h2,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(mixedPartial.totals.links,0,'部分清单混入未登记散图必须清理部分匹配并整链停止');
 assert.equal(mixedPartial.totals.detailImages,0);
 assert.ok(mixedPartial.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 // 场景 5：携带完整有效 v2 导出清单.json（含全量导出与局部勾选 [c1, c3] 导出）-> 100% 精确按 configId 匹配成功
 const v2PartialOnly=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:'配置图/1_配置3.png',manifestMeta:buildExportManifestMeta({name:'配置图/1_配置3.png',config:{...customRows[2],layout:'long'}},{sha256:h3})},
   {name:'配置图/2_配置2.png',manifestMeta:buildExportManifestMeta({name:'配置图/2_配置2.png',config:{...customRows[0],layout:'long'}},{sha256:h1})}
  ]
 });
 const okPartialV2=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'局部勾选v2导出',
  manifests:[{relPath:'导出清单.json',data:v2PartialOnly}],
  images:[
   {relPath:'配置图/1_配置3.png',assetId:'ok-c3',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/2_配置2.png',assetId:'ok-c1',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(okPartialV2.ok,true);
 assert.equal(okPartialV2.usedV2Manifest,true);
 assert.equal(okPartialV2.hasAmbiguity,false);
 assert.equal(okPartialV2.totals.links,1);
 assert.equal(okPartialV2.totals.detailImages,2);
 const okBucket=okPartialV2.matchedByProduct.get('wb-cust');
 assert.equal(okBucket.detailByConfigId.get('cust-1').assetId,'ok-c1','主推A 应按 configId 精确绑定 ok-c1');
 assert.equal(okBucket.detailByConfigId.get('cust-3').assetId,'ok-c3','配置3 应按 configId 精确绑定 ok-c3');
 assert.equal(okBucket.detailByConfigId.has('cust-2'),false,'未勾选的配置2 不应被命中');

 const v2Full=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:'配置图/1_配置1.png',manifestMeta:buildExportManifestMeta({name:'配置图/1_配置1.png',config:{...customRows[0],layout:'long'}},{sha256:h1})},
   {name:'配置图/2_配置2.png',manifestMeta:buildExportManifestMeta({name:'配置图/2_配置2.png',config:{...customRows[1],layout:'long'}},{sha256:h2})},
   {name:'配置图/3_配置3.png',manifestMeta:buildExportManifestMeta({name:'配置图/3_配置3.png',config:{...customRows[2],layout:'long'}},{sha256:h3})}
  ]
 });
 const okFullV2=matchExternalExportFolder({
  shopId:'intel',products:[customProd],fullConfigs:customRows,folderName:'全量v2导出',
  manifests:[{relPath:'导出清单.json',data:v2Full}],
  images:[
   {relPath:'配置图/1_配置1.png',assetId:'full-1',sha256:h1,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/2_配置2.png',assetId:'full-2',sha256:h2,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:'配置图/3_配置3.png',assetId:'full-3',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(okFullV2.ok,true);
 assert.equal(okFullV2.hasAmbiguity,false);
 assert.equal(okFullV2.totals.detailImages,3);

 // 场景 6：同批/同目录中另一条全为 配置1..3（含跳过升级页）的正常链接在无清单时照常匹配，仅阻断自定义编号链接
 const mixedLinksNoManifest=matchExternalExportFolder({
  shopId:'intel',products:[customProd,normalProd],fullConfigs:[...customRows,...normalRows],folderName:'多链接混合散图',
  manifests:[],
  images:[
   {relPath:`海景房主推${spuCustom}_配置图/1_配置3.png`,assetId:'x1',sha256:h3,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:`标准三套${spuNormal}_配置图/1_配置1.png`,assetId:'n1',sha256:hn1,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:`标准三套${spuNormal}_配置图/2_配置2.png`,assetId:'n2',sha256:hn2,width:1000,height:1396,bytes:240000,mime:'image/png'},
   {relPath:`标准三套${spuNormal}_配置图/3_配置3.png`,assetId:'n3',sha256:hn3,width:1000,height:1396,bytes:240000,mime:'image/png'}
  ]
 });
 assert.equal(mixedLinksNoManifest.ok,true);
 assert.equal(mixedLinksNoManifest.totals.links,1,'仅放行正常链接，自定义编号链接整链阻断');
 assert.equal(mixedLinksNoManifest.matchedByProduct.has('wb-cust'),false);
 assert.equal(mixedLinksNoManifest.matchedByProduct.has('wb-norm'),true);
 assert.equal(mixedLinksNoManifest.matchedByProduct.get('wb-norm').detailCount,3);
 assert.ok(mixedLinksNoManifest.blockedItems.some(b=>b.code==='custom_name_requires_manifest'&&b.workbenchProductId==='wb-cust'));
});

test('主卡 507 实机 UI 提示：自定义编号链接散图导入被整链阻断时直接透出明确清单提示',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1280,height:800}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body><div id="host"></div></body></html>'});
    return;
   }
   const rel=u.pathname.replace(/^\//,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  await page.goto('https://test.invalid/');

  const toastMsg=await page.evaluate(async()=>{
   const {products}=await import('https://test.invalid/detail-map-model.js');
   const {createReplaceTaskController}=await import('https://test.invalid/detail-replace-ui.js');
   const {createMemoryReplaceStore}=await import('https://test.invalid/detail-replace-store.js');
   const host=document.getElementById('host');
   const root=host.attachShadow({mode:'open'});
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const spu='3819083981337526507';
   const rows=[
    {id:'c1',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spu,spu,skuId:'507001',name:'主推A',version:'旗舰版',price:5499,nasVersion:1,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
    {id:'c2',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spu,spu,skuId:'507002',name:'配置2',version:'豪华版',price:4999,nasVersion:1,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
    {id:'c3',shopId:'intel',productId:'wb-cust',product:'海景房主推'+spu,spu,skuId:'507003',name:'配置3',version:'进阶版',price:4599,nasVersion:1,workspaceOrder:3,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]}
   ];
   const [p]=products(rows,shop);
   const record={
    schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:'wb-cust',
    doudianProductId:spu,productId:spu,spu,actualSpu:spu,start:3,counts:[3,0],skippedConfigIds:[],
    detail:Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/cust_${i+1}.png`,pending:false})),
    confirmedAt:'2026-12-28T01:00:00.000Z'
   };
   const toasts=[];
   const store=createMemoryReplaceStore();
   const ctrl=createReplaceTaskController({
    mountRoot:root,
    shop:()=>shop,
    readFullConfigs:()=>rows,
    readDirtyDraftIds:()=>[],
    readSavedRecord:async()=>structuredClone(record),
    saveDetailMapRecord:async(_l,next)=>structuredClone(next),
    renderReplaceAssets:async()=>new Map(),
    toast:m=>toasts.push(String(m||'')),
    storeFactory:()=>store,
    invoke:async payload=>{
     if(payload.action==='replace-read-intents')return {intents:[]};
     if(payload.action==='replace-cleanup-staging'||payload.action==='replace-clear-intent')return {ok:true};
     if(payload.action==='replace-pick-external-folder'){
      return {
       selectionId:'sel-loose-507',
       folderName:`海景房主推${spu}_配置图`,
       folderPath:'D:\\mock\\loose-507',
       manifests:[],
       images:[
        {relPath:'配置图/1_配置3.png',assetId:'a1',sha256:'a'.repeat(64),width:1000,height:1396,bytes:240000,mime:'image/png'},
        {relPath:'配置图/2_配置2.png',assetId:'a2',sha256:'b'.repeat(64),width:1000,height:1396,bytes:240000,mime:'image/png'}
       ]
      };
     }
     return {ok:true};
    }
   });
   await ctrl.openDialog({productsList:[{...p,record}],fullConfigs:rows});
   const dlg=root.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-new-task')?.click();
   await new Promise(r=>setTimeout(r,30));
   const pickBtn=dlg.querySelector('#ddr-pick-folder');
   if(!pickBtn)throw Error('未找到外部文件夹选择按钮');
   pickBtn.click();
   await new Promise(r=>setTimeout(r,150));
   return toasts.at(-1)||'';
  });
  assert.match(toastMsg,/自定义配置编号/);
  assert.match(toastMsg,/导出清单\.json/);
  assert.doesNotMatch(toastMsg,/目录层级无法识别|文件名中的配置编号与已定位配置不匹配/);
 }finally{
  await browser.close();
 }
});

test('主卡 507 混合导入逐链接隔离：单图哈希/摘要/归属/图种失效整链归零、总目录部分清单不误拦标准链接子目录、双链完整 v2 精准 2+3',()=>{
 const spuCustom='3819083981337526509';
 const spuNormal='3819083981337526510';
 const customRows=[
  {id:'mix-c1',shopId:'intel',productId:'wb-mix-c',product:'自定义混导'+spuCustom,spu:spuCustom,skuId:'509001',name:'工作室限定',version:'旗舰版',shortName:'工作室限定：14600KF+5060Ti丨旗舰版',price:5699,nasVersion:2,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'mix-c2',shopId:'intel',productId:'wb-mix-c',product:'自定义混导'+spuCustom,spu:spuCustom,skuId:'509002',name:'配置2',version:'豪华版',shortName:'配置2：14600KF+5060丨豪华版',price:4999,nasVersion:2,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'mix-c3',shopId:'intel',productId:'wb-mix-c',product:'自定义混导'+spuCustom,spu:spuCustom,skuId:'509003',name:'配置3',version:'进阶版',shortName:'配置3：14600KF+4060丨进阶版',price:4599,nasVersion:2,workspaceOrder:3,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]}
 ];
 const normalRows=[
  {id:'mix-n1',shopId:'intel',productId:'wb-mix-n',product:'标准混导'+spuNormal,spu:spuNormal,skuId:'510001',name:'配置1',version:'标准版',shortName:'配置1：14490F+5060丨标准版',price:3999,nasVersion:1,workspaceOrder:1,parts:[{slot:'CPU',name:'i5-14490F',qty:1,goodsId:'2'}]},
  {id:'mix-n2',shopId:'intel',productId:'wb-mix-n',product:'标准混导'+spuNormal,spu:spuNormal,skuId:'510002',name:'配置2',version:'进阶版',shortName:'配置2：14600KF+5060丨进阶版',price:4399,nasVersion:1,workspaceOrder:2,parts:[{slot:'CPU',name:'i5-14600KF',qty:1,goodsId:'1'}]},
  {id:'mix-n3',shopId:'intel',productId:'wb-mix-n',product:'标准混导'+spuNormal,spu:spuNormal,skuId:'510003',name:'配置3',version:'豪华版',shortName:'配置3：14700KF+5060Ti丨豪华版',price:5299,nasVersion:1,workspaceOrder:3,parts:[{slot:'CPU',name:'i7-14700KF',qty:1,goodsId:'3'}]}
 ];
 const [pCustom]=products(customRows,SHOP_INTEL);
 const [pNormal]=products(normalRows,SHOP_INTEL);
 const makeRec=(p,spu)=>({
  schema:'doudian.detail-map.v1',shopId:'intel',shop:SHOP_INTEL.name,
  workbenchProductId:p.workbenchProductId,doudianProductId:spu,productId:spu,spu,actualSpu:spu,
  start:3,counts:[3,0],skippedConfigIds:[],
  detail:Array.from({length:8},(_,i)=>({position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${spu}_${i+1}.png`,pending:false})),
  confirmedAt:'2026-12-28T01:00:00.000Z'
 });
 const customProd={...pCustom,record:makeRec(pCustom,spuCustom)};
 const normalProd={...pNormal,record:makeRec(pNormal,spuNormal)};
 const allProducts=[customProd,normalProd];
 const allRows=[...customRows,...normalRows];

 const hc1='1'.repeat(64),hc3='3'.repeat(64),hcWrong='9'.repeat(64);
 const hn1='4'.repeat(64),hn2='5'.repeat(64),hn3='6'.repeat(64);
 const customDir=`自定义混导${spuCustom}_配置图`;
 const normalDir=`标准混导${spuNormal}_配置图`;
 const fiveImages=[
  {relPath:`${customDir}/1_配置3.png`,assetId:'c-img-3',sha256:hc3,width:1000,height:1396,bytes:240000,mime:'image/png'},
  {relPath:`${customDir}/2_配置1.png`,assetId:'c-img-1',sha256:hc1,width:1000,height:1396,bytes:240000,mime:'image/png'},
  {relPath:`${normalDir}/1_配置1.png`,assetId:'n-img-1',sha256:hn1,width:1000,height:1396,bytes:240000,mime:'image/png'},
  {relPath:`${normalDir}/2_配置2.png`,assetId:'n-img-2',sha256:hn2,width:1000,height:1396,bytes:240000,mime:'image/png'},
  {relPath:`${normalDir}/3_配置3.png`,assetId:'n-img-3',sha256:hn3,width:1000,height:1396,bytes:240000,mime:'image/png'}
 ];

 // 场景 1（单图哈希不符整链归零）：自定义链接 2 图 + v2 清单（第 1 项完整、第 2 项 sha256_mismatch）+ 标准链接 3 张散图 -> 精确 0 + 3
 const badShaManifest=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:'1_配置3.png',manifestMeta:buildExportManifestMeta({name:'1_配置3.png',config:{...customRows[2],layout:'long'}},{sha256:hc3})},
   {name:'2_配置1.png',manifestMeta:buildExportManifestMeta({name:'2_配置1.png',config:{...customRows[0],layout:'long'}},{sha256:hcWrong})}
  ]
 });
 const resShaMismatch=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合导入_哈希不符',
  manifests:[{relPath:`${customDir}/导出清单.json`,data:badShaManifest}],
  images:fiveImages
 });
 assert.equal(resShaMismatch.ok,true);
 assert.equal(resShaMismatch.totals.links,1,'自定义链接单图哈希不符须整链归零，仅保留标准链接');
 assert.equal(resShaMismatch.totals.detailImages,3);
 assert.equal(resShaMismatch.matchedByProduct.has('wb-mix-c'),false,'自定义链接必须归零（0 张），不得残留第 1 项');
 assert.equal(resShaMismatch.matchedByProduct.get('wb-mix-n')?.detailCount,3,'相邻标准编号链接必须完整匹配 3 张');
 assert.ok(resShaMismatch.blockedItems.some(b=>b.code==='sha256_mismatch'&&b.workbenchProductId==='wb-mix-c'),'应保留原 sha256_mismatch 明细错误');
 assert.ok(resShaMismatch.blockedItems.some(b=>b.code==='custom_name_requires_manifest'&&b.workbenchProductId==='wb-mix-c'),'应同步记录整链阻断 custom_name_requires_manifest');

 // 同步验证 config_digest_mismatch / ownership_conflict / kind_invalid 同样使自定义编号链接整链归零，不影响标准链接 3 张
 const badDigestManifest=structuredClone(badShaManifest);
 badDigestManifest.entries[1].sha256=hc1;
 badDigestManifest.entries[1].configDigest='deadbeef'.repeat(8);
 const resDigestMismatch=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合导入_摘要不符',
  manifests:[{relPath:`${customDir}/导出清单.json`,data:badDigestManifest}],
  images:fiveImages
 });
 assert.equal(resDigestMismatch.matchedByProduct.has('wb-mix-c'),false,'config_digest_mismatch 须使自定义链接整链归零');
 assert.equal(resDigestMismatch.matchedByProduct.get('wb-mix-n')?.detailCount,3);
 assert.ok(resDigestMismatch.blockedItems.some(b=>b.code==='config_digest_mismatch'));
 assert.ok(resDigestMismatch.blockedItems.some(b=>b.code==='custom_name_requires_manifest'));

 const badOwnerManifest=structuredClone(badShaManifest);
 badOwnerManifest.entries[1].sha256=hc1;
 badOwnerManifest.entries[1].productId='wb-wrong-product';
 const resOwnerConflict=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合导入_归属冲突',
  manifests:[{relPath:`${customDir}/导出清单.json`,data:badOwnerManifest}],
  images:fiveImages
 });
 assert.equal(resOwnerConflict.matchedByProduct.has('wb-mix-c'),false,'ownership_conflict 须使自定义链接整链归零');
 assert.equal(resOwnerConflict.matchedByProduct.get('wb-mix-n')?.detailCount,3);
 assert.ok(resOwnerConflict.blockedItems.some(b=>b.code==='ownership_conflict'));

 const badKindManifest=structuredClone(badShaManifest);
 badKindManifest.entries[1].sha256=hc1;
 badKindManifest.entries[1].kind='unknown';
 badKindManifest.entries[1].layout='unknown';
 const resKindInvalid=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合导入_图种无效',
  manifests:[{relPath:`${customDir}/导出清单.json`,data:badKindManifest}],
  images:fiveImages
 });
 assert.equal(resKindInvalid.matchedByProduct.has('wb-mix-c'),false,'kind_invalid 须使自定义链接整链归零');
 assert.equal(resKindInvalid.matchedByProduct.get('wb-mix-n')?.detailCount,3);
 assert.ok(resKindInvalid.blockedItems.some(b=>b.code==='kind_invalid'));

 // 场景 2（总目录部分清单不误拦标准链接子目录）：总目录（mfDir=''）放 v2 清单仅登记自定义链接第 1 张，标准链接 3 张在带明确 SPU/链接名的独立子目录 -> 精确 0 + 3
 const rootPartialManifest=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:`${customDir}/1_配置3.png`,manifestMeta:buildExportManifestMeta({name:`${customDir}/1_配置3.png`,config:{...customRows[2],layout:'long'}},{sha256:hc3})}
  ]
 });
 const resRootPartial=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合总目录_部分清单',
  manifests:[{relPath:'导出清单.json',data:rootPartialManifest}],
  images:fiveImages
 });
 assert.equal(resRootPartial.ok,true);
 assert.equal(resRootPartial.totals.links,1,'总目录部分清单不得误拦未覆盖的标准编号链接子目录');
 assert.equal(resRootPartial.totals.detailImages,3);
 assert.equal(resRootPartial.matchedByProduct.has('wb-mix-c'),false,'自定义链接混入未登记散图必须整链归零（0 张）');
 assert.equal(resRootPartial.matchedByProduct.get('wb-mix-n')?.detailCount,3,'标准编号链接子目录 3 张散图必须正常匹配');
 assert.equal(resRootPartial.blockedItems.some(b=>b.code==='unlisted_in_v2_manifest'),false,'未覆盖标准链接子目录不得被误判为 unlisted_in_v2_manifest');
 assert.ok(resRootPartial.blockedItems.some(b=>b.code==='custom_name_requires_manifest'&&b.workbenchProductId==='wb-mix-c'));

 // 场景 3（双链接完整有效 v2 清单对照）：双链接均带完整有效 v2 清单 -> 精确 2 + 3，自定义链接未选配置（mix-c2）不被填入
 const fullDualManifest=buildExportManifest({
  report:{shopId:'intel',shop:SHOP_INTEL.name},
  deliveredItems:[
   {name:`${customDir}/1_配置3.png`,manifestMeta:buildExportManifestMeta({name:`${customDir}/1_配置3.png`,config:{...customRows[2],layout:'long'}},{sha256:hc3})},
   {name:`${customDir}/2_配置1.png`,manifestMeta:buildExportManifestMeta({name:`${customDir}/2_配置1.png`,config:{...customRows[0],layout:'long'}},{sha256:hc1})},
   {name:`${normalDir}/1_配置1.png`,manifestMeta:buildExportManifestMeta({name:`${normalDir}/1_配置1.png`,config:{...normalRows[0],layout:'long'}},{sha256:hn1})},
   {name:`${normalDir}/2_配置2.png`,manifestMeta:buildExportManifestMeta({name:`${normalDir}/2_配置2.png`,config:{...normalRows[1],layout:'long'}},{sha256:hn2})},
   {name:`${normalDir}/3_配置3.png`,manifestMeta:buildExportManifestMeta({name:`${normalDir}/3_配置3.png`,config:{...normalRows[2],layout:'long'}},{sha256:hn3})}
  ]
 });
 const resDualFull=matchExternalExportFolder({
  shopId:'intel',products:allProducts,fullConfigs:allRows,folderName:'混合双链_完整v2',
  manifests:[{relPath:'导出清单.json',data:fullDualManifest}],
  images:fiveImages
 });
 assert.equal(resDualFull.ok,true);
 assert.equal(resDualFull.usedV2Manifest,true);
 assert.equal(resDualFull.hasAmbiguity,false);
 assert.equal(resDualFull.totals.links,2);
 assert.equal(resDualFull.totals.detailImages,5);
 const cBucket=resDualFull.matchedByProduct.get('wb-mix-c');
 const nBucket=resDualFull.matchedByProduct.get('wb-mix-n');
 assert.equal(cBucket?.detailCount,2,'自定义链接应精确匹配 2 张');
 assert.equal(cBucket?.detailByConfigId.get('mix-c1')?.assetId,'c-img-1');
 assert.equal(cBucket?.detailByConfigId.get('mix-c3')?.assetId,'c-img-3');
 assert.equal(cBucket?.detailByConfigId.has('mix-c2'),false,'自定义链接未选配置 mix-c2 绝不被填入');
 assert.equal(nBucket?.detailCount,3,'标准链接应精确匹配 3 张');
});

test('CR680 配置16两图按最新配置摘要入队，同目录过期图只隔离对应项',()=>{
 const {rows,product}=makeS960Fixture(16);
 const cfg=rows.at(-2),other=rows.at(-1);
 const p={...product,name:'CR680 3861026087366689235'};
 const latest={...cfg,nasVersion:4,parts:cfg.parts.map((part,i)=>i?part:{...part,name:'新处理器'})};
 const records=[...rows.slice(0,-2),latest,other];
 function scan(entries){
  return matchExternalExportFolder({shopId:'intel',products:[p],fullConfigs:records,
   manifests:[{relPath:'导出清单.json',data:buildExportManifest({report:{shopId:'intel'},deliveredItems:entries.map(({meta})=>({name:meta.file,manifestMeta:meta}))})}],
   images:entries.map(({meta},i)=>({relPath:meta.file,sha256:meta.sha256,assetId:'asset-'+i,
    width:meta.kind==='sku'?1400:1000,height:meta.kind==='sku'?1400:1300,bytes:240000,mime:'image/png'}))});
 }
 const image=(config,kind)=>{
  const name='CR680_'+(kind==='sku'?'sku图/':'配置图/')+config.id+'.png';
  return {meta:buildExportManifestMeta({name,config:{...config,layout:kind==='sku'?'square':'long',skuMode:'dedicated'}},{sha256:String(kind==='sku'?2:1).repeat(64)})};
 };
 const stale=scan([image(cfg,'config'),image(cfg,'sku')]);
 assert.equal(stale.totals.links,0);
 assert.equal(stale.blockedItems.filter(b=>b.code==='config_digest_mismatch').length,2);
 const mixed=scan([image(latest,'config'),image(latest,'sku'),image({...other,nasVersion:2},'config')]);
 assert.equal(mixed.totals.detailImages,1);
 assert.equal(mixed.totals.skuImages,1);
 assert.equal(mixed.blockedItems.filter(b=>b.code==='config_digest_mismatch').length,1);
 assert.deepEqual([...mixed.matchedByProduct.get(cfg.productId).matchedConfigIds],[cfg.id]);
});


test('CR680 已存原任务接收最新双图，复用原图位与任务号，重开已发任务不再执行',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(()=>browser.close());
 const page=await browser.newPage();
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url());
  if(url.origin!=='https://fixture.invalid')return route.abort();
  if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<div id="host"></div>'});
  if(!/^\/[\w-]+\.(?:js|css)$/.test(url.pathname))return route.abort();
  return route.fulfill({contentType:url.pathname.endsWith('.css')?'text/css':'text/javascript',
   body:fs.readFileSync(new URL('../public/workbench'+url.pathname,import.meta.url))});
 });
 await page.goto('https://fixture.invalid/');
 const fixture=makeS960Fixture(16);
 await page.evaluate(async({literal})=>{
  const {createReplaceTaskController}=await import('/detail-replace-ui.js');
  const {createMemoryReplaceStore}=await import('/detail-replace-store.js');
  const {plan,orderedActiveConfigs}=await import('/detail-map-model.js');
  const {buildFrozenLinkPlan,createReplaceJob}=await import('/detail-replace-model.js');
  const {buildExportManifest,buildExportManifestMeta}=await import('/image-export-manifest.js');
  const {rows,product:p,record}=literal;
  const shop={id:'intel',name:'英特尔官方旗舰店'};
  const cfg=rows.at(-2);
  const active=orderedActiveConfigs(p);
  record.detail=plan(record.detail,record.start,record.counts).map((slot,i)=>({...record.detail[i],...slot,configId:slot.number?active[slot.number-1].id:null}));
  record.bindingConfigs=p.configs.map(c=>({id:c.id}));
  p.record=record;
  const prepared=buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord:record,
   candidate:{shopId:shop.id,workbenchProductId:p.workbenchProductId,configIds:[cfg.id],skuMode:'dedicated'},
   wantDetail:true,wantSku:true});
  if(!prepared.eligible)throw Error(prepared.blockedReasons.join('；'));
  const job=createReplaceJob({jobId:'cr680-original',shopId:shop.id,shop:shop.name,plans:[prepared],
   mode:'phase2-grayscale',selectedProductIds:[p.workbenchProductId]});
  const store=createMemoryReplaceStore('intel');
  await store.saveJob(job);
  const latest={...cfg,nasVersion:4,parts:cfg.parts.map((part,i)=>i?part:{...part,name:'新处理器'})};
  const configs=rows.map(c=>c.id===cfg.id?latest:c);
  const deliveredItems=['long','square'].map((layout,i)=>{
   const name='CR680_'+(i?'sku图/':'配置图/')+'16_配置16.png';
   return {name,manifestMeta:buildExportManifestMeta({name,config:{...latest,layout,skuMode:'dedicated'}},{sha256:String(i+1).repeat(64)})};
  });
  const scan={folderName:'CR680',folderToken:'fixture-folder',manifests:[{relPath:'导出清单.json',
   data:buildExportManifest({report:{shopId:shop.id},deliveredItems})}],
   images:deliveredItems.map(({name,manifestMeta},i)=>({relPath:name,assetId:'img-'+i,sha256:manifestMeta.sha256,
    width:i?1400:1000,height:i?1400:1300,bytes:240000,mime:'image/png'}))};
  const root=document.getElementById('host').attachShadow({mode:'open'});
  const ran=[];
  const ctrl=createReplaceTaskController({mountRoot:root,shop:()=>shop,storeFactory:()=>store,
   readFullConfigs:()=>configs,readSavedRecord:async()=>structuredClone(record),renderReplaceAssets:()=>{throw Error('禁止用内置图替代外部图');},
   invoke:async({action})=>action==='replace-pick-external-folder'?scan:{intents:[]},
   runner:{runLink:async link=>{ran.push(link);return {...link,status:'committed'};}},
   toast:msg=>window.fixture.toast=msg});
  window.fixture={ctrl,root,store,ran,open:()=>ctrl.openDialog({productsList:[p],fullConfigs:rows}),original:prepared};
  await window.fixture.open();
 },{literal:fixture});
 const selected=await page.evaluate(async()=>{
  const f=window.fixture;
  const button=f.root.querySelector('#ddr-pick-folder');
  if(button.hidden)throw Error('原任务无最新导出入口');
  await button.onclick();
  return {job:await f.store.getJob('cr680-original'),toast:f.toast,original:f.original};
 });
 assert.equal(selected.job.links[0].externalRetry,true,selected.toast);
 assert.deepEqual(selected.job.links[0].targets.map(t=>[t.position,t.wantDetail,t.wantSku]),
  selected.original.targets.map(t=>[t.position,true,true]));
 assert.equal(selected.job.links[0].frozenBasis.configOrder.find(c=>c.id===selected.job.links[0].targets[0].configId).nasVersion,'4');
 await page.evaluate(async()=>{
  const f=window.fixture;
  const confirm=f.root.querySelector('.dd-replace-ext-confirm input');
  if(confirm&&!confirm.checked)confirm.click();
  await f.root.querySelector('#ddr-run').onclick();
  f.root.querySelector('#ddr-close').click();
  await f.open();
 });
 assert.deepEqual(await page.evaluate(async()=>{
  const f=window.fixture;
  return [f.ran.length,f.ctrl.getCurrentJob().jobId,f.root.querySelector('#ddr-run').disabled,
   (await f.store.listJobs('intel')).length];
 }),[1,'cr680-original',true,1]);
});
