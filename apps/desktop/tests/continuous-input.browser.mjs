/** ReUI 隔离验收：真实 React/业务页面，保存接口仅写合成样本。 */
import assert from 'node:assert/strict';
import {artifact,clickLinkBatch,configTable,displayText,actualPicker,openAdvanced,mainTable,saveUi,undoUi,redoUi,closeUi,textSelection,textOffsets} from './continuous-regression-helper.mjs';
import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5199';
const configs=Array.from({length:4},(_,i)=>{
 const product={id:`p${Math.floor(i/25)}`,name:`隔离链接${Math.floor(i/25)}`,shopId:'intel',spu:'',configs:[]};
 const c=blankConfig(null,product,`配置${i}`);c.id=`c${i}`;c.price=5000;return c;
});
let state=normalizeWorkspaceState({revision:1,updatedAt:new Date().toISOString(),configs,templates:[],sourceCatalog:[],costSource:[],caseGallery:[],shopSettings:{intel:{coupon:0}},logs:[]},[]);
state.configs.forEach((c,i)=>c.name='配置'+(i+1));
state.sourceCatalog=[{shopId:'intel',sourceId:'s-cpu',goodsId:'1001',name:'验收CPU',erp:800,tax:850},{shopId:'intel',sourceId:'s-memory',goodsId:'1002',name:'验收内存',erp:220,tax:240}];
state.sourceCatalog.push(...Array.from({length:5000},(_,i)=>({shopId:'intel',sourceId:'perf-'+i,goodsId:String(50000+i),name:'性能样本 CPU '+i,erpName:'性能样本 CPU '+i,erp:100,tax:120})));
state.costSource=state.sourceCatalog.map(p=>({...p,stockAvailable:12}));
for(const c of state.configs){Object.assign(c.parts[0],state.sourceCatalog[0]);Object.assign(c.actualParts[0],state.sourceCatalog[0]);}
// 一个带跳号和升级页的独立链接，用于核对新增配置样式和跨链接粘贴。
const secondProduct={id:'p1',name:'包含升级展示页以及比较长的链接标题来核对页面布局',shopId:'intel',spu:'',url:'https://example.invalid/'+('long-sku-path/'.repeat(10)),configs:[]};
const targetConfig=blankConfig(null,secondProduct,'配置1'),laterConfig=blankConfig(null,secondProduct,'配置3');
const specialPage=blankConfig(null,secondProduct,'颜值升级包');
Object.assign(targetConfig,{id:'p1-base',workspaceOrder:10});Object.assign(laterConfig,{id:'p1-later',workspaceOrder:20});Object.assign(specialPage,{id:'p1-upgrade',workspaceOrder:30});
for(const m of specialPage.modules)m.visible=m.type==='header';
const gpu={sourceId:'s-fixture-gpu',goodsId:'7701',shopId:'intel',name:'合成显卡',erp:800,tax:850};
state.sourceCatalog.push(gpu);state.costSource.push({...gpu,stockAvailable:10});
for(const key of ['parts','actualParts']){
 Object.assign(targetConfig[key].find(p=>p.slot==='显卡'),gpu);
 Object.assign(state.configs[0][key].find(p=>p.slot==='显卡'),{name:'不含独显（合成备注）'});
 Object.assign(state.configs[0][key].find(p=>p.slot==='散热'),{name:'合成特殊占位',specialComponent:true});
}
state.configs.push(targetConfig,laterConfig,specialPage);
let host,callStore,storeDirectory;
if(process.env.REUI_REAL_STORE==='1'){
 const directory=fileURLToPath(new URL(`../../../sandbox/reui-acceptance-${Date.now()}/`,import.meta.url));
 storeDirectory=directory;await fs.mkdir(directory,{recursive:true});await fs.mkdir(directory+'/workbench-assets');
 const seed=new URL('../../../sandbox/migration-review/20261011/',import.meta.url);await fs.mkdir(seed,{recursive:true});
 await fs.writeFile(new URL('source-state.json',seed),JSON.stringify(state),{flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 host=spawn(fileURLToPath(new URL('../src-tauri/target/debug/workbench-review-host.exe',import.meta.url)),[],{windowsHide:true,env:{...process.env,DIYTOOLS_REVIEW_DIRECTORY:directory},stdio:['pipe','pipe','inherit']});
 const pending=[];createInterface({input:host.stdout}).on('line',line=>{const item=pending.shift();if(item){try{const result=JSON.parse(line);if(result.status>=400)item.reject(Error(result.body));else item.resolve(JSON.parse(result.body));}catch(error){item.reject(error);}}});
 host.on('error',e=>{while(pending.length)pending.shift().reject(e);});host.on('exit',code=>{while(pending.length)pending.shift().reject(Error(`review host exited ${code}`));});
 callStore=(method,path,body)=>new Promise((resolve,reject)=>{pending.push({resolve,reject});host.stdin.write(JSON.stringify({method,path,body:body==null?null:JSON.stringify(body)})+'\n');});
 const empty=await callStore('GET','/api/state');await callStore('POST','/api/state',{...state,baseRevision:empty.revision});state=await callStore('GET','/api/state');
 console.log(JSON.stringify({isolatedRustStore:directory}));
}
const errors=[],requests=[],browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const topPage=await browser.newPage({viewport:{width:1500,height:1000},bypassCSP:true});let page=topPage;page.setDefaultTimeout(12000);page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)});
 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 await page.route('**/workbench/renumber-fixture',r=>r.fulfill({contentType:'text/html',body:html}));
 let source=await fs.readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 source=source.replace('render:(container,model)=>reactWorkbench.continuous(container,model)', 'render:(container,model)=>{window.continuousDraws=(window.continuousDraws||0)+1;const t=performance.now();const result=reactWorkbench.continuous(container,model);(window.renderTimes??=[]).push(performance.now()-t);return result}');
 await page.route('**/workbench/app.js',r=>r.fulfill({contentType:'text/javascript',body:source+`\nwindow.memoryProbe={historyState:()=>({undo:history.length,redo:redoHistory.length,counter:changeCounter}),snapshot:()=>structuredClone(state),redraw:()=>continuousWorkbench.draw(),updateCatalog:()=>{Object.assign(state.sourceCatalog.find(r=>r.sourceId==='perf-42'),{name:'更新后的配件',erpName:'更新后的配件'});Object.assign(state.costSource.find(r=>r.goodsId==='50042'),{name:'更新后的配件',erpName:'更新后的配件',stockAvailable:0});continuousWorkbench.draw();},};`}));
 await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,payload=req.method()==='POST'?req.postDataJSON():null;requests.push({method:req.method(),path,ids:payload?.ids});let value={};
  if(callStore&&(/^\/api\/(workspace|configs|state|cost-sync)/.test(path))){value=await callStore(req.method(),path+new URL(req.url()).search,payload);if(req.method()==='POST')state=await callStore('GET','/api/state');await route.fulfill({json:value});return;}
  if(path==='/api/workspace/index'){const {configs,...metadata}=state;value={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};}
  else if(path==='/api/configs/load')value={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'&&req.method()==='GET')value=state;
  else if(path==='/api/state'&&req.method()==='POST'){state={...state,...Object.fromEntries(['caseGallery','configs','templates','sourceCatalog','costSource','shopSettings'].map(key=>[key,structuredClone(payload[key])])),revision:state.revision+1,updatedAt:new Date().toISOString()};value={...state,state:structuredClone(state)};}
  else if(['/api/configs/patch','/api/configs/batch'].includes(path)){const saved=payload.changes.map(c=>structuredClone(c.after));state.configs=state.configs.map(c=>saved.find(s=>s.id===c.id)||c);state.revision++;value={configs:saved,revision:state.revision,updatedAt:new Date().toISOString(),activityDelta:[]};}
  else if(path==='/api/cost-sync/settings')value=state.costSync||{mode:'cloud',path:'',sheet:'库存数据',goodsColumn:54,taxColumn:67};
  else if(path==='/api/session')value={defaultOperator:'内存隔离验收'};
  else if(path==='/api/native-cloud/status')value={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  else if(path==='/api/derived/status')value={images:[],running:false};
  await route.fulfill({json:value});
 });
 if(process.env.REUI_IFRAME==='1'){
  await topPage.route('**/workbench/reui-host',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><script src="/workbench/endfield-init.js"></script><link rel="stylesheet" href="/workbench/endfield/endfield.css"><link rel="stylesheet" href="/workbench/endfield-workbench.css"><script type="module" src="/workbench/endfield-theme.js"></script><style>body{margin:0}html,body,#root{height:100%;margin:0}</style><script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;const React=(await import('/node_modules/.vite/deps/react.js')).default;const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;/* 宿主先核对启动模式，隔离桩明确使用本机模式。 */window.isTauri=true;window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback:()=>1,invoke:async(command)=>command==='nas_native_request'?{status:200,body:JSON.stringify({main_editor:false})}:command==='cloud_native_json_request'?{status:200,body:JSON.stringify({configured:false})}:1};const {default:App}=await import('/src/App.tsx');window.installWorkbenchBridge=async()=>{};const host=document.createElement('div');host.id='root';document.body.append(host);createRoot(host).render(React.createElement(App));</script>`}));
  await topPage.goto(base+'/workbench/reui-host');await topPage.locator('iframe').waitFor();page=await topPage.locator('iframe').elementHandle().then(h=>h.contentFrame());
 }else await page.goto(base+'/workbench/renumber-fixture');await page.waitForFunction(()=>window.workbenchReady);
 await page.locator('[data-product-toggle="p0"] .link-arrow').click();await page.locator('[data-id="c0"]').click();
 await page.locator('[data-continuous-config="c3"]').waitFor();
 // 默认九个基础槽位 + 新建配置默认显示的配件1–4（11-29 起），共 13 行 × 4 套。
 assert.equal(await page.locator('[data-row-slot]').count(),52);

 // 共享表头可提交和取消，非输入控件接受 Command 和 Control 撤销。
 const shortName=configTable(page,'c0').locator('.ov-short-name:visible');
 const originalShortName=await shortName.inputValue();
 const originalFont=await shortName.evaluate(n=>n.style.fontSize);
 await shortName.fill('取消这次简称'.repeat(40));
 assert.notEqual(await shortName.evaluate(n=>n.style.fontSize),originalFont);
 await shortName.press('Escape');
 assert.equal(await shortName.inputValue(),originalShortName);
 assert.equal(await shortName.evaluate(n=>n.style.fontSize),originalFont);
 const firstType=configTable(page,'c0').locator('[data-row-slot="0"]');
 await firstType.click();await firstType.press('ArrowDown');
 assert.equal(await page.evaluate(()=>document.activeElement.dataset.ovRow),'1');
 const editedShortName='配置1：桌面简称测试｜进阶版';
 await shortName.fill(editedShortName);
 await shortName.press('Enter');
 const waitShortName=value=>page.waitForFunction(value=>[...document.querySelectorAll('[data-continuous-config="c0"] .ov-short-name')].some(input=>input.offsetWidth&&input.value===value),value);
 await waitShortName(editedShortName);
 const sheet=page.locator('.ov-sheet-scroll');
 await sheet.press('Meta+z');
 await waitShortName(originalShortName);
 await sheet.press('Meta+Shift+z');
 await waitShortName(editedShortName);
 await sheet.press('Control+z');
 await waitShortName(originalShortName);

 // 配置名称移入现有高级编辑；总表展示文字以失焦提交，输入中保持稳定节点。
 await openAdvanced(page,'display');
 const editing=page.locator('[data-config="name"]');await editing.focus();await editing.press('End');await editing.pressSequentially('test',{delay:30});await editing.press('Tab');
 await page.waitForFunction(()=>window.memoryProbe.snapshot().configs.find(c=>c.id==='c0').name==='配置1test');
 await mainTable(page);
 const field=displayText(page,'c0','CPU');await field.fill('');await field.focus();const original=await field.elementHandle();
 await page.evaluate(()=>{window.continuousDraws=0;window.renderTimes=[];window.perfEntries=[];new PerformanceObserver(list=>window.perfEntries.push(...list.getEntries().map(e=>e.duration))).observe({type:'longtask',buffered:false});});
 const begin=Date.now();await field.pressSequentially('顺畅输入ABC',{delay:25});
 assert.equal(await field.innerText(),'顺畅输入ABC');assert.ok(await original.evaluate(n=>n===document.activeElement&&n.isConnected));
 const performanceResult={typingMs:Date.now()-begin,...await page.evaluate(()=>({draws:window.continuousDraws,longTasks:window.perfEntries}))};
 assert.equal(performanceResult.draws,0,'总表文字在提交前不重绘，避免中断输入和组合光标');
 await textSelection(field,2);await field.dispatchEvent('compositionstart',{data:''});
 await page.evaluate(()=>window.memoryProbe.redraw());await page.waitForTimeout(100);
 assert.deepEqual(await textOffsets(original),{connected:true,active:true,start:2,end:2});
 await field.dispatchEvent('compositionend',{data:'畅'});await field.press('Tab');await page.waitForFunction(()=>window.memoryProbe.snapshot().configs.find(c=>c.id==='c0').parts[0].displayName==='顺畅输入ABC');await page.waitForFunction(()=>document.querySelector('[data-continuous-config="c0"] [aria-label="CPU展示明细"]').innerText==='顺畅输入ABC');
 const price=page.locator('[data-continuous-config="c0"] input[aria-label$="到手价"]:visible');await price.fill('6888');await price.press('Tab');await page.waitForFunction(()=>window.memoryProbe.snapshot().configs.find(c=>c.id==='c0').price===6888);await page.waitForFunction(()=>[...document.querySelectorAll('[data-continuous-config="c0"] input[aria-label$="到手价"]')].some(el=>el.offsetWidth&&el.value==='6,888'));
 let picker=await actualPicker(page,'c0','CPU');await picker.fill('50042');await page.getByRole('option').filter({hasText:'性能样本 CPU 42'}).click();
 await page.waitForFunction(()=>window.memoryProbe.snapshot().configs.find(c=>c.id==='c0').actualParts[0].goodsId==='50042');
 await saveUi(page);assert.equal(state.configs.find(c=>c.id==='c0').price,6888);assert.equal(state.configs.find(c=>c.id==='c0').parts[0].displayName,'顺畅输入ABC');
 // 模拟来源/库存推送后，通过重新打开的实际格搜索验证候选缓存失效。
 await page.evaluate(()=>window.memoryProbe.updateCatalog());
 picker=await actualPicker(page,'c0','CPU');await picker.fill('50042');await page.getByRole('option').filter({hasText:'更新后的配件'}).waitFor();assert.match(await page.getByRole('option').filter({hasText:'更新后的配件'}).innerText(),/无库存/);await picker.press('Escape');
 // 「批量修改本链接配件」收在链接卡片的「批量修改」菜单里，先展开菜单。
 const batchMenu=page.locator('.link-batch-menu');
 await batchMenu.locator('summary').click();
 await page.getByRole('searchbox',{name:'筛选当前链接配置'}).click();
 assert.equal(await batchMenu.evaluate(n=>n.open),false);
 await clickLinkBatch(page,'#link-parts');
 assert.equal(await batchMenu.evaluate(n=>n.open),false);await page.locator('[data-reui-link-parts]').waitFor();
 const layouts=[];
 for(const width of [1280,800,400]){await topPage.setViewportSize({width,height:900});await page.waitForTimeout(60);const layout=await page.evaluate(()=>{const d=document.querySelector('#dialog'),r=d.getBoundingClientRect();return{width:innerWidth,dialogWidth:r.width,scrollWidth:d.scrollWidth,clientWidth:d.clientWidth,fields:[...d.querySelectorAll('[data-rule-mode],[data-rule-query],[data-product-query],[data-rule-qty]')].map(n=>{const r=n.getBoundingClientRect();return{x:r.x,right:r.right,y:r.y}})}});assert.ok(layout.scrollWidth<=layout.clientWidth+2);assert.ok(layout.fields.every(r=>r.x>=0&&r.right<=width));if(width===1280)assert.ok(layout.fields.every(r=>Math.abs(r.y-layout.fields[0].y)<2));layouts.push(layout);}
 await topPage.setViewportSize({width:1280,height:900});await page.evaluate(()=>document.documentElement.dataset.workbenchTheme='dark');await page.locator('#dialog').screenshot({path:artifact('batch-layout-dark.png')});
 await closeUi(page);
 const partCell=(id,slot)=>configTable(page,id).locator('.ov-actual[aria-label$=" '+slot+' 实际配件"]');
 async function copied(slot){
  const source=partCell('c0',slot);await source.click();
  return source.evaluate(cell=>{const data=new DataTransfer();cell.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data}));return Array.from(data.types,key=>[key,data.getData(key)]);});
 }
 const gpuClipboard=await copied('显卡'),specialClipboard=await copied('散热');
 await page.locator('[data-product-toggle="p1"] .link-arrow').click();await page.locator('[data-id="p1-base"]').click();
 for(const [slot,clipboard] of [['显卡',gpuClipboard],['散热',specialClipboard]]){
  const target=partCell('p1-base',slot);await target.click();await target.evaluate((cell,entries)=>{
   const data=new DataTransfer();for(const [type,value] of entries)data.setData(type,value);
   cell.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
  },clipboard);
 }
 const getSnapshot=()=>page.evaluate(()=>window.memoryProbe.snapshot().configs);
 const pasted=(await getSnapshot()).find(c=>c.id==='p1-base');
 assert.equal(pasted.parts.find(p=>p.slot==='显卡').name,'不含独显（合成备注）');
 assert.equal(pasted.actualParts.find(p=>p.slot==='散热').specialComponent,true);
 await configTable(page,'p1-base').getByRole('button',{name:'批量设定配置数'}).click();
 const count=page.getByRole('spinbutton',{name:'批量设定配置数'});assert.equal(await count.inputValue(),'2');
 await count.fill('4');await count.press('Enter');
 await page.waitForFunction(()=>window.memoryProbe.snapshot().configs.filter(c=>c.productId==='p1').length===5);
 const linkRows=(await getSnapshot()).filter(c=>c.productId==='p1');
 assert.deepEqual(linkRows.map(c=>c.name),['配置1','配置3','配置4','配置5','颜值升级包']);
 for(const row of linkRows.slice(2,4))assert.equal(row.modules.find(m=>m.type==='parts').visible,true);
 await saveUi(page);
 assert.equal(state.configs.find(c=>c.id==='p1-base').actualParts.find(p=>p.slot==='散热').specialComponent,true);
 // 长网址和核算差异文字不能被快捷按钮盖住，窄窗的页签和工具栏不能溢出。
 for(const width of [1500,700,500]){
  await topPage.setViewportSize({width,height:980});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const geometry=await page.evaluate(()=>{
   const tabs=document.querySelector('.main > .tabs'),panel=document.querySelector('#product-panel'),range=document.createRange();
   range.selectNodeContents(panel.querySelector('.product-heading small'));
   const actions=[...document.querySelectorAll('.heading-actions > button,.heading-actions > details > summary')].filter(n=>n.offsetWidth).map(n=>n.getBoundingClientRect());
   const covered=[...range.getClientRects()].some(t=>actions.some(a=>Math.min(t.right,a.right)-Math.max(t.left,a.left)>2&&Math.min(t.bottom,a.bottom)-Math.max(t.top,a.top)>2));
   return {width:innerWidth,covered,tabWidth:tabs.clientWidth,scrollWidth:tabs.scrollWidth};
  });
  assert.ok(!geometry.covered&&geometry.scrollWidth<=geometry.tabWidth+1,JSON.stringify(geometry));
 }
 await page.getByRole('tab',{name:'加购选配和福利'}).click();
 assert.equal(await page.getByRole('searchbox',{name:'筛选当前链接配置'}).isVisible(),false);
 assert.deepEqual(errors,[]);
 const result={passed:true,catalogRows:5002,configs:4,performance:performanceResult,stableInputNode:true,compositionCaret:true,saveReadback:true,catalogStockInvalidation:true,layouts};
 await fs.writeFile(artifact('input-layout-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();host?.kill();}
