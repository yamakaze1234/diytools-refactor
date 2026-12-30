/** 店铺设置 V2 与全店按唯一 SPU 固定每批 30 链接分批导出单元测试（纯合成夹具，不触碰生产与真实平台）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {blankConfig,applyPosterStyle} from '../public/workbench/core.js';
import {normalizeWorkspaceState,shopPalette,shopServiceColor,shopUpgradeColor} from '../public/workbench/shops.js';
import {
 POSTER_PALETTE_KEYS,
 applyShopPosterTemplateToConfig,
 defaultShopPosterPalette,
 defaultShopPosterTemplate,
 normalizePosterShopName,
 normalizeShopPosterTemplate,
 resolveShopPosterDisplayName
} from '../public/workbench/shop-poster-template.js';
import {
 BATCH_LINK_LIMIT,
 buildShopBatchExportPlan,
 createReplaceDraftsFromBatchExport,
 createShopBatchExportRunner,
 extractWrittenRelativePath,
 isExpiredExportSessionError,
 normalizeDirectoryPath,
 sameDirectoryPath
} from '../public/workbench/shop-batch-export.js';
import {sha256HexBytes} from '../public/workbench/image-export-manifest.js';
import {createMemoryReplaceStore} from '../public/workbench/detail-replace-store.js';

function syntheticConfig({id,shopId='intel',productId,productName,spu,skuId,name='配置1',version='标准版',serviceText=null,deletedAt=null,archived=false,productDraft=false,emptyLinkDraft=false,isTemplate=false,productCategory=''}){
 const product={id:productId||`prod-${id}`,name:productName||`测试链接-${productId||id}`,shopId,spu:spu??'',configs:[]};
 const base=blankConfig(null,product,name);
 if(serviceText!==null){
  base.modules=(base.modules||[]).map(m=>m.type==='service'?{...m,text:serviceText}:m);
 }
 return {
  ...base,
  id,
  shopId,
  productId:product.id,
  product:product.name,
  spu:spu??'',
  skuId:skuId||`900000${String(id).replace(/\D/g,'').padStart(4,'0')}`,
  name,
  version,
  shortName:`合成简称-${name}`,
  price:5999,
  parts:[
   {lineId:'p1',slot:'CPU',name:'合成处理器 X1',qty:1,goodsId:'10001',upgrade:'升级说明示例'},
   {lineId:'p2',slot:'显卡',name:'合成显卡 G1',qty:1,goodsId:'10002',upgrade:''}
  ],
  actualParts:[
   {lineId:'p1',slot:'CPU',name:'合成处理器 X1',qty:1,goodsId:'10001'},
   {lineId:'p2',slot:'显卡',name:'合成显卡 G1',qty:1,goodsId:'10002'}
  ],
  ...(deletedAt?{deletedAt}:{}),
  ...(archived?{archived}:{}),
  ...(productDraft?{productDraft}:{}),
  ...(emptyLinkDraft?{emptyLinkDraft}:{}),
  ...(isTemplate?{isTemplate}:{}),
  ...(productCategory?{productCategory}:{})
 };
}

function makeFakePngBytes(tag){
 // 合法 PNG 文件头 + 唯一标识负载，仅用于纯 Node 单测落盘校验
 const header=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 const body=new TextEncoder().encode(tag);
 const out=new Uint8Array(header.length+body.length);
 out.set(header,0);
 out.set(body,header.length);
 return out;
}

test('shop-poster-template：图片显示店名与 ERP 店铺名彻底隔离，严格校验非法字段与色值',()=>{
 assert.equal(normalizePosterShopName('  自定义装机店  ',{strict:true}),'自定义装机店');
 assert.equal(normalizePosterShopName('',{strict:true}),'');
 assert.throws(()=>normalizePosterShopName('a'.repeat(61),{strict:true}),/最多 60 字/);
 assert.throws(()=>normalizePosterShopName('非法\n换行',{strict:true}),/控制字符/);

 // 仅修改 erpShopName 不影响图片显示店名；修改 posterShopName 不影响 erpShopName
 const onlyErp={erpShopName:'DY-ERP映射专用名',posterShopName:''};
 assert.equal(resolveShopPosterDisplayName('intel',onlyErp),'英特尔官方旗舰店');
 const withCustom={erpShopName:'DY-ERP映射专用名',posterShopName:'装机展示旗舰店'};
 assert.equal(resolveShopPosterDisplayName('intel',withCustom),'装机展示旗舰店');
 assert.equal(withCustom.erpShopName,'DY-ERP映射专用名');

 // 默认模板严格对齐三店真实色板与服务条底色
 for(const shopId of ['intel','gigabyte','jonsbo']){
  for(const theme of ['light','dark']){
   const pal=defaultShopPosterPalette(shopId,theme);
   const expected=shopPalette(shopId,theme);
   for(const k of ['bg','panel','text','accent','muted','line']){
    assert.equal(pal[k],expected[k].toLowerCase());
   }
   assert.equal(pal.serviceBg,shopServiceColor(shopId,theme).toLowerCase());
   const tpl=defaultShopPosterTemplate(shopId,theme);
   assert.equal(tpl.upgradeColor,shopUpgradeColor(shopId,theme,pal).toLowerCase());
   assert.deepEqual(normalizeShopPosterTemplate(shopId,tpl,{strict:true}),tpl);
  }
 }

 // 严格拒绝非法颜色、越界字号、非法字重、未知字段与超长页脚
 const valid=defaultShopPosterTemplate('intel','light');
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,palette:{...valid.palette,bg:'not-hex'}},{strict:true}),/颜色/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,upgradeColor:'#12345'},{strict:true}),/颜色/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,upgradeSize:9},{strict:true}),/字号/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,upgradeSize:25},{strict:true}),/字号/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,upgradeWeight:300},{strict:true}),/字重/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,theme:'neon'},{strict:true}),/主题/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,fontFamily:'微软雅黑'},{strict:true}),/字体/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,skuMode:'stretch'},{strict:true}),/SKU/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,caseVisible:'yes'},{strict:true}),/布尔/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,brandText:'b'.repeat(33)},{strict:true}),/品牌标识/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,footerText:'f'.repeat(121)},{strict:true}),/页脚/);
 assert.throws(()=>normalizeShopPosterTemplate('intel',{...valid,customPreset:'forbidden'},{strict:true}),/不允许的字段/);
 assert.equal(POSTER_PALETTE_KEYS.length,7);
});

test('shop-poster-template：跨店隔离、向后兼容及旧配置单独保存服务承诺绝不被误覆写',()=>{
 const legacyCfg=syntheticConfig({
  id:'c-legacy',
  shopId:'intel',
  productId:'p-legacy',
  spu:'8800000001',
  serviceText:'该配置单独保存的服务承诺'
 });
 legacyCfg.theme='dark';
 legacyCfg.shop='原配置保留店名';
 legacyCfg.footer='原页脚保留';

 // 1. 未设置 posterShopName 与 posterTemplate 时，即使传入店铺默认 serviceText，旧配置单独服务承诺也必须 100% 保留
 const untouched=applyShopPosterTemplateToConfig(legacyCfg,{coupon:200,erpShopName:'仅ERP名'},{serviceText:'店铺默认服务承诺'});
 assert.notEqual(untouched,legacyCfg);
 assert.equal(untouched.theme,'dark');
 assert.equal(untouched.shop,'原配置保留店名');
 assert.equal(untouched.footer,'原页脚保留');
 assert.equal(untouched.modules.find(m=>m.type==='service')?.text,'该配置单独保存的服务承诺');

 // 2. 已设置 posterTemplate 时，默认导出（overrideServiceText: false）仍保留旧配置单独服务承诺，仅应用主题/色板/店名
 const darkTpl=defaultShopPosterTemplate('intel','dark');
 darkTpl.skuMode='dedicated';
 darkTpl.upgradeSize=18;
 darkTpl.upgradeWeight=700;
 darkTpl.caseVisible=false;
 darkTpl.showAddons=false;
 darkTpl.footerText='自定义页脚说明';
 const styledKeepCustom=applyShopPosterTemplateToConfig(
  legacyCfg,
  {posterShopName:'新图片展示店名',posterTemplate:darkTpl},
  {serviceText:'店铺默认服务承诺'}
 );
 assert.equal(styledKeepCustom.shop,'新图片展示店名');
 assert.equal(styledKeepCustom.theme,'dark');
 assert.equal(styledKeepCustom.skuMode,'dedicated');
 assert.equal(styledKeepCustom.upgradeSize,18);
 assert.equal(styledKeepCustom.upgradeWeight,700);
 assert.equal(styledKeepCustom.caseVisible,false);
 assert.equal(styledKeepCustom.footer,'自定义页脚说明');
 assert.equal(styledKeepCustom.modules.find(m=>m.type==='addons')?.visible,false);
 assert.equal(styledKeepCustom.modules.find(m=>m.type==='service')?.text,'该配置单独保存的服务承诺');
 assert.equal(styledKeepCustom.modules.find(m=>m.type==='service')?.background,darkTpl.palette.serviceBg);

 // 3. 显式预览覆盖（overrideServiceText: true，例如 Tab 4 实时预览 Tab 2 草稿）才替换预览副本服务承诺
 const previewOverride=applyShopPosterTemplateToConfig(
  legacyCfg,
  {posterShopName:'新图片展示店名',posterTemplate:darkTpl},
  {serviceText:'实时草稿服务承诺',overrideServiceText:true}
 );
 assert.equal(previewOverride.modules.find(m=>m.type==='service')?.text,'实时草稿服务承诺');

 // 4. 服务承诺为空白的配置允许在副本补填店铺默认服务承诺，且绝不改写原对象
 const blankSvcCfg=syntheticConfig({id:'c-blank-svc',shopId:'intel',productId:'p-b',spu:'8800000002',serviceText:''});
 const filled=applyShopPosterTemplateToConfig(blankSvcCfg,{coupon:0},{serviceText:'店铺默认服务承诺'});
 assert.equal(filled.modules.find(m=>m.type==='service')?.text,'店铺默认服务承诺');
 assert.equal(blankSvcCfg.modules.find(m=>m.type==='service')?.text,'');

 // 原对象未被修改
 assert.equal(legacyCfg.shop,'原配置保留店名');
 assert.equal(legacyCfg.footer,'原页脚保留');
 assert.equal(legacyCfg.modules.find(m=>m.type==='service')?.text,'该配置单独保存的服务承诺');

 // normalizeWorkspaceState 跨店隔离验证
 const ws=normalizeWorkspaceState({
  configs:[],
  shopSettings:{
   intel:{coupon:100,erpShopName:'ERP-INTEL',posterShopName:'图片-INTEL',posterTemplate:darkTpl},
   gigabyte:{coupon:50,erpShopName:'ERP-GIGA'},
   jonsbo:{coupon:0}
  }
 },[]);
 assert.equal(ws.shopSettings.intel.posterShopName,'图片-INTEL');
 assert.equal(ws.shopSettings.intel.erpShopName,'ERP-INTEL');
 assert.equal(ws.shopSettings.intel.posterTemplate.theme,'dark');
 assert.equal(ws.shopSettings.gigabyte.posterShopName,undefined);
 assert.equal(ws.shopSettings.gigabyte.posterTemplate,undefined);
 assert.equal(ws.shopSettings.jonsbo.posterShopName,undefined);
 assert.equal(ws.shopSettings.jonsbo.posterTemplate,undefined);
});

test('shop-batch-export：唯一 SPU 归组与固定每批 30 链接边界（0 / 5 / 30 / 31 / 60 / 61）精确断言',()=>{
 assert.equal(BATCH_LINK_LIMIT,30);
 const cases=[
  {links:0,expected:[]},
  {links:5,expected:[5]},
  {links:30,expected:[30]},
  {links:31,expected:[30,1]},
  {links:60,expected:[30,30]},
  {links:61,expected:[30,30,1]}
 ];

 for(const {links,expected} of cases){
  const configs=[];
  for(let i=0;i<links;i++){
   const spu=`770000000000${String(i+1).padStart(4,'0')}`;
   const count=(i%3)+1;
   for(let j=0;j<count;j++){
    configs.push(syntheticConfig({
     id:`cfg-${links}-${i}-${j}`,
     shopId:'intel',
     productId:`prod-${i}`,
     productName:`合成链接-${i+1}`,
     spu,
     name:`配置${j+1}`
    }));
   }
  }
  const plan=buildShopBatchExportPlan(configs,{shopId:'intel'});
  assert.equal(plan.totalLinks,links,`links=${links}`);
  assert.deepEqual(plan.batches.map(b=>b.linkCount),expected,`batches for links=${links}`);
  assert.equal(plan.totalBatches,expected.length);
  assert.equal(plan.totalConfigs,configs.length);
  assert.equal(plan.totalImages,configs.length*2);
  // 校验任何唯一 SPU 绝不拆跨两批
  const seenSpu=new Set();
  for(const batch of plan.batches){
   for(const link of batch.links){
    assert.equal(seenSpu.has(link.spu),false,`SPU ${link.spu} 跨批重复`);
    seenSpu.add(link.spu);
   }
  }
  assert.equal(seenSpu.size,links);
 }

 // 重复 SPU 合并、无 SPU 兜底、并过滤删除/归档/草稿/模板与其他店铺
 const mixed=[
  syntheticConfig({id:'m1',shopId:'intel',productId:'p-a',productName:'链接A',spu:'910000000001',name:'配置2'}),
  syntheticConfig({id:'m2',shopId:'intel',productId:'p-a2',productName:'链接A',spu:'910000000001',name:'配置1'}),
  syntheticConfig({id:'m3',shopId:'intel',productId:'p-nospu',productName:'无SPU链接',spu:'',name:'配置1'}),
  syntheticConfig({id:'m-del',shopId:'intel',productId:'p-del',spu:'910000000002',deletedAt:'2026-12-01T00:00:00Z'}),
  syntheticConfig({id:'m-draft',shopId:'intel',productId:'p-draft',spu:'910000000003',productDraft:true}),
  syntheticConfig({id:'m-tpl',shopId:'intel',productId:'p-tpl',spu:'910000000004',productCategory:'主机模板'}),
  syntheticConfig({id:'m-other',shopId:'gigabyte',productId:'p-g',spu:'910000000005'})
 ];
 const mixedPlan=buildShopBatchExportPlan(mixed,{shopId:'intel'});
 assert.equal(mixedPlan.totalLinks,2);
 assert.equal(mixedPlan.totalConfigs,3);
 assert.equal(mixedPlan.missingSpuLinks,1);
 assert.equal(mixedPlan.links[0].spu,'910000000001');
 assert.deepEqual(mixedPlan.links[0].configs.map(c=>c.name),['配置1','配置2']);
 assert.equal(mixedPlan.links[1].missingSpu,true);
 assert.equal(mixedPlan.links[1].handoffEligible,false);
 assert.match(mixedPlan.links[1].handoffNote,/未填 SPU/);
});

test('阻塞1回归：失败重试默认直接复用原目录会话，失效重选时严格阻断异目录且不覆盖原目录与清单',async()=>{
 assert.equal(normalizeDirectoryPath('D:\\Exports\\首次所选\\'),'d:/exports/首次所选');
 assert.equal(sameDirectoryPath('D:\\Exports\\首次所选','d:/exports/首次所选/'),true);
 assert.equal(sameDirectoryPath('D:\\Exports\\首次所选','D:\\Exports\\重试所选'),false);

 const configs=[];
 for(let i=0;i<31;i++){
  configs.push(syntheticConfig({
   id:`r-${i+1}`,
   shopId:'intel',
   productId:`rp-${i+1}`,
   productName:`分批测试链接${i+1}`,
   spu:`880000000000${String(i+1).padStart(4,'0')}`,
   name:`配置${i+1}`
  }));
 }
 configs.push(syntheticConfig({
  id:'r-nospu',
  shopId:'intel',
  productId:'rp-nospu',
  productName:'无SPU本地导出链接',
  spu:'',
  name:'配置1'
 }));
 const plan=buildShopBatchExportPlan(configs,{shopId:'intel'});
 assert.deepEqual(plan.batches.map(b=>b.linkCount),[30,2]);

 // 场景 A：默认复用原会话句柄，整个失败→重试周期仅调用 1 次 openFolder，所有文件落在同一原目录
 const renderCalls=new Map();
 const filesByDir=new Map();
 let openCalls=0;
 let finishCalls=0;
 let failOnce=true;
 const firstDir='D:\\VirtualExport\\首次所选';
 const wrongDir='D:\\VirtualExport\\重试所选';

 const createVirtualSession=dir=>{
  const list=filesByDir.get(dir)||[];
  filesByDir.set(dir,list);
  return {
   directory:dir,
   async append(file){
    list.push(file.name);
    return {ok:true,directory:dir,files:[...list]};
   },
   async finish(){
    finishCalls++;
    return {ok:true,directory:dir,files:[...list]};
   }
  };
 };

 const runner=createShopBatchExportRunner(plan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  shopShortName:'英特尔',
  shopSettings:{posterShopName:'测试展示店名',posterTemplate:defaultShopPosterTemplate('intel','light')},
  serviceText:'测试服务承诺',
  renderImage:async(cfg,width)=>{
   const key=`${cfg.id}:${cfg.layout}`;
   renderCalls.set(key,(renderCalls.get(key)||0)+1);
   if(cfg.id==='r-14'&&cfg.layout==='long'&&failOnce){
    failOnce=false;
    throw Error('注入一次渲染失败');
   }
   return {
    overflow:false,
    canvas:{width,height:cfg.layout==='square'?width:1200,pngBytes:makeFakePngBytes(`${cfg.id}:${cfg.layout}:${cfg.shop}`)}
   };
  },
  openFolder:async()=>{
   openCalls++;
   return createVirtualSession(firstDir);
  }
 });

 const first=await runner.start();
 assert.equal(openCalls,1,'首轮只打开一次原目录会话');
 assert.equal(finishCalls,0,'存在失败项时应保留原目录会话句柄不提前结束');
 assert.equal(first.doneConfigs,31);
 assert.equal(first.failedConfigs,1);
 assert.equal(first.directory,firstDir);
 assert.equal(first.batches[0].status,'partial');
 assert.equal(first.batches[1].status,'done');
 assert.equal(first.canRetryFailed,true);

 // 仅重试失败项：直接复用原会话句柄，不再次弹目录选择器
 const retried=await runner.retryFailed();
 assert.equal(openCalls,1,'重试复用原会话，绝不重新弹选择器');
 assert.equal(finishCalls,1,'全部完成后应正常收尾关闭会话');
 assert.equal(retried.completed,true);
 assert.equal(retried.directory,firstDir);
 assert.equal(retried.doneConfigs,32);
 assert.equal(retried.failedConfigs,0);
 for(const cfg of configs){
  if(cfg.id==='r-14'){
   assert.equal(renderCalls.get('r-14:long'),2);
   assert.equal(renderCalls.get('r-14:square'),1);
  }else{
   assert.equal(renderCalls.get(`${cfg.id}:long`),1);
   assert.equal(renderCalls.get(`${cfg.id}:square`),1);
  }
 }
 const writtenInFirst=filesByDir.get(firstDir);
 assert.ok(writtenInFirst.every(p=>p.split('/').length<=3));
 assert.ok(writtenInFirst.includes('第1批/导出清单.json'));
 assert.ok(writtenInFirst.includes('第2批/导出清单.json'));
 assert.ok(writtenInFirst.includes('第1批/导出清单_重试1.json'));

 // 生成第 2 批与第 1 批换图草稿，验证 folderPath 始终指向原目录且全部文件均在原目录
 const store=createMemoryReplaceStore('intel');
 const batch2Draft=await createReplaceDraftsFromBatchExport({shopId:'intel',shopName:'英特尔官方旗舰店',snapshot:retried,batchIndex:2,store});
 assert.equal(batch2Draft.job.folderPath,firstDir);
 assert.equal(batch2Draft.spuCount,1);
 for(const entry of batch2Draft.job.batchExportMeta.manifestEntries){
  assert.ok(writtenInFirst.includes(entry.file),`草稿引用文件必须真实存在于原目录：${entry.file}`);
 }
 const batch1Draft=await createReplaceDraftsFromBatchExport({shopId:'intel',shopName:'英特尔官方旗舰店',snapshot:retried,batchIndex:1,store});
 assert.equal(batch1Draft.job.folderPath,firstDir);
 assert.equal(batch1Draft.spuCount,30);

 // 场景 B：会话句柄失效需重新选择目录时，选错目录必须直接阻断、原目录不被覆盖、新目录零写入，随后选回原目录可正常重试完成
 const smallPlan=buildShopBatchExportPlan([
  syntheticConfig({id:'b1',shopId:'intel',productId:'bp-1',productName:'链接1',spu:'881000000001',name:'配置1'}),
  syntheticConfig({id:'b2',shopId:'intel',productId:'bp-2',productName:'链接2',spu:'881000000002',name:'配置1'})
 ],{shopId:'intel'});
 const dirMapB=new Map();
 let bFailOnce=true;
 let pickIndex=0;
 const pickSequence=[firstDir,wrongDir,firstDir];

 const runnerB=createShopBatchExportRunner(smallPlan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  reuseSession:false,
  renderImage:async(cfg,width)=>{
   if(cfg.id==='b2'&&cfg.layout==='long'&&bFailOnce){bFailOnce=false;throw Error('单套临时失败');}
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes(`${cfg.id}:${cfg.layout}`)}};
  },
  openFolder:async()=>{
   const chosen=pickSequence[pickIndex++];
   const list=dirMapB.get(chosen)||[];
   dirMapB.set(chosen,list);
   return {
    directory:chosen,
    async append(file){list.push(file.name);return {ok:true,directory:chosen,files:[...list]};},
    async finish(){return {ok:true,directory:chosen,files:[...list]};}
   };
  }
 });

 const bFirst=await runnerB.start();
 assert.equal(bFirst.directory,firstDir);
 assert.equal(bFirst.failedConfigs,1);

 // 重试误选异目录：必须抛错阻断、原目录保持不变、异目录写入数为 0、失败项保持可重试
 await assert.rejects(()=>runnerB.retryFailed(),/重试必须选择原导出目录/);
 const afterWrong=runnerB.getSnapshot();
 assert.equal(afterWrong.directory,firstDir,'严禁覆盖原任务 exportDir');
 assert.equal(afterWrong.failedConfigs,1,'失败项状态必须保留');
 assert.equal(afterWrong.canRetryFailed,true,'应保持可重试状态');
 assert.match(afterWrong.lastError,/原导出目录/);
 assert.equal((dirMapB.get(wrongDir)||[]).length,0,'异目录严禁写入任何残缺图片或清单');

 // 再次重试并选择同一原目录：成功补齐
 const bRecovered=await runnerB.retryFailed();
 assert.equal(bRecovered.completed,true);
 assert.equal(bRecovered.directory,firstDir);
 assert.equal(bRecovered.failedConfigs,0);
 assert.equal((dirMapB.get(wrongDir)||[]).length,0);
});

test('阻塞2回归：清单写入失败阻断完成与草稿且可仅重试补写；原生重名避让 _2 回执真实文件名与哈希入清单和草稿',async()=>{
 // 1. 单独验证 extractWrittenRelativePath 解析原生 _2 避让后缀与拒绝 ok:false
 assert.throws(()=>extractWrittenRelativePath({ok:false,error:'磁盘只读'},'第1批/a/1_配置1.png',[]),/磁盘只读/);
 assert.throws(()=>extractWrittenRelativePath({ok:true,files:[]},'第1批/a/1_配置1.png',[]),/缺少已落盘文件/);
 assert.equal(
  extractWrittenRelativePath(
   {ok:true,files:['第1批/a/1_配置1_2.png']},
   '第1批/a/1_配置1.png',
   []
  ),
  '第1批/a/1_配置1_2.png'
 );

 // 2. 端到端状态机验证：清单写入失败 -> 不可完成、不可建草稿 -> 重试仅补写清单（0 重复图片渲染）
 const cfg=syntheticConfig({
  id:'m-1',
  shopId:'intel',
  productId:'mp-1',
  productName:'重复导出样本',
  spu:'99000000000000000499',
  name:'配置1'
 });
 const plan=buildShopBatchExportPlan([cfg],{shopId:'intel'});
 const savedDir='D:\\VirtualExport\\重名与清单验证';
 const existingOnDisk=new Map();
 // 预先在目标目录放入旧文件，模拟原生 export_session.rs 避让重名写出 _2.png
 const oldRel='第1批/重复导出样本_99000000000000000499_配置图/1_配置1.png';
 existingOnDisk.set(oldRel,makeFakePngBytes('old-existing-file'));

 const sessionSaved=[];
 let failManifestOnce=true;
 let renderCount=0;

 const runner=createShopBatchExportRunner(plan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  renderImage:async(c,width)=>{
   renderCount++;
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes(`fresh-${c.id}-${c.layout}`)}};
  },
  openFolder:async()=>({
   directory:savedDir,
   async append(file){
    if(file.name.endsWith('.json')&&failManifestOnce){
     failManifestOnce=false;
     return {ok:false,directory:savedDir,files:[...sessionSaved],error:'模拟清单写入磁盘失败'};
    }
    // 复刻 export_session.rs:144-148 的 _2 避让重名逻辑
    let actual=file.name;
    if(existingOnDisk.has(actual)){
     const dot=actual.lastIndexOf('.');
     actual=`${actual.slice(0,dot)}_2${actual.slice(dot)}`;
    }
    existingOnDisk.set(actual,file.bytes);
    sessionSaved.push(actual);
    return {ok:true,directory:savedDir,files:[...sessionSaved]};
   },
   async finish(){
    return {ok:true,directory:savedDir,files:[...sessionSaved]};
   }
  })
 });

 const run1=await runner.start();
 assert.equal(renderCount,2,'首轮仅渲染清单图+SKU图共2张');
 assert.equal(run1.doneConfigs,1);
 assert.equal(run1.completed,false,'清单写入失败绝不可标为完成');
 assert.equal(run1.failedManifestCount,1,'必须记录清单写入失败数');
 assert.equal(run1.failedCount,1,'总失败数绝不可为 0');
 assert.equal(run1.canRetryFailed,true,'清单失败必须允许「仅重试失败项」补写');
 assert.equal(run1.batches[0].status,'partial');
 assert.equal(run1.batches[0].manifestSaved,false);
 assert.equal(run1.batches[0].links[0].readyForHandoff,false,'清单未落盘绝不可放行换图草稿');

 const store=createMemoryReplaceStore('intel');
 await assert.rejects(
  ()=>createReplaceDraftsFromBatchExport({shopId:'intel',shopName:'英特尔官方旗舰店',snapshot:run1,batchIndex:1,store}),
  /导出清单写入失败/
 );

 // 仅重试失败项：补写清单且绝不重跑已成功图片（renderCount 仍为 2）
 const run2=await runner.retryFailed();
 assert.equal(renderCount,2,'补写清单时绝不可重跑已成功配置渲染');
 assert.equal(run2.completed,true);
 assert.equal(run2.failedCount,0);
 assert.equal(run2.batches[0].manifestSaved,true);
 assert.equal(run2.batches[0].links[0].readyForHandoff,true);

 // 核验重名避让后的真实文件名（*_2.png）与真实 SHA-256 一致性
 const expectedNewRel='第1批/重复导出样本_99000000000000000499_配置图/1_配置1_2.png';
 const manifestBytes=existingOnDisk.get(run2.batches[0].manifestPath);
 assert.ok(manifestBytes,'重试后批次清单必须真实落盘');
 const manifestJson=JSON.parse(new TextDecoder().decode(manifestBytes));
 const detailEntry=manifestJson.entries.find(e=>e.kind==='config');
 assert.equal(detailEntry.file,expectedNewRel,'清单必须登记原生回执返回的真实 _2.png 路径，绝不登记旧名');
 const actualNewSha=await sha256HexBytes(existingOnDisk.get(expectedNewRel));
 const oldSha=await sha256HexBytes(existingOnDisk.get(oldRel));
 assert.equal(detailEntry.sha256,actualNewSha,'清单哈希必须与真实落盘的新文件一致');
 assert.notEqual(detailEntry.sha256,oldSha,'清单哈希绝不能指向旧文件');

 // 换图草稿同样必须登记 _2.png 真实路径与哈希
 const draft=await createReplaceDraftsFromBatchExport({shopId:'intel',shopName:'英特尔官方旗舰店',snapshot:run2,batchIndex:1,store});
 assert.equal(draft.job.links[0].targets[0].exportedFiles.detail,expectedNewRel);
 assert.equal(draft.job.links[0].targets[0].exportedFiles.detailSha256,actualNewSha);
 assert.equal(draft.job.batchExportMeta.manifestEntries.find(e=>e.kind==='config').file,expectedNewRel);
});

test('阻塞3回归：全店导出清单图与 SKU 图严格保留旧配置单独保存的服务承诺，绝不回写原配置',async()=>{
 const customText='该配置单独保存的服务承诺';
 const shopDefaultText='店铺默认服务承诺';
 const cfgWithCustom=syntheticConfig({
  id:'svc-custom',
  shopId:'intel',
  productId:'sp-1',
  productName:'旧配置单独承诺样本',
  spu:'99000000000000000501',
  name:'配置1',
  serviceText:customText
 });
 const cfgWithBlank=syntheticConfig({
  id:'svc-blank',
  shopId:'intel',
  productId:'sp-2',
  productName:'空白服务承诺样本',
  spu:'99000000000000000502',
  name:'配置1',
  serviceText:''
 });

 // 情况 A：店铺未设置默认图片样式（与普通出图投影完全一致）
 const plan=buildShopBatchExportPlan([cfgWithCustom,cfgWithBlank],{shopId:'intel'});
 const observedInputs=[];
 const runnerNoTpl=createShopBatchExportRunner(plan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  shopSettings:{coupon:400,serviceText:shopDefaultText},
  serviceText:shopDefaultText,
  renderImage:async(cfg,width)=>{
   const svc=cfg.modules?.find(m=>m.type==='service')?.text??'';
   observedInputs.push({id:cfg.id,layout:cfg.layout,serviceText:svc});
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes(`${cfg.id}:${cfg.layout}:${svc}`)}};
  },
  openFolder:async()=>({
   directory:'D:\\VirtualExport\\服务承诺核验',
   async append(file){return {ok:true,directory:'D:\\VirtualExport\\服务承诺核验',files:[file.name]};},
   async finish(){return {ok:true,directory:'D:\\VirtualExport\\服务承诺核验',files:[]};}
  })
 });

 const resA=await runnerNoTpl.start();
 assert.equal(resA.completed,true);
 // 旧配置单独服务承诺在清单图与 SKU 图均原样保留
 assert.deepEqual(
  observedInputs.filter(r=>r.id==='svc-custom').map(r=>r.serviceText),
  [customText,customText]
 );
 // 空白服务承诺配置在副本补填店铺默认承诺
 assert.deepEqual(
  observedInputs.filter(r=>r.id==='svc-blank').map(r=>r.serviceText),
  [shopDefaultText,shopDefaultText]
 );
 // 原始配置记录绝不被回写
 assert.equal(cfgWithCustom.modules.find(m=>m.type==='service').text,customText);
 assert.equal(cfgWithBlank.modules.find(m=>m.type==='service').text,'');

 // 情况 B：店铺已设置默认图片样式（深色主题），仍必须保留旧配置单独保存的服务承诺
 const observedWithTpl=[];
 const runnerWithTpl=createShopBatchExportRunner(plan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  shopSettings:{coupon:400,serviceText:shopDefaultText,posterTemplate:defaultShopPosterTemplate('intel','dark')},
  serviceText:shopDefaultText,
  renderImage:async(cfg,width)=>{
   const svc=cfg.modules?.find(m=>m.type==='service')?.text??'';
   observedWithTpl.push({id:cfg.id,layout:cfg.layout,theme:cfg.theme,serviceText:svc});
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes(`tpl:${cfg.id}:${cfg.layout}:${svc}`)}};
  },
  openFolder:async()=>({
   directory:'D:\\VirtualExport\\服务承诺核验深色',
   async append(file){return {ok:true,directory:'D:\\VirtualExport\\服务承诺核验深色',files:[file.name]};},
   async finish(){return {ok:true,directory:'D:\\VirtualExport\\服务承诺核验深色',files:[]};}
  })
 });

 const resB=await runnerWithTpl.start();
 assert.equal(resB.completed,true);
 assert.deepEqual(
  observedWithTpl.filter(r=>r.id==='svc-custom').map(r=>({theme:r.theme,serviceText:r.serviceText})),
  [{theme:'dark',serviceText:customText},{theme:'dark',serviceText:customText}]
 );
});

test('失效令牌恢复回归：isExpiredExportSessionError 精准识别且默认 reuseSession:true 失效后清理旧句柄并触发目录校验恢复',async()=>{
 // 1. 精准识别原生失效错误，绝不误判普通写入/权限错误
 assert.equal(isExpiredExportSessionError(Error('导出会话已结束，请重新导出')),true);
 assert.equal(isExpiredExportSessionError({ok:false,error:'导出会话已结束，请重新导出'}),true);
 assert.equal(isExpiredExportSessionError({ok:false,error:'导出会话不存在'}),true);
 assert.equal(isExpiredExportSessionError({ok:false,error:'会话已失效'}),true);
 assert.equal(isExpiredExportSessionError({ok:false,sessionExpired:true,error:'anything'}),true);
 assert.equal(isExpiredExportSessionError(Error('Export session expired')),true);
 assert.equal(isExpiredExportSessionError(Error('磁盘空间不足')),false);
 assert.equal(isExpiredExportSessionError(Error('权限不足：EACCES')),false);
 assert.equal(isExpiredExportSessionError({ok:false,error:'模拟清单写入磁盘失败'}),false);
 assert.equal(isExpiredExportSessionError(null),false);

 // 2. 默认 reuseSession:true：首轮 1 成功 + 1 失败 → 原生令牌失效 → 重试1选异目录强阻断 → 重试2取消选择器 → 重试3选回原目录完成且已成功项零重渲
 const cfgs=[
  syntheticConfig({id:'exp-1',shopId:'intel',productId:'ep-1',productName:'失效恢复链接1',spu:'9710000000000001',name:'配置1'}),
  syntheticConfig({id:'exp-2',shopId:'intel',productId:'ep-2',productName:'失效恢复链接2',spu:'9710000000000002',name:'配置1'})
 ];
 const plan=buildShopBatchExportPlan(cfgs,{shopId:'intel'});
 const origDir='D:\\VirtualExport\\令牌失效原目录';
 const wrongDir='D:\\VirtualExport\\令牌失效异目录';
 const dirFiles=new Map([[origDir,[]],[wrongDir,[]]]);
 const renderCounts=new Map();

 let openCalls=0;
 let failExp2Once=true;
 let session1Expired=false;
 const pickPlan=[
  {dir:origDir,id:1},
  {dir:wrongDir,id:2},
  {cancelled:true},
  {dir:origDir,id:3}
 ];

 const runner=createShopBatchExportRunner(plan,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  // 显式使用默认 reuseSession: true
  renderImage:async(c,width)=>{
   const k=`${c.id}:${c.layout}`;
   renderCounts.set(k,(renderCounts.get(k)||0)+1);
   if(c.id==='exp-2'&&c.layout==='long'&&failExp2Once){
    failExp2Once=false;
    throw Error('首轮单套临时失败');
   }
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes(`${c.id}:${c.layout}`)}};
  },
  openFolder:async()=>{
   const choice=pickPlan[openCalls++];
   if(choice.cancelled)return {cancelled:true};
   const sid=choice.id;
   const chosenDir=choice.dir;
   const bucket=dirFiles.get(chosenDir)||[];
   dirFiles.set(chosenDir,bucket);
   return {
    directory:chosenDir,
    async append(file){
     if(sid===1&&session1Expired){
      // 复刻 export_session.rs:41 令牌失效返回错误
      throw Error('导出会话已结束，请重新导出');
     }
     bucket.push(file.name);
     return {ok:true,directory:chosenDir,files:[...bucket]};
    },
    async finish(){
     return {ok:true,directory:chosenDir,files:[...bucket]};
    }
   };
  }
 });

 const r1=await runner.start();
 assert.equal(openCalls,1);
 assert.equal(r1.doneConfigs,1);
 assert.equal(r1.failedConfigs,1);
 assert.equal(r1.directory,origDir);

 // 模拟原生 SESSIONS 驱逐旧令牌
 session1Expired=true;

 // 重试 1：命中失效令牌 -> 清空旧句柄 -> 弹出目录选择器（openCalls 1->2）-> 选异目录 -> 强阻断、异目录 0 文件、原目录不变
 await assert.rejects(()=>runner.retryFailed(),/重试必须选择原导出目录/);
 assert.equal(openCalls,2,'令牌失效后必须清理旧句柄并重新弹出目录选择器');
 assert.equal(dirFiles.get(wrongDir).length,0,'异目录严禁写入任何文件');
 const afterMismatch=runner.getSnapshot();
 assert.equal(afterMismatch.directory,origDir,'原导出目录绝不可被覆盖');
 assert.equal(afterMismatch.failedConfigs,1);
 assert.equal(afterMismatch.canRetryFailed,true);
 assert.equal(renderCounts.get('exp-1:long'),1,'已成功配置绝不可重渲');

 // 重试 2：旧句柄已清空，再次点击弹出选择器（openCalls 2->3）-> 用户取消 -> cancelled=true 且仍可重试
 const afterCancel=await runner.retryFailed();
 assert.equal(openCalls,3,'取消后旧句柄仍为 null，继续呼出选择器');
 assert.equal(afterCancel.cancelled,true);
 assert.equal(afterCancel.canRetryFailed,true);
 assert.equal(afterCancel.directory,origDir);

 // 重试 3：再次点击弹出选择器（openCalls 3->4）-> 选回原目录 -> 写入完成且已成功配置 exp-1 零重渲
 const recovered=await runner.retryFailed();
 assert.equal(openCalls,4);
 assert.equal(recovered.completed,true);
 assert.equal(recovered.failedCount,0);
 assert.equal(recovered.directory,origDir);
 assert.equal(renderCounts.get('exp-1:long'),1,'已成功配置全程零重渲');
 assert.equal(renderCounts.get('exp-1:square'),1);
 assert.equal(dirFiles.get(wrongDir).length,0);
 assert.ok(dirFiles.get(origDir).some(f=>f.includes('导出清单_重试')));

 // 3. 双重失效防死循环：恢复出的新会话若再次返回失效错误，本轮最多重选 1 次后直接报错并清空句柄
 const plan2=buildShopBatchExportPlan([cfgs[0]],{shopId:'intel'});
 let openCalls2=0;
 let firstRoundFail=true;
 let alwaysExpire=false;
 const runner2=createShopBatchExportRunner(plan2,{
  shopId:'intel',
  shopName:'英特尔官方旗舰店',
  renderImage:async(c,width)=>{
   if(firstRoundFail&&c.layout==='long'){firstRoundFail=false;throw Error('首轮失败');}
   return {overflow:false,canvas:{width,height:1000,pngBytes:makeFakePngBytes('loop-guard')}};
  },
  openFolder:async()=>{
   openCalls2++;
   const files=[];
   return {
    directory:origDir,
    async append({name}){
     if(alwaysExpire)return {ok:false,error:'导出会话已结束，请重新导出'};
     files.push(name);
     return {ok:true,directory:origDir,files:[...files]};
    },
    async finish(){return {ok:true,directory:origDir,files:[...files]};}
   };
  }
 });
 await runner2.start();
 assert.equal(openCalls2,1);
 alwaysExpire=true;
 await assert.rejects(()=>runner2.retryFailed(),/导出会话已结束/);
 assert.equal(openCalls2,2,'单轮 execute 最多自动重选 1 次，绝不陷入死循环');
 assert.equal(runner2.getSnapshot().canRetryFailed,true);
 // 再次恢复正常令牌后仍可点击重试（因失效句柄已被清空，必须重新弹选择器）
 alwaysExpire=false;
 const recovered2=await runner2.retryFailed();
 assert.equal(openCalls2,3);
 assert.equal(recovered2.completed,true);
});

test('三店旧模板迁移、显式链接和主机模板选择与编辑侧预览',()=>{
 for(const shopId of ['intel','gigabyte','jonsbo']){
  const {themes,...legacy}=defaultShopPosterTemplate(shopId,'dark');
  legacy.palette.bg='#112244';
  legacy.upgradeColor='#aa3344';
  const posterTemplate=normalizeShopPosterTemplate(shopId,legacy,{strict:true});
  assert.deepEqual(posterTemplate.themes.dark,{palette:legacy.palette,upgradeColor:legacy.upgradeColor});
  assert.deepEqual(posterTemplate.themes.light,themes.light);
  posterTemplate.themes.light.palette.bg='#fffafa';
  posterTemplate.themes.light.upgradeColor='#331122';
  const base={shopId,theme:'light',modules:[]};
  for(const isTemplate of [true,false]){
   const config={...base,isTemplate};
   const render=previewTheme=>applyShopPosterTemplateToConfig(config,{posterTemplate},{previewTheme});
   assert.equal(render().palette.bg,'#112244');
   assert.equal(render().upgradeColor,'#aa3344');
   config.productTheme='light';
   assert.equal(render().palette.bg,'#fffafa');
   assert.equal(render().upgradeColor,'#331122');
   assert.equal(render('dark').palette.bg,'#112244');
   assert.equal(config.productTheme,'light');
  }
 }
});

test('跨店套用样式保留目标品牌格式与位置，未知店铺没有默认品牌',()=>{
 assert.equal(defaultShopPosterTemplate('other').brandText,'');
 const source=syntheticConfig({shopId:'intel',id:'source'});
 const target=syntheticConfig({shopId:'gigabyte',id:'target'});
 for(const c of [source,target]){
  c.textStyles={'header.brand':{color:c===source?'#ff0000':'#0000ff'}};
  c.skuTextStyles=structuredClone(c.textStyles);
  c.textTransforms={long:{'header.brand':{x:c===source?1:20}}};
 }
 applyPosterStyle(source,target);
 for(const field of ['textStyles','skuTextStyles'])assert.equal(target[field]['header.brand'].color,'#0000ff');
 assert.equal(target.textTransforms.long['header.brand'].x,20);
 assert.equal(target.posterBrand,undefined);
});
