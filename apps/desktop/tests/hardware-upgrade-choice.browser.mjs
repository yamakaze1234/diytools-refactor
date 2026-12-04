/** 真实工作台业务函数 + React 编辑器的隔离无窗口验收；接口仅写内存合成数据。 */
import assert from 'node:assert/strict';
import {openWorkbenchEditor} from './review-frontend-visible-ui.mjs';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5194';
const product={id:'product-test',name:'隔离验收链接',shopId:'intel',spu:'12345678901234567890',installment:0,configs:[]};
const config=blankConfig(null,product,'隔离配置');config.id='config-test';config.price=5000;config.parts=config.parts.slice(0,2);config.parts[0]={slot:'CPU',sourceId:'source-cpu',name:'测试CPU',goodsId:'11111111111111111111',qty:1,erp:100,tax:120,upgrade:''};config.parts[1]={slot:'内存',name:'测试内存',goodsId:'22222222222222222222',qty:1,erp:50,tax:60,upgrade:''};config.actualParts=structuredClone(config.parts);config.addons=[{text:'升级选项',note:'原备注',choices:[{id:'choice-test',goodsId:'',qty:1,originalQty:1,priceCents:null,label:'仅文字原方案',enabled:true}]}];
config.parts[0].upgrade='【日常验收选项】';
Object.assign(config.parts[1],{qty:2,upgrade:'【升级验收内存16G×2】'});
config.parts.push({slot:'主板',sourceId:'source-board',goodsId:'board',name:'B760M',qty:1,upgrade:'【升级Z890】'},
 {slot:'机箱',sourceId:'source-case',goodsId:'case',name:'测试机箱',qty:1});
config.addons=[{sourceId:'source-board',text:'【升级Z890主板】'}];
const partial=structuredClone(config);partial.id='config-partial';partial.name='部分隐藏测试';
partial.parts[2].upgrade='【升级Z890】'+'【兼容B760M】'.repeat(12);
const template=structuredClone(config);Object.assign(template,{id:'template-test',productId:'template-group',product:'验收模板组',productCategory:'主机模板',name:'模板配置'});
const sources=[{sourceId:'source-cpu',shopId:'intel',slot:'CPU',name:'测试CPU',goodsId:'11111111111111111111',erp:100,tax:120},
 {sourceId:'source-board',shopId:'intel',slot:'主板',name:'B760M',goodsId:'board'},
 {sourceId:'source-case',shopId:'intel',slot:'机箱',name:'测试机箱',goodsId:'case',hardwareOverrides:{caseBoards:['MATX']}}];
