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
const template=structuredClone(config);Object.assign(template,{id:'template-test',productId:'template-group',product:'验收模板组',productCategory:'主机模板',name:'模板配置'});
const secondTemplate=structuredClone(template);Object.assign(secondTemplate,{id:'template-second',name:'模板配置2',version:'第二套',skuId:'45678901234567890123',productUrl:'https://example.invalid/old-template'});
let state=normalizeWorkspaceState({revision:1,updatedAt:new Date().toISOString(),configs:[config,template,secondTemplate],sourceCatalog:[{sourceId:'source-cpu',shopId:'intel',slot:'CPU',name:'测试CPU',goodsId:'11111111111111111111',erp:100,tax:120}],costSource:[{goodsId:'11111111111111111111',name:'测试CPU',erp:100,tax:120},{goodsId:'22222222222222222222',name:'测试内存',erp:50,tax:60}],templates:[],caseGallery:[],shopSettings:{intel:{coupon:0}},logs:[]},[]);
const receipts=[],errors=[];let delayed=0;
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage({bypassCSP:true,viewport:{width:1500,height:1100},permissions:['clipboard-read','clipboard-write']});page.on('pageerror',error=>{errors.push(error.message);console.error('PAGE',error.stack);});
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
 await page.locator('[data-product-toggle="product-test"] .link-arrow').click();await page.locator('[data-id="config-test"]').click();await page.locator('[data-continuous-config="config-test"]').waitFor();
 // 折叠释放行节点，重新展开保留选择及活动项，Enter 仍能打开配置。
 await page.locator('[data-id="config-test"] input').check();
 await page.locator('[data-product-toggle="product-test"] .link-arrow').click();await page.locator('[data-id="config-test"]').waitFor({state:'detached'});assert.equal(await page.locator('[data-id="config-test"]').count(),0);
 await page.locator('[data-product-toggle="product-test"] .link-arrow').click();assert.equal(await page.locator('[data-id="config-test"] input').isChecked(),true);assert.equal(await page.locator('[data-id="config-test"]').getAttribute('aria-current'),'true');
 await page.locator('[data-id="config-test"]').focus();await page.keyboard.press('Enter');await page.locator('[data-continuous-config="config-test"]').waitFor();
 await page.locator('[data-id="config-test"] input').uncheck();
 const save=async()=>{await page.locator('#save').click();await page.waitForFunction(()=>!window.workbenchHasPendingChanges());};
 const live=()=>state.configs.find(c=>c.id==='config-test');
 await openWorkbenchEditor(page,'modules');await page.locator('#shop-title').fill('验收店铺标题');await page.locator('#footer-text').fill('验收页脚');await page.locator('#add-module').click();const custom=page.locator('[data-custom-text]').last();await custom.fill('新增模块正文');await save();assert.equal(live().footer,'验收页脚');assert.equal(live().modules.at(-1).text,'新增模块正文');
 await page.locator('[data-move][data-dir="-1"]').last().click();await save();assert.equal(live().modules.at(-2).text,'新增模块正文');
 await openWorkbenchEditor(page,'modules');delayed=400;await page.locator('#footer-text').fill('先保存');await page.locator('#save').click();await page.locator('#footer-text').evaluate(node=>{window.__inputNode=node;node.focus();node.value='中文组合中';node.setSelectionRange(2,4);node.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));node.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true}));});
 await page.waitForTimeout(600);assert.equal(await page.locator('#footer-text').evaluate(node=>node===window.__inputNode&&node.value==='中文组合中'&&node.selectionStart===2&&node.selectionEnd===4),true);await page.locator('#footer-text').dispatchEvent('compositionend');await save();assert.equal(live().footer,'中文组合中');
 await page.locator('#undo').click();await save();assert.notEqual(live().footer,'中文组合中');await page.locator('#redo').click();await save();assert.equal(live().footer,'中文组合中');
 const templateHeader=page.locator('#template-section-toggle');
 await templateHeader.locator('strong').click();
 assert.equal(await templateHeader.getAttribute('aria-expanded'),'false');
 await templateHeader.locator('strong').click();
 const sidebarTemplates=page.locator('[data-react-templates]');
 assert.equal(await sidebarTemplates.locator('[data-template-product-toggle]').count(),1);
 assert.equal(await sidebarTemplates.locator('.config-item').count(),0);
 assert.deepEqual(await sidebarTemplates.locator('.template-library-toolbar button').allTextContents(),['新建','复制','删除','导出','导入']);
 await sidebarTemplates.locator('[data-template-product-toggle="template-group"]').click();
 await page.locator('[data-host-template-edit="template-test"]').click();
 await page.locator('[data-id="config-test"]').click();await page.locator('#add-template').click();await page.locator('[data-template-fold]').first().click();await page.locator('.template-choice').first().check();await page.locator('#template-use').click();await page.waitForFunction(()=>!document.querySelector('#dialog').open);await save();assert.equal(state.configs.length,4);
 // 模板表放在草稿入口前，表内勾选只作用于当前模板组。生成后复用原草稿区和保存路径。
 assert.equal(await page.locator('#template-section-toggle').evaluate(node=>Boolean(node.compareDocumentPosition(document.querySelector('[data-zone-toggle="draft"]'))&Node.DOCUMENT_POSITION_FOLLOWING)),true);
 await page.locator('[data-template-product-toggle="template-group"] strong').click();
 const sheet=page.locator('#host-template-sheet');
 assert.equal(await sheet.locator('tbody tr').count(),2);
 const card=page.locator('[data-template-product-toggle="template-group"]');
 assert.equal(await card.getAttribute('data-template-active'),'true');
 await sidebarTemplates.locator('[data-template-area-action="duplicate"]').isEnabled().then(enabled=>assert.equal(enabled,true));
 if(process.env.WORKBENCH_TEMPLATE_SIDEBAR_SCREENSHOT)await sidebarTemplates.locator('.template-library-section').screenshot({path:process.env.WORKBENCH_TEMPLATE_SIDEBAR_SCREENSHOT});
 await card.locator('strong').dblclick();
 await page.locator('.host-template-rename').fill('模板改名验收');
 await page.locator('.host-template-rename').press('Enter');
 assert.equal(await card.getAttribute('data-template-dirty'),'true');
 assert.equal(await sheet.locator('h2').first().textContent(),'模板改名验收');
 await sheet.locator('#host-template-save').focus();
 await page.keyboard.press(process.platform==='darwin'?'Meta+z':'Control+z');
 assert.equal(await card.getAttribute('data-template-dirty'),'false');
 assert.equal(await card.locator('strong').textContent(),'验收模板组');
 assert.deepEqual(await sheet.locator('thead th').allTextContents(),['勾选','序号','短名称','CPU','显卡','主板','内存','硬盘','电源','操作']);
 await sheet.locator('#host-template-good-id').check();assert.match(await sheet.textContent(),/GoodID 11111111111111111111/);
 await sheet.getByRole('button',{name:'全选',exact:true}).click();
 assert.match(await sheet.textContent(),/已选 2 套/);
 await sheet.locator('[data-host-template-pick="template-second"]').uncheck();
 await sheet.getByRole('button',{name:'反选',exact:true}).click();
 assert.equal(await sheet.locator('[data-host-template-pick="template-second"]').isChecked(),true);
 assert.equal(await sheet.locator('[data-host-template-pick="template-test"]').isChecked(),false);
 await sheet.locator('#host-template-change').fill('全部内存换白色');
 assert.match(await sheet.locator('.host-template-copy-preview').textContent(),/1 套[\s\S]*2号[\s\S]*改动：全部内存换白色/);
 assert.equal(await sheet.locator('#host-template-create').isDisabled(),true);
 await sheet.locator('#host-template-copy').click();
 const clipboard=await page.evaluate(()=>navigator.clipboard.readText());
 assert.equal(clipboard.replace(/\r\n/g,'\n'),await sheet.locator('.host-template-copy-preview').textContent());
 await sheet.locator('#host-template-change').fill('');
 if(process.env.WORKBENCH_TEMPLATE_SCREENSHOT)await page.screenshot({path:process.env.WORKBENCH_TEMPLATE_SCREENSHOT});
 await sheet.locator('#host-template-create').click();
 await page.locator('#host-template-link-name').fill('从模板生成的草稿');
 await page.locator('#host-template-link-save').click();
 await page.waitForFunction(()=>!document.querySelector('#dialog').open);
 await save();
 const copied=state.configs.filter(c=>c.product==='从模板生成的草稿');
 assert.equal(copied.length,1);assert.equal(copied[0].version,'第二套');assert.equal(copied[0].productDraft,true);
 assert.notEqual(copied[0].productId,template.productId);
 assert.equal(copied[0].productUrl,'');assert.equal(copied[0].spu,'');assert.equal(copied[0].skuId,'');
 assert.deepEqual(copied[0].parts.filter(p=>p.goodsId).map(p=>p.goodsId),secondTemplate.parts.map(p=>p.goodsId));
 assert.equal(state.configs.find(c=>c.id==='template-second').skuId,secondTemplate.skuId);
 assert.equal(await page.locator('[data-zone-toggle="draft"]').getAttribute('aria-expanded'),'true');
 assert.equal(await page.locator('[data-list-product="'+copied[0].productId+'"]').isVisible(),true);
 const updateSource=(label,goodsId,qty,priceCents)=>{
  state.sourceCatalog.find(row=>row.sourceId==='source-cpu').addonChoices=[
   {id:'cpu-upgrade-fixture',enabled:true,label,goodsId,qty,priceCents,originalQty:1},
  ];
 };
 const reopenAndSave=async name=>{
  await page.reload();await page.waitForFunction(()=>window.workbenchReady===true);
  if(await sidebarTemplates.locator('[data-template-product-toggle="template-group"]').count()===0)
   await sidebarTemplates.locator('#template-section-toggle .zone-arrow').click();
  await card.locator('strong').click();
  await sheet.locator('tbody tr').first().waitFor();
  await card.locator('strong').dblclick();
  await page.locator('.host-template-rename').fill(name);
  await page.locator('.host-template-rename').press('Enter');
  page.once('dialog',dialog=>dialog.accept());
  await sheet.locator('#host-template-save').click();
  await page.waitForFunction(()=>!window.workbenchHasPendingChanges());
  return state.configs.find(c=>c.id==='template-second');
 };
 // 本地合成后端只在内存保存；模拟已维护来源，重开界面后通过模板的原按钮保存。
 updateSource('第一版加购','3151',1,19900);
 const firstSaved=await reopenAndSave('主机模板保存一');
 assert.match(firstSaved.parts.find(p=>p.slot==='CPU').upgrade,/第一版加购/);
 assert.equal(firstSaved.addons.find(a=>a.sourceId==='source-cpu').choices[0].goodsId,'3151');
 updateSource('第二版双件','3152',2,29999);
 const secondSaved=await reopenAndSave('主机模板保存二');
 assert.match(secondSaved.parts.find(p=>p.slot==='CPU').upgrade,/第二版双件/);
 assert.deepEqual(secondSaved.addons.find(a=>a.sourceId==='source-cpu').choices[0],
  {id:'cpu-upgrade-fixture',enabled:true,label:'第二版双件',goodsId:'3152',qty:2,priceCents:29999,originalQty:1});
 assert.equal(state.configs.find(c=>c.id==='config-test').addons.some(a=>a.sourceId==='source-cpu'),false);
 assert.deepEqual(errors,[]);assert.ok(receipts.length>=7);console.log(JSON.stringify({status:'passed',scenarios:['模块样式顺序','延迟保存与中文组合光标','撤销重做','模板选择导入','主机模板表选择及生成草稿','来源更新后模板重开与二次保存'],saveReceipts:receipts.length,configs:state.configs.length,errors},null,2));
}finally{await browser.close();}
