import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';

// 仅替换 NAS、文件系统和编辑器外壳。加载真实导出入口、Canvas、任务、清单和换图匹配器。
test('577 单链接导出保留原 NAS 版本，已修改或缺少依据不放行',async()=>{
 const root=new URL('../public/workbench/',import.meta.url);
 const source=(await readFile(new URL('app.js',root),'utf8')).replaceAll('\r','');
 const section=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage();
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.origin!=='https://test.invalid')return route.abort();
   if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<body></body>'});
   if(url.pathname==='/entry.js')return route.fulfill({contentType:'text/javascript',body:
    'export function init(env){const {'+envNames.join(',')+'}=env; let exportJobs=0;'+
    section('function imageExportOptions()', '// 使用完整配置和本机成本数据')+
    section('function captureNasFieldVersions(', 'function captureNasPreview(')+
    section('const batchExport=nasMain?', 'const openStockCheck=')+'return {batchExport,exportCurrent}}'});
   if(/^\/assets\/fonts\/[\w-]+\.[ot]tf$/.test(url.pathname))return route.fulfill({body:await readFile(new URL(url.pathname.slice(1),root))});
   if(!/^\/[\w-]+\.js$/.test(url.pathname))return route.abort();
   return route.fulfill({contentType:'text/javascript',body:await readFile(new URL(url.pathname.slice(1),root))});
  });
  const envNames='nasMain nasWorkspace lazyWorkspace sidebarChosen current currentShop activeShopId state changeCounter dirty savePromise batchPromise conflict nasDraftFailure nasBusy ordinaryPending batchPending nasStageFailures nasWriteFailures currentAddonDrafts available addonPackDrafts loadDetail toast nasErrorText $ clone sameNasDocument freezeLinkExport withShopPosterTemplate withAddonPackText outputHardware skuImageConfig numberedImageEntries imageArchiveName memoryGuard usesTemplateService imageRenderGate drawPoster defaultPosterWidth startImageExportTask downloadBlob scheduleImageSave'.split(' ');
  await page.goto('https://test.invalid/');
  const results=await page.evaluate(async()=>{
   const {init}=await import('./entry.js'),{blankConfig}=await import('./core.js');
   const {products}=await import('./detail-map-model.js'),{matchExternalExportFolder}=await import('./detail-replace-model.js');
   const {sha256HexBytes}=await import('./image-export-manifest.js');
   const {startImageExportTask}=await import('./image-export-tasks.js');
   const {renderPoster,defaultPosterWidth}=await import('./poster.js');
   const {sameNasDocument,freezeLinkExport}=await import('./nas-main-workspace.js');
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const base=Array.from({length:16},(_,i)=>{
    const c=blankConfig(null,{id:'p',name:'测试链接',shopId:'intel',spu:'3790000000000000000',configs:[],installment:0},'配置'+(i+1));
    c.skuId=String(300000+i);c.price=3000+i;c.parts[0].name='测试配件';c.parts[0].goodsId='1';return c;
   });
   const full=base.map((c,i)=>({...c,nasVersion:String(22+i)})),[p]=products(full,shop);
   p.record={skippedConfigIds:[],start:1,detail:base.map((_,i)=>({position:i+1,url:'https://example.org/'+i}))};
   const results={};
   for(const mode of ['both','long','square','partial','current','draft','missing','editing','race','noBase','pending','busy','queue','broadcast','addon','saved','other','cold','after']){
    const rows=structuredClone(mode==='partial'?base.slice(2,5):mode==='current'?base.slice(0,1):base);
    const index=structuredClone(full);
    let loading=mode==='cold',files=[],msg='',renders=0;
    const byId=id=>index.find(c=>c.id===id);
    const workspace={configurationVersion:id=>loading?undefined:mode==='saved'&&id===base[0].id?'23':byId(id).nasVersion,
     conflict:id=>loading||mode==='broadcast'&&id===base[0].id,serverVersion:id=>mode==='saved'&&id===base[0].id?'23':byId(id).nasVersion,
     catalog:()=>({pending:()=>[]}),drafts:()=>mode==='other'?[{id:'outside'}]:[],pending:()=>false,
     queue:()=>({read:async()=>mode==='queue'}),acceptedBaseRef:id=>mode==='noBase'?null:base.find(c=>c.id===id),
     documentFor:c=>c,requireTestPermission:async()=>{},checkLinkDrafts:async()=>{
      if(mode==='draft')throw Error();
      if(mode==='race')index[0].nasVersion='23';
      if(mode==='editing')rows[0].price++;
     }};
    if(mode==='missing')delete index[0].nasVersion;
    const identity=c=>c;
    const actions=init({nasMain:true,nasWorkspace:workspace,lazyWorkspace:{index:()=>({summaries:index})},
     sidebarChosen:()=>rows,current:()=>rows[0],activeShopId:'intel',currentShop:()=>shop,state:{revision:'1'},changeCounter:0,dirty:['pending','other'].includes(mode),nasBusy:mode==='busy',
     nasStageFailures:new Map(),nasWriteFailures:new Map(),available:()=>rows,
     currentAddonDrafts:()=>({values:()=>mode==='addon'?[{pack:{productId:'p'}}]:[],hasFailure:()=>false}),
     loadDetail:async()=>{loading=false;},toast:v=>msg=v,nasErrorText:String,$:sel=>({value:sel==='#image-export-kind'?(['long','square'].includes(mode)?mode:'both'):sel==='#export-width'?1000:'saved'}),
     clone:structuredClone,sameNasDocument,freezeLinkExport,withShopPosterTemplate:identity,withAddonPackText:identity,outputHardware:identity,
     ...await import('./sku-image-mode.js'),...await import('./image-export-order.js'),memoryGuard:{images:async()=>{
      if(mode==='after'){rows[0].price++;index[0].nasVersion='23';}return true;}},
     usesTemplateService:()=>false,imageRenderGate:{run:fn=>fn({})},drawPoster:async(...args)=>{renders++;return renderPoster(...args);},defaultPosterWidth,
     startImageExportTask:opts=>startImageExportTask({...opts,saveFolder:async f=>{files=f;return {ok:true};}}),scheduleImageSave:()=>{}});
    await (mode==='current'?actions.exportCurrent():actions.batchExport());
    if(!files.length){results[mode]={renders,msg:msg.slice(0,160)};continue;}
    const data=JSON.parse(new TextDecoder().decode(files.at(-1).bytes));
    const images=await Promise.all(files.slice(0,-1).map(async({name,bytes},i)=>{
     const img=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
     const {width,height}=img;img.close();
     return {relPath:name,assetId:'f'+i,width,height,sha256:await sha256HexBytes(bytes),bytes:bytes.length,mime:'image/png'};
    }));
    const match=fullConfigs=>{const r=matchExternalExportFolder({shopId:shop.id,products:[p],fullConfigs,folderName:p.productName,images,manifests:[{relPath:'导出清单.json',data}]});
     return r.totals.detailImages+r.totals.skuImages;};
    if(mode==='saved')index[0].nasVersion='23';
    const modified=structuredClone(full);modified[0].parts[0].qty++;
    results[mode]=[renders,match(full),match(modified),match(index)];
   }
   return results;
  });
  console.log(results);
  assert.deepEqual(results.both,[32,32,30,32]);
  assert.deepEqual(results.after,[32,32,30,30]);
  for(const mode of ['long','square'])assert.deepEqual(results[mode],[16,16,15,16]);
  assert.deepEqual(results.partial,[6,6,6,6]);
  assert.deepEqual(results.current,[2,2,0,2]);
  assert.deepEqual(results.saved,[32,30,30,32]);
  assert.deepEqual(results.cold,[32,32,30,32]);
  assert.deepEqual(results.other,[32,32,30,32]);
  for(const mode of ['draft','missing','editing','race','noBase','pending','busy','queue','broadcast','addon']){
   assert.equal(results[mode].renders,0);assert.match(results[mode].msg,/保存/);
  }
 }finally{await browser.close();}
});