let state=normalizeWorkspaceState({revision:1,updatedAt:new Date().toISOString(),configs:[config,partial,template],sourceCatalog:sources,costSource:[{goodsId:'11111111111111111111',name:'测试CPU',erp:100,tax:120},{goodsId:'22222222222222222222',name:'测试内存',erp:50,tax:60}],templates:[],caseGallery:[],shopSettings:{intel:{coupon:0}},logs:[]},[]);
const receipts=[],errors=[];let delayed=0;
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage({bypassCSP:true,viewport:{width:1500,height:1100}});page.on('pageerror',error=>{errors.push(error.message);console.error('PAGE',error.stack);});
 // 只记录真正画到右侧配置图的文字，断言编辑后实时绘制的结果。
 await page.addInitScript(()=>{
  const texts=new WeakMap(),original=CanvasRenderingContext2D.prototype;
  const {fillText,clearRect,drawImage}=original;
  original.fillText=function(text,...args){
   const previous=texts.get(this.canvas)||[];previous.push(String(text));texts.set(this.canvas,previous);
   return fillText.call(this,text,...args);
  };
  original.clearRect=function(...args){texts.delete(this.canvas);return clearRect.apply(this,args);};
  original.drawImage=function(image,...args){
   const drawn=texts.get(image);
   if(drawn)texts.set(this.canvas,[...(texts.get(this.canvas)||[]),...drawn]);
   if(this.canvas.id==='poster')window.paintedPoster=(texts.get(this.canvas)||[]).join('');
   return drawImage.call(this,image,...args);
  };
 });
 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 await page.route('**/workbench/editor-fixture',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/catalog.json',route=>route.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{const request=route.request(),url=new URL(request.url()),path=url.pathname,payload=request.method()==='POST'?request.postDataJSON():null;let value={};
  if(path==='/api/workspace/index'){const {configs,...metadata}=state;value={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};}
  else if(path==='/api/configs/load')value={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'&&request.method()==='GET')value=state;
  else if(['/api/configs/patch','/api/configs/batch'].includes(path)){const configs=payload.changes.map(change=>structuredClone(change.after));state.configs=state.configs.map(c=>configs.find(after=>after.id===c.id)||c);state.revision++;state.updatedAt=new Date().toISOString();value={configs,revision:state.revision,updatedAt:state.updatedAt,activityDelta:[]};receipts.push({path,payload});if(delayed){const ms=delayed;delayed=0;await new Promise(resolve=>setTimeout(resolve,ms));}}
  else if(path==='/api/state'&&request.method()==='POST'){state={...structuredClone(payload),revision:state.revision+1,updatedAt:new Date().toISOString(),logs:[]};delete state.baseState;delete state.baseRevision;value={state,revision:state.revision,updatedAt:state.updatedAt,logs:[]};receipts.push({path,payload});}
  else if(path==='/api/session')value={defaultOperator:'隔离验收'};
  else if(path==='/api/native-cloud/status')value={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  else if(path==='/api/derived/status')value={images:[],running:false};
  await route.fulfill({json:value});
 });
 await page.goto(base+'/workbench/editor-fixture');await page.waitForFunction(()=>window.workbenchReady===true).catch(async error=>{console.error(await page.locator('#save-status').textContent(),await page.locator('#editor').textContent());throw error;});
 await page.locator('[data-product-toggle="product-test"] .link-arrow').click();await page.locator('[data-id="config-test"]').click();await openWorkbenchEditor(page,'display');await page.locator('[data-react-editor="parts"]').waitFor();

 const save=async()=>{await page.locator('#save').click();await page.waitForFunction(()=>!window.workbenchHasPendingChanges());};
 await openWorkbenchEditor(page,'parts');
 const addonLine=(scope,slot)=>scope.locator('tr').filter({has:page.getByRole('button',{name:slot,exact:true})}).locator('.ov-addon-line');
 const table=id=>page.locator(`#continuous-workbench [data-continuous-config="${id}"]`);
 const memory=addonLine(table('config-test'),'内存'),board=addonLine(table('config-test'),'主板');
 const partialLine=addonLine(table('config-partial'),'主板');
 const button=(line,name)=>line.getByRole('button',{name,exact:true});
 const painted=(text,visible)=>page.waitForFunction(({text,visible})=>typeof window.paintedPoster==='string'&&window.paintedPoster.includes(text)===visible,{text,visible},{timeout:8000})
  .catch(async error=>{console.error({text,visible,painted:await page.evaluate(()=>window.paintedPoster),preview:await page.locator('#overflow').textContent()});throw error;});
 const checkLayout=async(line,kind,background)=>{
  const result=await line.evaluate((node,kind)=>{
   const label=node.querySelector(kind),buttons=[...node.querySelectorAll('.ov-addon-apply button')];
   return {textHeight:label.offsetHeight,lineHeight:node.offsetHeight,buttonHeights:buttons.map(button=>button.offsetHeight),
    background:getComputedStyle(label).backgroundColor,overflow:getComputedStyle(label).textOverflow,
    inside:buttons.every(button=>button.getBoundingClientRect().right<=node.getBoundingClientRect().right+1)};
  },kind);
  assert.equal(result.textHeight,18,JSON.stringify(result));assert.equal(result.lineHeight,18,JSON.stringify(result));assert.ok(result.buttonHeights.every(height=>height===18));
  assert.equal(result.background,background);assert.equal(result.overflow,'ellipsis');assert.ok(result.inside);
 };
 await memory.locator('.ov-addon-collapsed').waitFor();
 const normal=addonLine(table('config-test'),'CPU');
 assert.deepEqual(await normal.getByRole('button').allTextContents(),['修改输出源','本链接','全局','隐藏加购']);
 await checkLayout(memory,'.ov-addon-collapsed','rgb(255, 246, 214)');
 assert.match(await memory.locator('.ov-addon-collapsed').getAttribute('title'),/2 条内存.*[\s\S]*16G×2/);
 assert.equal(await button(memory,'隐藏加购').count(),0);
 await painted('升级验收内存16G×2',false);
 await button(memory,'打开隐藏').click();await painted('升级验收内存16G×2',true);
 await checkLayout(memory,'.ov-addon-forced','rgb(255, 246, 214)');
 await page.keyboard.press('Control+z');await button(memory,'打开隐藏').waitFor();await painted('升级验收内存16G×2',false);
 await page.keyboard.press('Control+Shift+z');await button(memory,'恢复自动隐藏').waitFor();await painted('升级验收内存16G×2',true);
 await button(memory,'隐藏加购').click();await button(memory,'显示加购').waitFor();assert.equal(await memory.locator('.ov-addon-apply button').count(),1);
 await painted('升级验收内存16G×2',false);
 await button(memory,'显示加购').click();await button(memory,'恢复自动隐藏').click();await button(memory,'打开隐藏').waitFor();
 await painted('升级验收内存16G×2',false);
 // 裸工作台夹具没有桌面标题栏，派发与标题栏主题按钮相同的事件。
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:'dark'})));
 await page.waitForFunction(()=>document.documentElement.classList.contains('dark')&&!document.documentElement.hasAttribute('data-workbench-theme-changing'));
 await painted('升级Z890',false);
 await button(board,'打开隐藏').click();await painted('升级Z890',true);
 await checkLayout(board,'.ov-addon-forced','rgb(52, 45, 28)');
 await save();
 const saved=state.configs.find(c=>c.id==='config-test');
 assert.ok(saved.parts[2].hardwareUpgradeConfirmed);assert.ok(saved.addons[0].hardwareUpgradeConfirmed);
 await page.reload();await page.waitForFunction(()=>window.workbenchReady===true);
 if(await page.locator('[data-id="config-test"]').count()===0)await page.locator('[data-product-toggle="product-test"] .link-arrow').click();
 await page.locator('[data-id="config-test"]').click();await openWorkbenchEditor(page,'parts');
 await button(board,'恢复自动隐藏').click();await painted('升级Z890',false);await button(board,'打开隐藏').waitFor();
 await page.setViewportSize({width:720,height:1100});
 await partialLine.locator('.ov-addon-seg-hidden').waitFor();
 assert.equal(await partialLine.locator('.ov-addon-seg-hidden').innerText(),'【升级Z890】');
 const partialLayout=await partialLine.locator('.ov-editable').evaluate(node=>{
  const line=node.closest('.ov-addon-line');
  return {decoration:getComputedStyle(node.firstElementChild).textDecorationLine,clipped:node.scrollWidth>node.clientWidth,
   lineHeight:line.offsetHeight,withinColumn:line.scrollWidth<=line.clientWidth+1};
 });
 assert.deepEqual(partialLayout,{decoration:'line-through',clipped:true,lineHeight:18,withinColumn:true});
 await page.setViewportSize({width:1500,height:1100});
 await page.locator('[data-id="config-partial"]').click();
 await painted('兼容B760M',true);await painted('升级Z890',false);
 await button(partialLine,'显示全部').click();await painted('升级Z890',true);
 await button(partialLine,'恢复自动隐藏').click();await painted('升级Z890',false);
 await page.locator('[data-id="config-test"]').click();
 await page.getByRole('button',{name:'价格',exact:true}).click();
 await page.locator('[data-pp-expand="config-test"]').click();
 const cardBoard=addonLine(page.locator('[data-pp-card="config-test"]'),'主板');
 await button(cardBoard,'打开隐藏').waitFor();
 await button(cardBoard,'打开隐藏').click();await checkLayout(cardBoard,'.ov-addon-forced','rgb(52, 45, 28)');
 await button(cardBoard,'恢复自动隐藏').click();await button(cardBoard,'打开隐藏').waitFor();
 await page.getByRole('button',{name:'配置',exact:true}).click();
 await openWorkbenchEditor(page,'addons');
 assert.equal(await page.locator('[data-upgrade="2"]').inputValue(),'');
 await page.locator('[data-hardware-upgrade="2"]').selectOption('use');
 assert.equal(await page.locator('[data-upgrade="2"]').inputValue(),'【升级Z890】');
 assert.equal(await page.locator('[data-hardware-upgrade="2"]').count(),1);
 await page.locator('[data-hardware-addon="0"]').selectOption('use');await save();
 assert.ok(state.configs.find(c=>c.id==='config-test').parts[2].hardwareUpgradeConfirmed);
 assert.ok(state.configs.find(c=>c.id==='config-test').addons[0].hardwareUpgradeConfirmed);
 await page.reload();await page.waitForFunction(()=>window.workbenchReady===true);
 if(await page.locator('[data-id="config-test"]').count()===0)await page.locator('[data-product-toggle="product-test"] .link-arrow').click();
 await page.locator('[data-id="config-test"]').click();await openWorkbenchEditor(page,'addons');
 assert.equal(await page.locator('[data-hardware-upgrade="2"]').inputValue(),'use');
 assert.equal(await page.locator('[data-hardware-addon="0"]').inputValue(),'use');
 assert.equal(await page.locator('[data-upgrade="2"]').inputValue(),'【升级Z890】');
 await page.locator('[data-hardware-upgrade="2"]').selectOption('');await save();
 assert.equal(await page.locator('[data-upgrade="2"]').inputValue(),'');
 await page.locator('#undo').click();await save();
 assert.equal(await page.locator('[data-upgrade="2"]').inputValue(),'【升级Z890】');
 await page.locator('[data-hardware-addon="0"]').selectOption('');await save();
 assert.equal(state.configs.find(c=>c.id==='config-test').addons[0].hardwareUpgradeConfirmed,undefined);
 // 真实 Canvas 绘图：核对详情图与 SKU 图使用同一手动选择结果。
 const drawing=[];
 for(const show of [false,true]){
  // 人工确认只从真实可见下拉提交；纯渲染接收保存后的副本，不改工作台模型。
  await page.locator('[data-hardware-upgrade="2"]').selectOption(show?'use':'');await save();
  const rendered=await page.evaluate(async config=>{
   const {renderPoster}=await import('/workbench/poster.js');
   const original=CanvasRenderingContext2D.prototype.fillText,results=[];let texts=[];
   CanvasRenderingContext2D.prototype.fillText=function(text,...args){texts.push(String(text));return original.call(this,text,...args);};
   try{for(const layout of ['long','square']){
    texts=[];await renderPoster({...config,layout,skuExportMode:'dedicated',showUpgrades:true,caseImage:'',addons:[]});
    results.push({layout,found:texts.join('').includes('升级Z890')});
   }}finally{CanvasRenderingContext2D.prototype.fillText=original;}
   return results;
  },state.configs.find(c=>c.id==='config-test'));
  drawing.push(...rendered.map(row=>({...row,show})));
 }
 for(const result of drawing)assert.equal(result.found,result.show,JSON.stringify(result));
 assert.deepEqual(errors,[]);console.log(JSON.stringify({status:'passed',checks:['总表整条及部分隐藏','浅色和深色单行布局','价格展开卡片','配置图实时同步','保存重载','快捷键撤销和重做','旧版手动展示与加购选择'],saveReceipts:receipts.length,drawing,errors}));
}finally{await browser.close();}
