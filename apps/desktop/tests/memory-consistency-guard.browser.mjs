/** 隔离 Edge 运行真实编辑器，NAS、文件写入、剪贴板和图片交付全部由页内合成接口承接。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {clickWorkbenchControl,closeWorkbenchDialog} from './review-frontend-visible-ui.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const read=file=>readFile(new URL('../public/workbench/'+file,import.meta.url),'utf8');
const oldName='配置9：265K+5070 12G+32G+1T丨豪华版';
const config=blankConfig(null,{id:'link',name:'合成 EX5',shopId:'intel',spu:'3858557062946619400'},'配置9');
Object.assign(config,{id:'ex5',skuId:'3400450611584549',version:'豪华版',shortNameAuto:false,shortName:oldName,price:6000});
for(const [slot,name,goodsId] of [['CPU','U7 265K','1'],['显卡','RTX 5070 12G','2'],['内存','DDR5 24G','387699'],['硬盘','SSD 1T','4']])
 Object.assign(config.parts.find(p=>p.slot===slot),{name,goodsId,tax:200,erp:200});
config.actualParts=structuredClone(config.parts);
let state=normalizeWorkspaceState({revision:1,configs:[config],templates:[],sourceCatalog:[],costSource:[],caseGallery:[],shopSettings:{intel:{}},logs:[]},[]);
const errors=[],images=[],workbooks=[],blocked=[];
const html=(await read('index.html')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);
 window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 window.workbenchLiteMaintenance=window.fixtureSheet;
 window.pywebview={api:{export_image_folder:window.fixtureImages}};
 Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copiedText=text}});
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`);
// 探针只拼入此测试页返回的模块，读取实际编辑器状态、绘图结果和保存前快照。
const source=await read('app.js');
assert.doesNotMatch(source,/openPosterTitles|#poster-subtitle/);
const probe=`
 import {exportSourceImages as sourceImages} from './source-sync-export.js';
 window.fixture={
  current:()=>structuredClone(current()),saved:()=>!dirty&&!savePromise&&!exportJobs,
  // 使用本机真实保存路径构造空简称，工作表读取另一份快照，不能靠共享对象掩盖键不一致。
  emptyName:async()=>{
   await ensureFullWorkspace();
   const c=current();Object.assign(c,{name:'配置9 32G',shortName:'',shortNameAuto:false});
   changed('合成空简称',[c.id],'asset');await save();
  },
  frozenSheet:()=>memoryGuard.sheet({shopId:'intel',configs:[clone(current())],pendingImageFreezes:[{productId:'link'}]}),
  staleSheet:()=>memoryGuard.sheet({shopId:'intel',configs:[{...clone(current()),version:'豪华版旧快照'}]}),
  subtitle:async()=>{const result=await drawPoster(current());return result.textRegions.find(r=>r.key==='header.subtitle')?.value;},
  sales:()=>createLiteSession(liteSalesSheetApi,'intel').publishSales({deployment:'local',productIds:['link']}).catch(e=>e.message),
  preview:async()=>{const after=clone(current()),plan={changes:[{after}]};return {ok:await memoryGuard.preview(plan),after};},
  batchImages:()=>exportBatchImages({memoryGuard,getConfigs:()=>[current()]},['link']),
  sourceImages:()=>sourceImages({memoryGuard,getConfigs:()=>[current()]},[{id:'ex5',before:current()}],'intel',
   {scope:'changed',layouts:['square'],skuMode:'dedicated'},()=>{}).catch(e=>e.message),
  localBatch:async()=>{
   // 兼容未预先重算简称的旧计划，检查最终提交正文中的删除态。
   await ensureFullWorkspace();
   const c=current();c.posterSubtitle='24G';
   for(const key of ['textStyles','skuTextStyles'])c[key]={'header.subtitle':{text:'旧海报24G',size:18}};
   changed('合成旧海报摘要',[c.id],'asset');await save();
   const before=clone(current()),after=clone(before);
   for(const parts of [after.parts,after.actualParts])parts.find(p=>p.slot==='内存').qty=2;
   await applyBatchChanges({changes:[{id:c.id,before,after}]},'合成批量修改数量');
  },
  check:async patch=>memoryGuard.images([{config:{...clone(current()),layout:'long',...patch}}]),
  toggleVersion:()=>{const c=current();c.posterFields={...c.posterFields,version:false};changed('切换版本显示',[c.id],'asset');},
  copy:()=>openCopyFull([current()]),overview:()=>openOverviewFull()
 };
`;
const server=await createServer({root,server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error'});
let browser,page;
try{
 await server.listen();
 const origin=new URL(server.resolvedUrls.local[0]).origin;
 browser=await chromium.launch({channel:'msedge',headless:true});
 page=await browser.newPage({viewport:{width:1640,height:1000},bypassCSP:true,serviceWorkers:'block'});
 page.setDefaultTimeout(20000);
 page.on('pageerror',e=>errors.push(e.message));
 await page.exposeFunction('fixtureImages',({files})=>{
  images.push(...files.map(f=>[f.name,f.base64.slice(0,12)]));
  return {ok:true,directory:'合成目录',files:files.map(f=>f.name)};
 });
 await page.exposeFunction('fixtureSheet',async(action,options)=>{
  const status={shop:'intel',path:'隔离表.xlsb',exists:false,backups:[]};
  if(action==='lite_maintenance_publish')workbooks.push(Buffer.from(options.bytesBase64,'base64'));
  else if(action!=='lite_maintenance_status')throw Error('未预期操作 '+action);
  return status;
 });
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  if(url.origin!==origin){blocked.push(url.origin);return route.abort();}
  if(path==='/workbench/memory-fixture')return route.fulfill({contentType:'text/html',body:html});
  if(path==='/workbench/app.js')return route.fulfill({contentType:'text/javascript',body:source+probe});
  if(path.endsWith('/catalog.json'))return route.fulfill({json:[]});
  if(!path.startsWith('/api/'))return route.continue();
  const payload=request.method()==='POST'?request.postDataJSON():null;
  let json={};
  if(path==='/api/workspace/index'){
   const {configs,...metadata}=state;json={revision:state.revision,metadata,summaries:configs.map(summaryOf)};
  }else if(path==='/api/configs/load')json={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'){
   if(payload)state={...state,configs:payload.configs,revision:state.revision+1};
   json=payload?{...state,state}:state;
  }else if(['/api/configs/patch','/api/configs/batch'].includes(path)){
   const configs=payload.changes.map(row=>row.after);
   state.configs=state.configs.map(c=>configs.find(row=>row.id===c.id)||c);state.revision++;
   json={configs,revision:state.revision,updatedAt:new Date().toISOString(),activityDelta:[]};
  }else if(path==='/api/session')json={defaultOperator:'隔离验收'};
  else if(path==='/api/price-changes/list')json={batches:[]};
  else if(path==='/api/derived/status')json={images:[],running:false};
  else if(path==='/api/native-cloud/status')json={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  return route.fulfill({json});
 });
 await page.goto(origin+'/workbench/memory-fixture');
 await page.waitForFunction(()=>window.workbenchReady);
 await page.locator('[data-product-toggle="link"] .link-arrow').click();
 await page.locator('[data-id="ex5"]').click();
 const modal=page.locator('dialog.memory-review'),back=modal.locator('[data-return]'),next=modal.locator('[data-continue]');
 const selected=modal.locator('article input'),ack=modal.locator('.mr-ack input');
 const readCurrent=()=>page.evaluate(()=>window.fixture.current());
 const sheet=page.locator('#lite-maintenance-dialog');
 const waitClosed=()=>modal.waitFor({state:'detached'});
 // 真实核对入口只接合成快照和回调，覆盖跨链接筛选、隐藏勾选及多风险去重。
 const shot=async name=>{
  if(!process.env.MEMORY_SHOTS)return;
  // 等待实际界面过渡完成，避免截到切换主题的中间帧。
  await page.mouse.move(1,1);
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))));
  await page.screenshot({path:process.env.MEMORY_SHOTS+'/'+name+'.png'});
 };
 await page.locator('.rail-navigation [aria-label="图片"]').click();
 const menu=page.locator('#rail-tool-panel');
 await menu.getByText('机箱图库').waitFor();
 assert.equal(await menu.getByText('配置模板').count(),0);
 await shot('menu');
 await page.keyboard.press('Escape');
 await page.evaluate(async()=>{
  const {createMemoryGuard}=await import('/workbench/memory-consistency-dialog.js');
  const make=(n,product,spu,shortName,skuId)=>{
   const c=window.fixture.current();
   Object.assign(c,{id:String(n),name:'配置'+n,product,productId:spu,spu,skuId,shortName,shortNameAuto:n===5,version:'工作站'});
   for(const parts of [c.parts,c.actualParts])parts.find(p=>p.slot==='内存').qty=2;
   return c;
  };
  const haf=['270K+5060Ti 16G*2+48G+1T丨32G双卡丨32B·Q6 并行推理','270K+5070Ti*2+48G+1T丨32G双卡丨32B·Q6 专业并行','285K+5080*2+48G+2T丨32G双卡丨32B·Q6 高吞吐并行','270K+5090D*2+96G+4T丨48G双卡丨70B·Q4 深度推理至尊版']
   .map((text,i)=>make(i+5,'HAF500 双卡3833562290507087930','3833562290507087930','配置'+(i+5)+'：'+text,String(3712090979855362+i*256)));
  const more=['96G','32G','64G'].map((gb,i)=>make(i+1,'合成链接 · 265K 专业工作站主机长标题测试：酷睿 Ultra 7 265K / RTX 5070 12G 独显 / 48G DDR5 双通道高频内存 / 1TB NVMe 固态硬盘（政企采购与视频剪辑定制版）','1002','265K+5070+'+gb+'+1T','sku-'+i));
  Object.assign(more[1],{name:'配置4',version:'创作版',shortNameAuto:true});
  more[2].parts.find(p=>p.slot==='内存').name='DDR5 32G';
  window.testReview=(mixed=false)=>{
   window.actions=[];
   window.result=createMemoryGuard({editable:()=>true,apply:(configs,sheet)=>window.actions.push([configs.map(c=>c.id),sheet]),
    locate:c=>window.actions.push(c.id)}).sheet({shopId:'intel',configs:mixed?[...haf,...more]:haf});
  };
  window.testReview();
 });
 const counts=()=>modal.locator('.mr-tabs b').allTextContents();
 const filter=name=>modal.locator('.mr-tabs button').filter({hasText:name}).click();
 const query=modal.locator('input[type=search]');
 await modal.waitFor();
 assert.deepEqual(await counts(),['4','0','0','4']);
 assert.equal(await modal.locator('article input:checked').count(),0);
 assert.equal(await modal.locator('.mr-group').count(),1);
 assert.ok(await next.isEnabled());
 assert.equal((await modal.innerText()).split('3833562290507087930').length,2);
 assert.equal(await modal.locator('.mr-cfg-sku .mr-code').first().innerText(),'3712090979855362');
 await page.setViewportSize({width:1440,height:900});
 await shot('03-haf-warning-only-1440x900');
 assert.ok(await modal.locator('[data-sync]').isDisabled());
 assert.ok(await modal.locator('.mr-list').evaluate(el=>el.clientHeight>=el.scrollHeight));
 await modal.locator('.mr-cfg-sku').first().click();
 assert.equal(await page.evaluate(()=>window.copiedText),'3712090979855362');
 await page.evaluate(()=>{delete window.copiedText;});
 await query.fill('3712090979856130');
 assert.deepEqual(await counts(),['1','0','0','1']);
 await modal.locator('article:visible .mr-locate-btn').click();
 assert.deepEqual(await page.evaluate(()=>window.actions),['8']);
 await page.setViewportSize({width:927,height:651});
 await page.evaluate(()=>window.testReview(true));
 await modal.waitFor();
 assert.deepEqual(await counts(),['7','2','3','4']);
 assert.match(await modal.locator('article').first().innerText(),/配置1/);
 await selected.first().check();
 await modal.locator('.mr-group-toggle').first().click();
 await modal.getByText(/含隐藏 1 套/).waitFor();
 const hidden=modal.locator('.mr-hidden-badge');
 await hidden.click();
 await modal.locator('[data-all]').click();
 assert.ok(await selected.first().isChecked());
 await filter('需人工核对');
 await query.fill('HAF500');
 assert.deepEqual(await counts(),['4','0','0','4']);
 await modal.locator('article:visible input').first().check();
 assert.ok(await next.isDisabled());
 await query.fill('');
 await filter('多承诺风险');
 assert.equal(await modal.locator('article:visible').count(),2);
 assert.equal(await modal.locator('article:visible input:checked').count(),1);
 assert.ok(await next.isDisabled());
 assert.match(await modal.locator('.mr-selected-count').innerText(),/已选 2 套/);
 assert.match(await hidden.innerText(),/含隐藏 1 套/);
 assert.equal(await modal.locator('.mr-spec-same:visible').count(),1);
 await modal.locator('article:visible .mr-detail-btn').first().click();
 assert.ok(await modal.evaluate(el=>[el,el.querySelector('.mr-list')].every(n=>n.scrollWidth<=n.clientWidth&&el.scrollHeight<=el.clientHeight)));
 const list=modal.locator('.mr-list');
 assert.ok(await list.evaluate(el=>el.clientHeight>=360));
 await page.mouse.move(1,1);
 await shot('01-mixed-risk-927x651');
 await modal.locator('.mr-title-expand-btn:visible').click();
 await ack.check();
 await hidden.click();
 assert.match(await modal.locator('.mr-hidden-popover-list').innerText(),/3712090979855362/);
 await shot('04-hidden-selected-and-ack-927x651');
 await page.keyboard.press('Escape');
 assert.ok(await modal.isVisible());
 assert.ok(await modal.locator('.mr-hidden-popover').isHidden());
 await hidden.click();
 await modal.locator('[data-uncheck]').click();
 assert.equal(await selected.evaluateAll(nodes=>nodes.filter(n=>n.checked).length),1);
 assert.ok(await selected.first().isChecked());
 await ack.uncheck();
 await filter('全部');
 await modal.locator('article').filter({hasText:'sku-1'}).locator('input').check();
 await page.setViewportSize({width:1440,height:900});
 await list.evaluate(el=>el.scrollTop=0);
 await page.mouse.move(1,1);
 await shot('02-mixed-all-1440x900');
 await filter('多承诺风险');
 await modal.locator('.mr-title-expand-btn:visible').click();
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-local',{detail:'dark'})));
 await page.mouse.move(1,1);
 await shot('05-dark-theme-1440x900');
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-local',{detail:'light'})));
 await hidden.click();
 await modal.locator('[data-all]').click();
 await modal.locator('article').filter({hasText:'sku-1'}).locator('input').uncheck();
 await modal.locator('article').filter({hasText:'3712090979855362'}).locator('input').check();
 await filter('多承诺风险');
 await page.setViewportSize({width:700,height:560});
 assert.ok(await modal.evaluate(el=>[el,el.querySelector('.mr-list')].every(n=>n.scrollWidth<=n.clientWidth)));
 await query.fill('标称 64G');
 assert.deepEqual(await counts(),['1','1','1','0']);
 await query.fill('无结果');
 assert.deepEqual(await counts(),['0','0','0','0']);
 assert.deepEqual(await page.evaluate(()=>window.actions),[]);
 await modal.locator('[data-sync]').click();
 assert.equal(await page.evaluate(()=>window.result),false);
 assert.deepEqual(await page.evaluate(()=>window.actions),[[['5','1'],true]]);
 await page.setViewportSize({width:1640,height:1000});
 console.log('通过双卡与多链接分组、SKU 复制定位、折叠隐藏、跨筛选取消与同步、窄窗和深色核对');

 async function checkError(){
  await modal.waitFor();
  const text=await modal.innerText();
  for(const key of ['英特尔','合成 EX5',config.spu,config.skuId,'配置9','豪华版','32G','24G','387699','多承诺风险'])assert.ok(text.includes(key),key+' '+text);
  assert.ok(await back.evaluate(el=>document.activeElement===el));
  assert.ok(await next.isDisabled());
  assert.equal(await ack.locator('..').locator('span').first().innerText(),'我已人工核对上述差异，确认按当前文案继续输出');
 }
 async function exportImage(layout){
  await page.locator('#image-export-kind').selectOption(layout);
  await clickWorkbenchControl(page,'#download');
 }
 assert.equal(await page.locator('.identity-extra').evaluate(el=>el.open),false);
 assert.match(await page.locator('.identity-extra > summary').textContent(),/32G.*24G/);
 await page.locator('.memory-hint:visible').first().waitFor();
 const badge=page.locator('.identity-extra > summary .memory-hint');
 assert.equal(await badge.getAttribute('title'),(await badge.textContent()).replace(/^⚠ /,''));
 for(const layout of ['long','square']){
  await exportImage(layout);await checkError();
  assert.ok(!await selected.isChecked());
  assert.ok(await modal.locator('[data-sync]').isDisabled());
  await back.click();await waitClosed();
 }
 assert.equal(images.length,0);
 assert.equal((await readCurrent()).shortName,oldName);
 const batch=page.evaluate(()=>window.fixture.batchImages());
 await checkError();await back.click();assert.equal((await batch).phase,'cancelled');
 const sourceExport=page.evaluate(()=>window.fixture.sourceImages());
 await checkError();await back.click();assert.match(await sourceExport,/取消导图/);
 assert.equal(images.length,0);
 console.log('通过 EX5 双图拦截、折叠提示、默认焦点和手动保护');

 for(const mode of ['copy','overview']){
  await page.evaluate(mode=>window.fixture[mode](),mode);
  if(mode==='copy')await page.locator('[data-copy-kind=name]').click();
  await page.locator(mode==='copy'?'#copy-execute':'#overview-copy').click();
  await checkError();await back.click();await waitClosed();
  assert.equal(await page.evaluate(()=>window.copiedText),undefined);
  await closeWorkbenchDialog(page);
 }
 await clickWorkbenchControl(page,'#topbar-lite-maintenance');
 await sheet.locator('[data-act=pull]').click();
 await checkError();await back.click();await waitClosed();
 await sheet.locator('[data-act=close]').first().click();
 const sales=page.evaluate(()=>window.fixture.sales());
 await checkError();await back.click();assert.match(await sales,/取消写入/);
 assert.equal(workbooks.length,0);
 console.log('通过两处复制、轻量表同步与销售端补写拦截');

 // 两个展示名称入口都应呈现自动修复产生的额外简称变化，关闭预览不能污染编辑器。
 for(const global of [false,true]){
  const prefix=global?'#global':'#upgrade-batch';
  await clickWorkbenchControl(page,global?'#global-batch-open':'#link-display-names');
  await page.locator(prefix+'-query').fill('387699');
  await page.locator(global?'[data-global-part]':'[data-upgrade-part]').click();
  if(global){
   await page.locator('#global-addons').click();
   await page.locator('[data-global-text-mode="displayName"]').click();
  }
  await page.locator(prefix+'-text').fill('新展示内存 24G');
  await page.locator(prefix+'-preview').click();await checkError();
  await selected.check();await modal.locator('[data-sync]').click();await waitClosed();
  await page.locator(prefix+'-apply:enabled').waitFor();
  const diff=await page.locator(prefix+'-diff').innerText();
  assert.ok(diff.includes('新展示内存 24G'));
  assert.ok(diff.includes('简称：'+oldName+' → '));assert.match(diff,/\+24G\+/);
  await closeWorkbenchDialog(page);
  assert.equal((await readCurrent()).shortName,oldName);
 }

 const preview=page.evaluate(()=>window.fixture.preview());
 await checkError();await selected.check();await modal.locator('[data-sync]').click();
 const reviewed=await preview;
 assert.equal(reviewed.ok,true);assert.match(reviewed.after.shortName,/\+24G\+/);
 assert.equal((await readCurrent()).shortNameAuto,false);
 const automatic=page.evaluate(()=>window.fixture.check({shortNameAuto:true}));
 await checkError();assert.ok(await selected.isChecked());
 await ack.check();assert.ok(await next.isEnabled());await next.click();assert.equal(await automatic,true);
 const legacy=page.evaluate(()=>window.fixture.check({shortNameAuto:undefined}));
 await checkError();assert.ok(!await selected.isChecked());await back.click();assert.equal(await legacy,false);
 const warning=page.evaluate(()=>window.fixture.check({shortName:'265K+5070+24G/48G可选+1T'}));
 await modal.waitFor();assert.ok(!await ack.isVisible());await next.click();assert.equal(await warning,true);
 const fork=page.evaluate(()=>{
  const {parts}=window.fixture.current();parts.find(p=>p.slot==='内存').name='32G';
  return window.fixture.check({parts});
 });
 await checkError();assert.equal(await selected.count(),0);assert.ok(!await modal.locator('[data-sync]').isVisible());
 await modal.getByText('定位配置').click();assert.equal(await fork,false);
 await page.waitForFunction(()=>document.querySelector('.identity-extra').open);
 console.log('通过批量预览隔离、自动预选、历史保护、分级确认与分叉定位');

 await exportImage('long');await checkError();
 assert.match(await selected.locator('..').textContent(),/同步为自动简称（后续换件自动跟随）/);
 await selected.check();await modal.locator('[data-sync]').click();await waitClosed();
 assert.equal((await readCurrent()).shortNameAuto,true);
 assert.match(await page.evaluate(()=>window.fixture.subtitle()),/\+24G\+/);
 await page.keyboard.press('Control+z');
 await page.waitForFunction(()=>window.fixture.current().shortNameAuto===false);
 assert.equal((await readCurrent()).shortName,oldName);
 await exportImage('long');await checkError();await selected.check();await modal.locator('[data-sync]').click();await waitClosed();
 await page.evaluate(()=>window.fixture.toggleVersion());
 assert.equal((await readCurrent()).posterSubtitle,undefined);
 await page.waitForFunction(()=>window.fixture.saved());
 for(const layout of ['long','square']){
  await exportImage(layout);await page.waitForFunction(()=>window.fixture.saved());
 }
 assert.equal(images.length,2);assert.ok(images.every(([,prefix])=>prefix.startsWith('iVBORw0KGgo')));
 assert.match(state.configs[0].shortName,/\+24G\+/);
 await clickWorkbenchControl(page,'#topbar-lite-maintenance');await sheet.locator('[data-act=pull]').click();
 await sheet.getByText(/同步 1 套配置/).first().waitFor();
 assert.equal(workbooks.length,1);
 assert.ok(workbooks[0].includes(Buffer.from(state.configs[0].shortName)));
 await sheet.locator('[data-act=close]').first().click();
 for(const text of ['CPU+显卡+24G+1T','5600G+RTX 5060Ti 16GB+24G+512G','265K+5070 12G+24G+1T（+199元升级64G）','RTX 5090D 32G 2.5G网卡 5G WiFi',
  '265K+4070TiS 16G+24G+1T','265K+5060Ti 白色 16G+24G+1T','265K+5070 战斧 12G+24G+128G 进阶版','265K+5070+24G+1T 可升级32G/64G']){
  assert.ok(await page.evaluate(shortName=>window.fixture.check({shortName}),text));
 }
 for(const text of ['DDR5 5600 32G','14600KF B760 32G 1T','配置9：265K + 5070 + 32G内存丨豪华版','265K+5070+32GD5+1T']){
  const blocked=page.evaluate(shortName=>window.fixture.check({shortName}),text);
  await checkError();await back.click();assert.equal(await blocked,false);
 }
 await page.evaluate(()=>window.fixture.emptyName());
 await page.waitForFunction(()=>window.fixture.saved());
 assert.equal(state.configs[0].shortName,'');
 const frozen=page.evaluate(()=>window.fixture.frozenSheet());
 await checkError();assert.equal(await selected.count(),0);await back.click();assert.equal(await frozen,false);
 // 如果版本真的变了，仍须阻止把旧快照的修复套进当前配置。
 const stale=page.evaluate(()=>window.fixture.staleSheet());
 await checkError();await selected.check();await modal.locator('[data-sync]').click();
 await modal.getByText(/当前配置与输出快照不同/).waitFor();
 await back.click();assert.equal(await stale,false);assert.equal((await readCurrent()).shortName,'');
 await clickWorkbenchControl(page,'#topbar-lite-maintenance');
 await sheet.locator('[data-act=pull]').click();await checkError();
 assert.ok(!await selected.isChecked());await selected.check();await modal.locator('[data-sync]').click();
 await waitClosed();
 await sheet.getByText(/请先保存工作台配置/).first().waitFor();
 assert.equal(workbooks.length,1);
 const fixed=await readCurrent();
 assert.equal(fixed.name,'配置9 32G');assert.equal(fixed.shortNameAuto,true);
 assert.match(fixed.shortName,/\+24G\+/);assert.doesNotMatch(fixed.shortName,/32G/);
 await page.waitForFunction(()=>window.fixture.saved());
 await sheet.locator('[data-act=pull]').click();await sheet.getByText(/同步 1 套配置/).first().waitFor();
 assert.equal(workbooks.length,2);
 assert.ok(workbooks[1].includes(Buffer.from(fixed.shortName)));
 await sheet.locator('[data-act=close]').first().click();
 console.log('通过两处展示名预览明细、折叠标题、空简称回退同步、过期快照拦截及挂起销售快照保护');
 await page.evaluate(()=>window.fixture.localBatch());
 const saved=state.configs[0];
 assert.match(saved.shortName,/\+48G\+/);
 assert.equal(saved.posterSubtitle,undefined);
 for(const key of ['textStyles','skuTextStyles'])assert.deepEqual(saved[key]['header.subtitle'],{size:18});
 assert.deepEqual(errors,[]);assert.deepEqual(blocked,[]);
 console.log('通过显式恢复、Ctrl+Z、版本显示、预览、双 PNG 输出、24G 工作簿回读与防误判');
}catch(error){
 console.error(errors,await page?.locator('dialog[open],#toast,#save-status').allTextContents().then(rows=>rows.map(s=>s.slice(-360))).catch(()=>[]));
 throw error;
}finally{await browser?.close();await server.close();}