// 单链接外部图即使旧清单和实时配置都没有版本，也不能用相同的空字段通过校验。
test('577 缺版本旧清单隔离对应图片，渲染和首写前再次校验原版本',async()=>{
 const {products,plan}=await import('../public/workbench/detail-map-model.js');
 const {buildFrozenLinkPlan,verifyFrozenLinkPlan,matchExternalExportFolder}=await import('../public/workbench/detail-replace-model.js');
 const {buildExportManifestMeta}=await import('../public/workbench/image-export-manifest.js');
 const shop={id:'intel',name:'英特尔官方旗舰店'},spu='3800000000000000001';
 const fullConfigs=Array.from({length:2},(_,i)=>({id:'cfg'+i,shopId:shop.id,productId:'link',product:'隔离链接',name:'配置'+(i+1),
  skuId:String(810000+i),version:'进阶版',spu,productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id='+spu,
  workspaceOrder:i,parts:[{slot:'CPU',name:'示例',qty:1,goodsId:'1'}],nasVersion:i?'22':undefined}));
 const [product]=products(fullConfigs,shop);
 product.record={schema:'doudian.detail-map.v1',version:'70',shopId:shop.id,shop:shop.name,workbenchProductId:'link',
  productId:spu,doudianProductId:spu,spu,start:1,counts:[2,0],skippedConfigIds:[],
  bindingConfigs:fullConfigs.map(({id,skuId})=>({id,skuId})),
  detail:plan(fullConfigs.map((r,i)=>({url:'https://fixture.invalid/'+i+'.png'})),1,[2,0]).map((r,i)=>({...r,configId:fullConfigs[i].id}))};
 const entries=fullConfigs.map((config,i)=>buildExportManifestMeta({config,name:(i+1)+'_配置'+(i+1)+'.png'},{sha256:String(i).repeat(64),width:1000,height:1300,bytes:200000}));
 const result=matchExternalExportFolder({shopId:shop.id,products:[product],fullConfigs,folderName:product.productName,
  checkedVersions:{pid:'link',versions:new Map([['cfg1','22']])},manifests:[{relPath:'导出清单.json',data:{schemaVersion:2,shopId:shop.id,entries}}],
  images:entries.map((entry,i)=>({...entry,relPath:entry.file,assetId:'asset'+i,mime:'image/png'}))});
 assert.equal(result.totals.detailImages,1);
 assert.equal(result.blockedItems[0].code,'config_version_unknown');
 for(const id of ['cfg0','cfg1']){
  const frozen=buildFrozenLinkPlan({product,fullConfigs,savedRecord:product.record,candidate:{allConfigs:false,configIds:[id]}});
  assert.equal(frozen.targets.length,1);
  for(const stage of ['before-render','before-first-write']){
   const checked=verifyFrozenLinkPlan(frozen,{...frozen,requireNasVersion:true},stage);
   assert.equal(checked.ok,id==='cfg1',checked.reason);
  }
 }
});
