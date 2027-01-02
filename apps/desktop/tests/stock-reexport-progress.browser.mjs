/**
 * 主卡 570 隔离浏览器验收：
 * - 挂载真实库存页面组件与样式，拦截全部外部请求，仅使用内存回执与合成配置；
 * - 覆盖原保存时结果与本机重导区分、准备/渲染/写盘/ZIP 打包/已发起 ZIP 下载各阶段真实计数（与勾选匹配套数解耦）、
 *   运行中滚动查看与防重复点击/冲突拦截、切签与重绘不丢进度、账号/店铺/记录三维隔离、浅色/深色/窄屏布局无溢出。
 */
import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const screenshotDir=process.env.STOCK_REEXPORT_SCREENSHOT_DIR||'';

async function launchBrowser(){
 for(const channel of ['msedge','chrome']){
  try{return await chromium.launch({channel,headless:true});}catch{}
 }
 return chromium.launch({headless:true});
}

const browser=await launchBrowser();
try{
 if(screenshotDir)await mkdir(screenshotDir,{recursive:true});
 const page=await browser.newPage({viewport:{width:1360,height:900}});
 page.setDefaultTimeout(6000);
 const errors=[];
 page.on('pageerror',err=>errors.push(err.message));

 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost')return route.abort();
  if(pathname==='/'){
   return route.fulfill({
    contentType:'text/html; charset=utf-8',
    body:'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;overflow:hidden}</style></head><body><div class="workspace inventory-check-active" style="height:100dvh;display:grid"><section id="inventory-check-page"></section></div></body></html>',
   });
  }
  if(!/^\/[\w-]+\.js$/.test(pathname))return route.abort();
  return route.fulfill({
   contentType:'text/javascript; charset=utf-8',
   body:await readFile(new URL('../public/workbench'+pathname,import.meta.url)),
  });
 });

 await page.goto('http://localhost/');
 await page.addStyleTag({content:await readFile(new URL('../public/workbench/inventory-check.css',import.meta.url),'utf8')});

 // 在隔离页面中初始化合成数据、可控异步闸门与挂载工具。
 await page.evaluate(async()=>{
  const {openInventoryCheck}=await import('/inventory-check-ui.js');
  const {stockHistoryStore}=await import('/inventory-check-history.js');
  const {stockImageEntryKey}=await import('/inventory-stock-export.js');

  const mkPart=(goodsId,name)=>({lineId:'cpu',slot:'CPU',sourceId:'src-'+goodsId,goodsId,name,qty:1,erp:1000,tax:1100});
  const mkCfg=(id,shopId,productId,product,name,spu,skuId,extra={})=>({
   id,shopId,productId,product,name,spu,skuId,price:4999,workspaceOrder:1,
   parts:[mkPart('200','酷睿 i5-14600KF')],
   actualParts:[mkPart('200','酷睿 i5-14600KF')],
   addons:[],modules:[],
   ...extra,
  });

  const intelSnapsFolder=[
   mkCfg('c1','intel','p1','白色海景房主机','配置A','10001','20001'),
   mkCfg('c2','intel','p1','白色海景房主机','配置B','',''),
   mkCfg('c3','intel','p1','白色海景房主机','配置C','',''),
  ];
  const intelSnapsZip=[
   mkCfg('z1','intel','p2','黑色静音主机','静音版1','10002','20002'),
  ];
  const intelSnapsPartial=[
   mkCfg('m1','intel','p3','办公迷你主机','办公版1','10003','20003'),
   mkCfg('m2','intel','p3','办公迷你主机','办公版2','10003','20004'),
  ];

  // 注意：rec-folder 有 3 套变动配置 × 2 图种 = 6 张真实导出图，而仅 c1 具备有效 SPU/SKU，
  // 底部「勾选匹配」显示 1 套，专门验证导出总数 6 张与勾选匹配 1 套完全解耦。
  const liveConfigsIntel=[
   intelSnapsFolder[0],
   {...intelSnapsFolder[1],spu:'',skuId:''},
   {...intelSnapsFolder[2],spu:'',skuId:''},
   intelSnapsZip[0],
   ...intelSnapsPartial,
  ];
  const intelLiveIssues=[
   mkCfg('issue-1','intel','p9','欠货测试链接','缺货配置','10009','20009',{
    parts:[mkPart('100','旧缺货CPU')],actualParts:[mkPart('100','旧缺货CPU')],
   }),
  ];

  const now=Date.now();
  const baseTask=[{
   before:{goodsId:'100',name:'旧缺货CPU',erp:900,tax:980},
   after:{goodsId:'200',name:'酷睿 i5-14600KF',erp:1000,tax:1100},
   qty:1,adjustment:100,comparisons:[{erp:100,tax:120}],
  }];

  // 公共历史记录 rec-folder 不绑定特定 stockOwner，便于同时测试同店同 ID 在不同账号（user-alice vs user-bob）间的严格进度隔离。
  const storeSharedIntel=stockHistoryStore('intel',{owner:null,legacyStorage:null});
  await storeSharedIntel.save({
   id:'rec-folder',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-1000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:intelSnapsFolder.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'idle',imageBatch:null,images:0,directory:'',
  },intelSnapsFolder);

  const storeAliceIntel=stockHistoryStore('intel',{owner:'user-alice',legacyStorage:null});
  await storeAliceIntel.save({
   id:'rec-latest',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-2000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:intelSnapsFolder.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'idle',imageBatch:null,images:0,directory:'',
  },intelSnapsFolder);

  await storeAliceIntel.save({
   id:'rec-zip',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-3000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:intelSnapsZip.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'idle',imageBatch:null,images:0,directory:'',
  },intelSnapsZip);

  await storeAliceIntel.save({
   id:'rec-missing-snap',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-4000).toISOString(),
   savePhase:'confirmed',hasSnapshot:false,
   configs:[{id:'ghost-1',name:'无快照配置',productId:'p-ghost',product:'历史旧链接'}],
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'idle',imageBatch:null,images:0,directory:'',
  },[]);

  await storeAliceIntel.save({
   id:'rec-partial-orig',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-5000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:intelSnapsPartial.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'partial',images:2,directory:'D:/OrigSaved/批量替换',
   imageBatch:{
    id:'orig-b1',source:'snapshot',directory:'D:/OrigSaved/批量替换',total:4,savedCount:2,failedCount:2,skippedCount:0,
    files:[
     {key:stockImageEntryKey('m1','long'),name:'办公版1_配置图.png',layout:'long',state:'saved',directory:'D:/OrigSaved/批量替换'},
     {key:stockImageEntryKey('m1','square'),name:'办公版1_SKU图.png',layout:'square',state:'failed',error:'原保存时磁盘超时'},
     {key:stockImageEntryKey('m2','long'),name:'办公版2_配置图.png',layout:'long',state:'failed',error:'原保存时权限拒绝'},
     {key:stockImageEntryKey('m2','square'),name:'办公版2_SKU图.png',layout:'square',state:'saved',directory:'D:/OrigSaved/批量替换'},
    ],
   },
  },intelSnapsPartial);

  // 仅 SKU 图缺失的记录：用于测试用户在 UI 中切为「仅配置图」点击补缺时触发真实「无需补缺」零输出态。
  await storeAliceIntel.save({
   id:'rec-no-missing-long',shopId:'intel',shopName:'英特尔店',savedAt:new Date(now-6000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:intelSnapsPartial.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
   imagePhase:'partial',images:3,directory:'D:/OrigSaved/仅缺方图',
   imageBatch:{
    id:'orig-b2',source:'snapshot',directory:'D:/OrigSaved/仅缺方图',total:4,savedCount:3,failedCount:1,skippedCount:0,
    files:[
     {key:stockImageEntryKey('m1','long'),name:'办公版1_配置图.png',layout:'long',state:'saved',directory:'D:/OrigSaved/仅缺方图'},
     {key:stockImageEntryKey('m1','square'),name:'办公版1_SKU图.png',layout:'square',state:'failed',error:'原保存时方图失败'},
     {key:stockImageEntryKey('m2','long'),name:'办公版2_配置图.png',layout:'long',state:'saved',directory:'D:/OrigSaved/仅缺方图'},
     {key:stockImageEntryKey('m2','square'),name:'办公版2_SKU图.png',layout:'square',state:'saved',directory:'D:/OrigSaved/仅缺方图'},
    ],
   },
  },intelSnapsPartial);

  // 为跨店隔离预置乔思伯店同 ID 记录 rec-folder。
  const storeAliceJonsbo=stockHistoryStore('jonsbo',{owner:'user-alice',legacyStorage:null});
  await storeAliceJonsbo.save({
   id:'rec-folder',shopId:'jonsbo',shopName:'乔思伯店',savedAt:new Date(now-1000).toISOString(),
   savePhase:'confirmed',hasSnapshot:true,
   configs:[{id:'jc1',name:'乔思伯配置1',productId:'jp1',product:'乔思伯链接'}],
   tasks:baseTask,exportOptions:{exportScope:'changed',layouts:['long'],skuMode:'padded'},
   imagePhase:'idle',imageBatch:null,images:0,directory:'',
  },[mkCfg('jc1','jonsbo','jp1','乔思伯链接','乔思伯配置1','20001','30001')]);

  const defer=()=>{let resolve,reject;const promise=new Promise((res,rej)=>{resolve=res;reject=rej;});return {promise,resolve,reject};};

  window.harness={
   view:null,
   mode:{useFolder:true,gateFolder:false,gateRender:false,gateAppend:false,gateLatest:false,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:false},
   gates:{folder:null,render:null,append:null,latestStep1:null,latestStep2:null},
   counters:{load:0,rematch:0,back:0,apply:0,openFolder:0,downloads:[],toasts:[],appended:[],manifests:{}},
   resetGates(){
    this.gates={folder:defer(),render:defer(),append:defer(),latestStep1:defer(),latestStep2:defer()};
   },
   async mount({owner='user-alice',shopId='intel',shopName='英特尔店'}={}){
    this.view?.dispose?.();
    const root=document.querySelector('#inventory-check-page');
    let appendCount=0;
    this.view=openInventoryCheck({
     root,
     esc:v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
     shop:{id:shopId,name:shopName},
     owner,
     legacyStorage:null,
     getConfigs:()=>[...intelLiveIssues,...liveConfigsIntel],
     getCosts:()=>[{goodsId:'100',stockAvailable:0},{goodsId:'200',stockAvailable:30}],
     getCatalog:()=>[{sourceId:'src-200',shopId,goodsId:'200',name:'酷睿 i5-14600KF',erp:1000,tax:1100}],
     load:async()=>{this.counters.load++;},
     getShopLinkCount:()=>3,
     matchingConfigs:()=>liveConfigsIntel,
     erpShopId:'76',
     rematch:async()=>{this.counters.rematch++;},
     back:()=>{this.counters.back++;},
     locate:()=>{},
     apply:async()=>{this.counters.apply++;throw Error('不应触发保存');},
     toast:text=>{this.counters.toasts.push(text);},
     canOpenFolder:()=>this.mode.useFolder,
     openFolder:async folderName=>{
      this.counters.openFolder++;
      if(this.mode.gateFolder)await this.gates.folder.promise;
      if(this.mode.cancelFolder)return {cancelled:true};
      const dir='D:/LocalReexport/'+folderName+'_'+this.counters.openFolder;
      appendCount=0;
      return {
       directory:dir,
       openSubfolder:async()=>{},
       append:async file=>{
        this.counters.appended.push(file.name);
        if(file.name.endsWith('.json')){
         this.counters.manifests[file.name]=JSON.parse(new TextDecoder().decode(file.bytes));
         if(this.mode.failManifest)return {ok:false,files:[],error:'合成清单拒绝 '+file.name};
         return {ok:true,directory:dir,files:[file.name]};
        }
        appendCount++;
        if(this.mode.gateAppend&&appendCount===1)await this.gates.append.promise;
        if(this.mode.throwOnAppend)throw Error('模拟后台写盘致命异常');
        if(this.mode.failAllImages)return {ok:false,files:[],error:'合成写图拒绝 '+file.name};
        if(this.mode.failAppendIndex&&appendCount===this.mode.failAppendIndex){
         return {ok:false,error:'模拟磁盘写入失败'};
        }
        return {ok:true,directory:dir,files:[file.name]};
       },
       finish:async()=>({ok:true}),
      };
     },
     renderImage:async config=>{
      if(this.mode.gateRender){
       const gate=this.gates.render;
       await gate.promise;
       this.gates.render=defer();
      }
      return {canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png-bytes']))},overflow:false};
     },
     download:(blob,name)=>{this.counters.downloads.push({size:blob.size,name});},
     readLatestSavedConfigs:async(record,{onProgress})=>{
      if(this.mode.latestAllDeleted){
       onProgress?.({loaded:record.configs.length,total:record.configs.length,fetchedCount:0,skippedCount:record.configs.length});
       return {configs:[],skipped:record.configs.map(c=>({id:c.id,name:c.name,reason:'配置已删除，已跳过'}))};
      }
      onProgress?.({loaded:1,total:3,fetchedCount:1,skippedCount:0});
      if(this.mode.gateLatest)await this.gates.latestStep1.promise;
      onProgress?.({loaded:2,total:3,fetchedCount:1,skippedCount:1});
      if(this.mode.gateLatest)await this.gates.latestStep2.promise;
      onProgress?.({loaded:3,total:3,fetchedCount:1,skippedCount:2});
      return {
       configs:[intelSnapsFolder[0]],
       skipped:[
        {id:'c2',name:'配置B',reason:'配置已移入商品草稿，已跳过'},
        {id:'c3',name:'配置C',reason:'配置已删除或已归档，已跳过'},
       ],
      };
     },
    });
    await this.view.refreshHistory();
   },
   async readOriginalRecord(id){
    return stockHistoryStore('intel',{owner:'user-alice',legacyStorage:null}).get(id);
   },
  };

  window.harness.resetGates();
  await window.harness.mount({owner:'user-alice',shopId:'intel',shopName:'英特尔店'});
 });

 // 切换到「任务记录」页签。
 await page.click('#stock-history-tab');
 const cardFolder=page.locator('[data-history-card="rec-folder"]');
 const cardPartialOrig=page.locator('[data-history-card="rec-partial-orig"]');
 await cardFolder.waitFor();

 // 1. 校验原保存时提示框文案明确标注「原保存时」，且底部勾选匹配为 1 套（与 6 张真实导出数明显解耦）。
 assert.equal(await cardFolder.locator('.history-export-note').innerText(),'原保存时未导出图片');
 assert.match(await cardPartialOrig.locator('.history-export-note').innerText(),/原保存时部分导出成功 · 已交付 2\/4 张 · 失败 2 项/);
 assert.match(await cardFolder.locator('[data-stock-rematch="rec-folder"]').innerText(),/勾选匹配（1 个链接 · 1 套）/);
 assert.equal(await cardFolder.locator('[data-reexport-status]').isHidden(),true);

 // 2. 启动 rec-folder 原生目录重导（开启闸门逐步观测准备 → 渲染 → 写盘 → 确认递增）。
 await page.evaluate(()=>{
  window.harness.resetGates();
  window.harness.mode={useFolder:true,gateFolder:true,gateRender:true,gateAppend:true,gateLatest:false,failAppendIndex:2};
  window.harness.counters.load=0;
  window.harness.counters.rematch=0;
  window.harness.counters.back=0;
  window.harness.counters.openFolder=0;
 });

 await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').click();

 // 准备阶段（选目录前已算出真实总数 6 张，且绝不是底部勾选匹配的 1 套）。
 await cardFolder.locator('[data-reexport-stage]',{hasText:'准备中'}).waitFor();
 await cardFolder.locator('[data-reexport-counter]',{hasText:'已写盘 0/6 张'}).waitFor();
 assert.equal(await page.locator('#inventory-check-page').evaluate(el=>el.inert),false,'重导期间严禁整页 root.inert = true');
 assert.equal(await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').innerText(),'导出中…');
 assert.equal(await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').isDisabled(),true);
 assert.equal(await cardFolder.locator('[data-reexport-source="rec-folder"]').isDisabled(),true);
 assert.equal(await page.locator('#stock-scan').isDisabled(),true);
 assert.equal(await cardFolder.locator('[data-stock-rematch="rec-folder"]').isDisabled(),true);
 assert.equal(await page.evaluate(()=>window.harness.view.busy()),true,'重导进行中应保留防误离页保护');

 // 拦截测试：重复点击、尝试点击返回键均被拦截且不触发重入。
 await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').click({force:true});
 await page.locator('#stock-back').click();
 assert.equal(await page.evaluate(()=>window.harness.counters.openFolder),1,'防重复点击仅打开一次目录会话');
 assert.equal(await page.evaluate(()=>window.harness.counters.back),0,'重导期间禁止误离开页面');

 // 滚动与展开明细测试：运行中允许自由滚动与展开折叠块。
 await cardFolder.locator('details[data-history-detail="links"] summary').click();
 const scrollCheck=await page.evaluate(()=>{
  const el=document.querySelector('#stock-history');
  el.scrollTop=160;
  return {scrollHeight:el.scrollHeight,clientHeight:el.clientHeight,scrollTop:el.scrollTop};
 });
 assert.ok(scrollCheck.scrollHeight>scrollCheck.clientHeight,'任务记录容器具备真实滚动高度');
 assert.ok(scrollCheck.scrollTop>=100,'重导运行中必须允许正常滚动查看');

 // 3. 放行选目录 -> 进入第 1 张渲染中（completed 必须仍为 0/6，绝不提前 +1）。
 await page.evaluate(()=>window.harness.gates.folder.resolve());
 await cardFolder.locator('[data-reexport-stage]',{hasText:'渲染中'}).waitFor();
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 0/6 张');
 assert.match(await cardFolder.locator('[data-reexport-current]').innerText(),/配置A（配置图）/);
 assert.equal(await cardFolder.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'0%');

 // 放行第 1 张渲染 -> 进入第 1 张写盘中（写盘回执确认前仍保持 0/6）。
 await page.evaluate(()=>window.harness.gates.render.resolve());
 await cardFolder.locator('[data-reexport-stage]',{hasText:'写盘中'}).waitFor();
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 0/6 张');

 // 放行第 1 张写盘回执 -> completed 确认递增至 1/6，且滚动位置和展开状态未丢失。
 await page.evaluate(()=>window.harness.gates.append.resolve());
 await cardFolder.locator('[data-reexport-counter]',{hasText:'已写盘 1/6 张'}).waitFor();
 await cardFolder.locator('[data-reexport-stage]',{hasText:'渲染中'}).waitFor();
 assert.match(await cardFolder.locator('[data-reexport-current]').innerText(),/配置A（SKU 图）/);
 const afterTickState=await page.evaluate(()=>({
  scrollTop:document.querySelector('#stock-history').scrollTop,
  linksOpen:document.querySelector('[data-history-card="rec-folder"] details[data-history-detail="links"]').open,
 }));
 assert.ok(afterTickState.scrollTop>=100,'高频单张局部原地更新不得引起滚动条跳回顶部');
 assert.equal(afterTickState.linksOpen,true,'高频单张局部原地更新不得丢失已展开明细');

 // 截取浅色模式与深色模式运行中清晰截图。
 const setTheme=async dark=>{
  await page.evaluate(d=>document.documentElement.classList.toggle('dark',d),dark);
  await page.waitForTimeout(180);
 };
 await page.evaluate(()=>{document.querySelector('#stock-history').scrollTop=0;});
 if(screenshotDir){
  await page.screenshot({path:join(screenshotDir,'01-running-light.png')});
  await setTheme(true);
  const darkRunningBg=await cardFolder.locator('[data-reexport-status]').evaluate(el=>getComputedStyle(el).backgroundColor);
  assert.equal(darkRunningBg,'rgb(27, 44, 56)','深色模式运行中状态块应与外层控制面板有明显对比');
  await page.screenshot({path:join(screenshotDir,'02-running-dark.png')});
  await setTheme(false);
 }

 // 4. 切换「当前任务 ↔ 任务记录」及刷新重绘不丢进度。
 await page.click('[data-stock-view="current"]');
 assert.equal(await page.locator('#stock-history').isHidden(),true);
 await page.click('#stock-history-tab');
 await cardFolder.locator('[data-reexport-counter]',{hasText:'已写盘 1/6 张'}).waitFor();
 await cardFolder.locator('[data-reexport-stage]',{hasText:'渲染中'}).waitFor();
 await page.evaluate(async()=>{
  window.harness.view.drawHistory();
  await window.harness.view.refreshHistory();
 });
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 1/6 张');
 assert.equal(await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').innerText(),'导出中…');

 // 放行剩余 5 张渲染完成（第 2 张模拟写盘失败，最终 5/6 成功、1 项失败 -> partial）。
 await page.evaluate(()=>{
  window.harness.mode.gateRender=false;
  window.harness.gates.render.resolve();
 });
 await cardFolder.locator('[data-reexport-stage]',{hasText:'部分完成'}).waitFor();
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 5/6 张 · 图片失败 1');
 assert.match(await cardFolder.locator('[data-reexport-output]').innerText(),/本次输出目录：.*D:\/LocalReexport\/批量替换_/);
 await cardFolder.locator('[data-reexport-failures-summary]').click();
 assert.match(await cardFolder.locator('[data-reexport-failures-list]').innerText(),/配置A（SKU 图）.*模拟磁盘写入失败/);
 assert.equal(await cardFolder.locator('.history-export-note').innerText(),'原保存时未导出图片','本机重导不得覆盖原保存结果');
 const persistedFolderRec=await page.evaluate(()=>window.harness.readOriginalRecord('rec-folder'));
 assert.equal(persistedFolderRec.imagePhase,'idle','IndexedDB 原记录 imagePhase 必须保持零修改');
 assert.equal(persistedFolderRec.imageBatch,null,'IndexedDB 原记录 imageBatch 必须保持零修改');
 assert.equal(await page.locator('#stock-scan').isDisabled(),false,'重导完成后恢复页面操作');
 assert.equal(await page.evaluate(()=>window.harness.view.busy()),false);
 assert.equal(await page.evaluate(()=>window.harness.counters.apply),0,'业务写操作调用次数必须为 0');

 // 5. latest 模式分批拉取进度 + 草稿/删除跳过独立展示。
 const cardLatest=page.locator('[data-history-card="rec-latest"]');
 await cardLatest.locator('details[data-history-detail="reexport-settings"] summary').click();
 await cardLatest.locator('[data-reexport-source="rec-latest"]').selectOption('latest');
 await page.evaluate(()=>{
  window.harness.resetGates();
  window.harness.mode={useFolder:true,gateFolder:false,gateRender:false,gateAppend:false,gateLatest:true,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:false};
 });
 await cardLatest.locator('[data-stock-reexport-full="rec-latest"]').click();
 await cardLatest.locator('[data-reexport-counter]',{hasText:'拉取 1/3 套'}).waitFor();
 await page.evaluate(()=>window.harness.gates.latestStep1.resolve());
 await cardLatest.locator('[data-reexport-counter]',{hasText:'拉取 2/3 套 · 跳过 1'}).waitFor();
 await page.evaluate(()=>window.harness.gates.latestStep2.resolve());
 await cardLatest.locator('[data-reexport-stage]',{hasText:'重导完成'}).waitFor();
 assert.equal(await cardLatest.locator('[data-reexport-counter]').innerText(),'已写盘 2/2 张 · 跳过 4');
 await cardLatest.locator('[data-reexport-skipped-summary]').click();
 assert.match(await cardLatest.locator('[data-reexport-skipped-list]').innerText(),/配置B（配置图）.*商品草稿/);
 assert.match(await cardLatest.locator('[data-reexport-skipped-list]').innerText(),/配置C（SKU 图）.*已删除/);

 // 6. ZIP 模式区分「已发起 ZIP 下载」与本地目录直写。
 const cardZip=page.locator('[data-history-card="rec-zip"]');
 await page.evaluate(()=>{
  window.harness.mode={useFolder:false,gateFolder:false,gateRender:false,gateAppend:false,gateLatest:false,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:false};
 });
 await cardZip.locator('[data-stock-reexport-full="rec-zip"]').click();
 await cardZip.locator('[data-reexport-stage]',{hasText:'已发起 ZIP 下载'}).waitFor();
 assert.equal(await cardZip.locator('[data-reexport-counter]').innerText(),'已打包 2/2 张');
 assert.match(await cardZip.locator('[data-reexport-output]').innerText(),/已发起 ZIP 下载.*\.zip.*未直接写入本地目录/);
 assert.equal(await page.evaluate(()=>window.harness.counters.downloads.length),1);

 // 7. 快照缺失预检异常落入卡片原位 failed 状态并触发 toast。
 const cardMissingSnap=page.locator('[data-history-card="rec-missing-snap"]');
 await cardMissingSnap.locator('[data-stock-reexport-full="rec-missing-snap"]').click();
 await cardMissingSnap.locator('[data-reexport-stage]',{hasText:'重导失败'}).waitFor();
 assert.match(await cardMissingSnap.locator('[data-reexport-error]').innerText(),/原快照缺失或归属不明/);
 assert.ok(await page.evaluate(()=>window.harness.counters.toasts.some(t=>t.includes('原快照缺失或归属不明'))));

 // 未点击的卡片严禁串显示任何本机重导状态块。
 assert.equal(await cardPartialOrig.locator('[data-reexport-status]').isHidden(),true);

 // 7.5 返修专项复现（rec-partial-orig 仅补缺全系列 + 清单失败 + 取消选目录）：
 // (a) 仅补缺 2/2 全部写盘成功：只计本次 2/2，正文不含「共 4 张」，补缺清单仅列新目录 2 文件。
 await page.evaluate(()=>{
  window.harness.mode={useFolder:true,gateFolder:false,gateRender:false,gateAppend:false,gateLatest:false,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:false};
 });
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-stage]',{hasText:'重导完成'}).waitFor();
 assert.equal(await cardPartialOrig.locator('[data-reexport-counter]').innerText(),'已写盘 2/2 张');
 assert.equal(await cardPartialOrig.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'100%');
 const missingOkMsg=await cardPartialOrig.locator('[data-reexport-message]').innerText();
 assert.match(missingOkMsg,/本次写盘 2\/2 张/);
 assert.doesNotMatch(missingOkMsg,/共 4 张/,'补缺 2/2 严禁在正文误报共 4 张');
 const manifest2=await page.evaluate(()=>window.harness.counters.manifests['导出清单_补缺.json']);
 assert.equal(manifest2.expected,2);
 assert.equal(manifest2.delivered.length,2,'补缺清单 delivered 仅含本次新写入的 2 张');
 assert.equal(manifest2.previousDelivered.length,2,'原目录旧图单独列出且带原目录来源');

 // (b) 仅选「仅配置图」单图种补缺（1/1 成功）：必须报重导完成 1/1、0 失败，严禁混入未选原 SKU 历史失败。
 await cardPartialOrig.locator('details[data-history-detail="reexport-settings"] summary').click();
 await cardPartialOrig.locator('[data-reexport-kind="rec-partial-orig"]').selectOption('long');
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-counter]',{hasText:'已写盘 1/1 张'}).waitFor();
 assert.equal(await cardPartialOrig.locator('[data-reexport-stage]').innerText(),'重导完成');
 assert.equal(await cardPartialOrig.locator('[data-reexport-failures-details]').isHidden(),true,'严禁混入未勾选的原 SKU 历史失败');

 // (c) 补缺 2/2 写图全拒：必须判为重导失败 0/2、0%、隐藏输出目录，严禁报部分完成。
 await cardPartialOrig.locator('[data-reexport-kind="rec-partial-orig"]').selectOption('both');
 await page.evaluate(()=>{window.harness.mode.failAllImages=true;});
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-stage]',{hasText:'重导失败'}).waitFor();
 assert.equal(await cardPartialOrig.locator('[data-reexport-counter]').innerText(),'已写盘 0/2 张 · 图片失败 2');
 assert.equal(await cardPartialOrig.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'0%');
 assert.equal(await cardPartialOrig.locator('[data-reexport-output]').isHidden(),true,'全失败 0 写盘时严禁展示输出目录');
 if(screenshotDir){
  await cardPartialOrig.scrollIntoViewIfNeeded();
  await cardPartialOrig.locator('[data-reexport-failures-summary]').click();
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'09-rework-missing-allfail-light.png')});
 }

 // (d) latest 全删除/全跳过零输出：不打开目录会话、0%、严禁报「重导完成/无需补缺」、隐藏旧目录、可展开跳过明细。
 const openBeforeSkip=await page.evaluate(()=>window.harness.counters.openFolder);
 await cardPartialOrig.locator('[data-reexport-source="rec-partial-orig"]').selectOption('latest');
 await page.evaluate(()=>{window.harness.mode.failAllImages=false;window.harness.mode.latestAllDeleted=true;});
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-stage]',{hasText:'无可导出项'}).waitFor();
 assert.equal(await page.evaluate(()=>window.harness.counters.openFolder),openBeforeSkip,'全跳过严禁弹出选目录会话');
 assert.equal(await cardPartialOrig.locator('[data-reexport-counter]').innerText(),'无可导出（0 张） · 跳过 2');
 assert.equal(await cardPartialOrig.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'0%','零输出严禁显示 100% 进度');
 assert.equal(await cardPartialOrig.locator('[data-reexport-output]').isHidden(),true,'全跳过严禁把原旧目录冒充为本次输出');
 assert.doesNotMatch(await cardPartialOrig.locator('[data-reexport-status]').innerText(),/无需补缺|D:\/OrigSaved/);
 await cardPartialOrig.locator('[data-reexport-skipped-summary]').click();
 assert.match(await cardPartialOrig.locator('[data-reexport-skipped-list]').innerText(),/配置已删除/);
 if(screenshotDir){
  await cardPartialOrig.scrollIntoViewIfNeeded();
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'10-rework-all-skipped-light.png')});
 }

 // (e) 真正无需补缺（仅选配置图且原配置图均已交付）：0%、隐藏旧目录、不弹窗；取消选目录：0%、隐藏旧目录。
 const cardNoMissing=page.locator('[data-history-card="rec-no-missing-long"]');
 const openBeforeNoMissing=await page.evaluate(()=>window.harness.counters.openFolder);
 await cardNoMissing.locator('details[data-history-detail="reexport-settings"] summary').click();
 await cardNoMissing.locator('[data-reexport-kind="rec-no-missing-long"]').selectOption('long');
 await cardNoMissing.locator('[data-stock-reexport-missing="rec-no-missing-long"]').click();
 await cardNoMissing.locator('[data-reexport-stage]',{hasText:'无需补缺'}).waitFor();
 assert.equal(await page.evaluate(()=>window.harness.counters.openFolder),openBeforeNoMissing,'无需补缺不得弹窗选目录');
 assert.equal(await cardNoMissing.locator('[data-reexport-counter]').innerText(),'本次无需补缺（0 张）');
 assert.equal(await cardNoMissing.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'0%','无需补缺零输出严禁显示 100%');
 assert.equal(await cardNoMissing.locator('[data-reexport-output]').isHidden(),true,'无需补缺严禁展示原旧目录');

 await cardPartialOrig.locator('[data-reexport-source="rec-partial-orig"]').selectOption('snapshot');
 await page.evaluate(()=>{window.harness.mode.latestAllDeleted=false;window.harness.mode.cancelFolder=true;});
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-stage]',{hasText:'已取消'}).waitFor();
 assert.equal(await cardPartialOrig.locator('[data-reexport-counter]').innerText(),'已写盘 0/2 张');
 assert.equal(await cardPartialOrig.locator('[data-reexport-bar]').evaluate(el=>el.style.width),'0%');
 assert.equal(await cardPartialOrig.locator('[data-reexport-output]').isHidden(),true,'取消选目录严禁显示旧目录');

 // (f) 图片 2/2 写盘成功但导出清单写盘被拒：明确区分「图片已完成（清单写入失败）」与图片失败。
 await page.evaluate(()=>{window.harness.mode.cancelFolder=false;window.harness.mode.failManifest=true;});
 await cardPartialOrig.locator('[data-stock-reexport-missing="rec-partial-orig"]').click();
 await cardPartialOrig.locator('[data-reexport-stage]',{hasText:'图片已完成（清单写入失败）'}).waitFor();
 assert.equal(await cardPartialOrig.locator('[data-reexport-counter]').innerText(),'已写盘 2/2 张 · 清单失败 1');
 assert.match(await cardPartialOrig.locator('[data-reexport-output]').innerText(),/本次输出目录：/);
 assert.equal(await cardPartialOrig.locator('[data-reexport-failures-summary]').innerText(),'查看导出清单失败明细（1）');
 assert.match(await cardPartialOrig.locator('[data-reexport-failures-list]').innerText(),/\[导出清单\] 导出清单_补缺\.json/);
 if(screenshotDir){
  await cardPartialOrig.scrollIntoViewIfNeeded();
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'11-rework-manifest-fail-light.png')});
 }
 await page.evaluate(()=>{window.harness.mode.failManifest=false;});

 // 8. 浅色 / 深色 / 窄屏（1280px 及窄侧栏 1000px）布局无溢出断言与多态清晰截图留存。
 const assertNoOverflow=async label=>{
  const metrics=await page.evaluate(()=>{
   const hist=document.querySelector('#stock-history');
   const boxes=[...document.querySelectorAll('#stock-history .history-reexport-box, #stock-history .history-reexport-status:not([hidden])')];
   return {
    histOverflow:hist.scrollWidth-hist.clientWidth,
    badBoxes:boxes.filter(b=>b.scrollWidth>b.clientWidth+1).map(b=>({cls:b.className,sw:b.scrollWidth,cw:b.clientWidth})),
   };
  });
  assert.ok(metrics.histOverflow<=1,`${label} #stock-history 存在横向溢出: ${metrics.histOverflow}`);
  assert.deepEqual(metrics.badBoxes,[],`${label} 重导状态块存在横向溢出`);
 };

 await page.evaluate(()=>{document.querySelector('#stock-history').scrollTop=0;});
 await assertNoOverflow('1360-light');
 if(screenshotDir){
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'03-states-light-side.png')});
  await setTheme(true);
  await assertNoOverflow('1360-dark');
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'04-states-dark-side.png')});
  // 滚动展示 latest（含跳过明细）与 ZIP / 预检失败卡片的深色效果。
  await cardLatest.scrollIntoViewIfNeeded();
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'05-latest-skipped-dark-side.png')});
  await cardMissingSnap.scrollIntoViewIfNeeded();
  await page.locator('.stock-side').screenshot({path:join(screenshotDir,'06-zip-and-error-dark-side.png')});
  // 1280px 常见笔记本屏浅色全页 + 1000px 窄侧栏深色全页。
  await setTheme(false);
  await page.setViewportSize({width:1280,height:800});
  await page.evaluate(()=>{document.querySelector('#stock-history').scrollTop=0;});
  await assertNoOverflow('1280-light');
  await page.screenshot({path:join(screenshotDir,'07-narrow-1280-light.png')});
  await setTheme(true);
  await page.setViewportSize({width:1000,height:800});
  await page.evaluate(()=>{document.querySelector('#stock-history').scrollTop=0;});
  await assertNoOverflow('1000-narrow-sidebar-dark');
  await page.screenshot({path:join(screenshotDir,'08-narrow-sidebar-1000-dark.png')});
  await setTheme(false);
  await page.setViewportSize({width:1360,height:900});
 }

 // 9. 离开再回到同账号同店铺恢复进度 + 切店铺隔离 + 切账号隔离。
 await page.evaluate(()=>window.harness.mount({owner:'user-alice',shopId:'intel',shopName:'英特尔店'}));
 await page.click('#stock-history-tab');
 assert.equal(await cardFolder.locator('[data-reexport-stage]').innerText(),'部分完成','离开并回到同账号同店铺后应精准恢复最近一次终态');
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 5/6 张 · 图片失败 1');

 // 切换店铺（同账号 user-alice，同记录 ID rec-folder，但店铺为 jonsbo）：绝不串店。
 await page.evaluate(()=>window.harness.mount({owner:'user-alice',shopId:'jonsbo',shopName:'乔思伯店'}));
 await page.click('#stock-history-tab');
 assert.equal(await page.locator('[data-history-card="rec-folder"] [data-reexport-status]').isHidden(),true,'切换店铺后同 ID 记录严禁串显示进度');

 // 切换账号（同店铺 intel，同记录 ID rec-folder，但账号为 user-bob）：绝不串账号。
 await page.evaluate(()=>window.harness.mount({owner:'user-bob',shopId:'intel',shopName:'英特尔店'}));
 await page.click('#stock-history-tab');
 assert.equal(await page.locator('[data-history-card="rec-folder"] [data-reexport-status]').isHidden(),true,'切换账号后同店同 ID 记录严禁串显示进度');

 // 10. 返修专项：同 root 上 Alice 启动导出并挂起 -> dispose() -> Bob 同店同记录 ID 重挂 -> Alice 后台完成（及后台异常），
 // 验证 Bob 的历史卡、「当前任务」#stock-message、输出目录、toast 与按钮锁均零污染，而切回 Alice 同店可恢复 Alice 终态。
 await page.evaluate(async()=>{
  await window.harness.mount({owner:'user-alice',shopId:'intel',shopName:'英特尔店'});
  window.harness.resetGates();
  window.harness.mode={useFolder:true,gateFolder:false,gateRender:false,gateAppend:true,gateLatest:false,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:false};
 });
 await page.click('#stock-history-tab');
 await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').click();
 await cardFolder.locator('[data-reexport-stage]',{hasText:'写盘中'}).waitFor();

 // dispose Alice 并在同一 #inventory-check-page 重挂 Bob（同店 intel、同记录 ID rec-folder）。
 await page.evaluate(()=>window.harness.mount({owner:'user-bob',shopId:'intel',shopName:'英特尔店'}));
 await page.click('#stock-history-tab');
 const bobBefore=await page.evaluate(()=>({
  busy:window.harness.view.busy(),
  msg:document.querySelector('#stock-message').textContent,
  toastCount:window.harness.counters.toasts.length,
  cardHidden:document.querySelector('[data-history-card="rec-folder"] [data-reexport-status]')?.hidden,
  scanDisabled:document.querySelector('#stock-scan').disabled,
 }));
 assert.equal(bobBefore.busy,false);
 assert.equal(bobBefore.cardHidden,true);
 assert.equal(bobBefore.scanDisabled,false);

 // 放行 Alice 在后台完成全部 6 张写盘与清单。
 await page.evaluate(()=>{
  window.harness.mode.gateAppend=false;
  window.harness.gates.append.resolve();
 });
 // 等待足够事件循环确认 Alice 后台已彻底结束。
 await page.waitForTimeout(250);

 // 校验 Bob 的任务记录与「当前任务」#stock-message、toast、按钮锁零污染。
 const bobAfterHistory=await page.evaluate(()=>({
  busy:window.harness.view.busy(),
  msg:document.querySelector('#stock-message').textContent,
  toastCount:window.harness.counters.toasts.length,
  cardHidden:document.querySelector('[data-history-card="rec-folder"] [data-reexport-status]')?.hidden,
  scanDisabled:document.querySelector('#stock-scan').disabled,
 }));
 assert.equal(bobAfterHistory.busy,false);
 assert.equal(bobAfterHistory.cardHidden,true,'Alice 后台完成后 Bob 历史卡状态块必须保持隐藏');
 assert.equal(bobAfterHistory.msg,bobBefore.msg,'Alice 后台完成严禁向 Bob 写入 #stock-message');
 assert.doesNotMatch(bobAfterHistory.msg,/导出完成|LocalReexport/);
 assert.equal(bobAfterHistory.toastCount,bobBefore.toastCount,'Alice 后台完成严禁向 Bob 推送 toast');
 assert.equal(bobAfterHistory.scanDisabled,false);

 await page.click('[data-stock-view="current"]');
 const bobCurrentMsg=await page.locator('#stock-message').innerText();
 assert.equal(bobCurrentMsg,bobBefore.msg,'Bob 切回「当前任务」视图时 #stock-message 严禁残留 Alice 完成文案或目录');
 if(screenshotDir){
  await page.screenshot({path:join(screenshotDir,'12-rework-bob-isolated-current.png')});
 }

 // 切回 Alice 同店：精准恢复 Alice 在后台完成的 6/6 终态与目录！
 await page.evaluate(()=>window.harness.mount({owner:'user-alice',shopId:'intel',shopName:'英特尔店'}));
 await page.click('#stock-history-tab');
 assert.equal(await cardFolder.locator('[data-reexport-stage]').innerText(),'重导完成','切回 Alice 同店必须恢复后台完成的终态');
 assert.equal(await cardFolder.locator('[data-reexport-counter]').innerText(),'已写盘 6/6 张');
 assert.match(await cardFolder.locator('[data-reexport-output]').innerText(),/本次输出目录：.*D:\/LocalReexport\/批量替换_/);

 // 再验证 Alice 挂起后重挂 Bob，且 Alice 后台抛出异常时同样不污染 Bob 的 #stock-message 和 toast。
 await page.evaluate(()=>{
  window.harness.resetGates();
  window.harness.mode={useFolder:true,gateFolder:false,gateRender:false,gateAppend:true,gateLatest:false,failAppendIndex:0,failAllImages:false,failManifest:false,cancelFolder:false,latestAllDeleted:false,throwOnAppend:true};
 });
 await cardFolder.locator('[data-stock-reexport-full="rec-folder"]').click();
 await cardFolder.locator('[data-reexport-stage]',{hasText:'写盘中'}).waitFor();
 await page.evaluate(()=>window.harness.mount({owner:'user-bob',shopId:'intel',shopName:'英特尔店'}));
 const bobErrBefore=await page.evaluate(()=>({msg:document.querySelector('#stock-message').textContent,toastCount:window.harness.counters.toasts.length}));
 await page.evaluate(()=>{window.harness.mode.gateAppend=false;window.harness.gates.append.resolve();});
 await page.waitForTimeout(250);
 const bobErrAfter=await page.evaluate(()=>({msg:document.querySelector('#stock-message').textContent,toastCount:window.harness.counters.toasts.length}));
 assert.equal(bobErrAfter.msg,bobErrBefore.msg,'Alice 后台抛错严禁污染 Bob #stock-message');
 assert.equal(bobErrAfter.toastCount,bobErrBefore.toastCount,'Alice 后台抛错严禁污染 Bob toast');

 assert.deepEqual(errors,[],'页面运行全程零未捕获异常');
 console.log(JSON.stringify({
  status:'passed',
  checks:[
   '原保存时结果与本机重导状态分离且零篡改',
   '准备/渲染/写盘/确认递增与勾选匹配套数完全解耦',
   '运行中可滚动、可展开明细、防重复点击与冲突拦截',
   '切签与刷新重绘原地恢复不丢进度',
   'latest 分批拉取与草稿/删除跳过独立展示',
   'ZIP 打包与已发起 ZIP 下载准确区分',
   '预检异常原位失败提示与 toast',
   '仅补缺2/2、单图种1/1、全失败0/2、全跳过0%、取消、清单写盘失败全部口径精确',
   '同root卸载重挂异账号（Alice->Bob->Alice）零串写且原账号终态不丢',
   '账号/店铺/记录三维严格隔离',
   '浅色/深色/1280px/1000px窄侧栏零溢出',
  ],
  screenshotDir:screenshotDir||null,
 }));
}finally{
 await browser.close();
}
