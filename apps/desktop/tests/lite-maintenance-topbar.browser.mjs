/** 在隔离 Edge 中用合成响应验收真实工作台的两个轻量维护表入口。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {clickWorkbenchControl,closeWorkbenchDialog} from './review-frontend-visible-ui.mjs';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {liteWorkbookBaseline} from '../public/workbench/lite-maintenance-workbook.js';

const desktop=fileURLToPath(new URL('../',import.meta.url));
const markup=await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8');
const html=markup.replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);
 window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 if(window.testLiteMaintenance)window.workbenchLiteMaintenance=window.testLiteMaintenance;
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`);
const shopIds=['intel','gigabyte','jonsbo'];
const deployment='lite-topbar-test';
const metadata={dataVersion:3,sourceCatalog:[],costSource:[],templates:[],caseGallery:[],logs:[],
 shopSettings:Object.fromEntries(shopIds.map(shop=>[shop,{}]))};
const config={...blankConfig(null,{id:'link',name:'合成链接',shopId:'intel'},'合成配置'),id:'config',price:1000,nasVersion:'1'};
const server=await createServer({root:desktop,server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error'});
const errors=[];
let browser;
try{
 await server.listen();
 const origin=new URL(server.resolvedUrls.local[0]).origin;
 browser=await chromium.launch({channel:'msedge',headless:true});
 async function openWorkbench({nas=false,viewer=false,webLite=false,bridge=true,holdDetails,holdRead}={}){
  const page=await browser.newPage({viewport:{width:1440,height:900},bypassCSP:true});
  page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.message));
  const calls=[];
  // 旧草稿仅清除当前终端和当前账号的废键，不应误清其他账号。
  if(nas)await page.addInitScript(deployment=>{
   for(const uid of ['fixture','other'])localStorage.setItem('diy-nas-price-draft:'+JSON.stringify([deployment+':main',JSON.stringify(['test',uid])]),uid);
  },deployment);
  if(bridge)await page.exposeFunction('testLiteMaintenance',async(command,{shop})=>{
   calls.push([command,shop]);
   const exists=shop==='intel',path=exists?'合成维护表.xlsb':null;
   if(command==='lite_maintenance_status')return {shop,path,exists};
   if(command==='lite_maintenance_read'&&holdRead){
    await holdRead.promise;
    // 本机合成库为空，这份已改价的工作簿行应被标为配置冲突。
    return {path,fingerprint:'fixture',deployment:'local',rows:[{row:3,key:config.id,link:'link',version:'1',
     name:config.name,price:1100,baseline:JSON.stringify(liteWorkbookBaseline(config,'nas'))}]};
   }
   throw Error('未预期的轻量维护表命令 '+command);
  });
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.origin!==origin)return route.abort();
   if(url.pathname==='/workbench/lite-topbar-fixture')return route.fulfill({contentType:'text/html',body:html});
   if(url.pathname==='/catalog.json')return route.fulfill({json:[]});
   if(!url.pathname.startsWith('/api/'))return route.continue();
   const path=url.pathname.replace(/^\/api\/native-nas/,'');
   const reply=data=>route.fulfill({json:{ok:true,data}});
   if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:deployment,deployment_id:deployment}});
   if(path==='/api/v1/me')return route.fulfill({json:{ok:true,uid:'fixture',workspace_id:'test',deployment_id:deployment,
    shops:shopIds.map(shop_id=>({shop_id,role:viewer?'viewer':'operations'})),
    shop_capabilities:Object.fromEntries(shopIds.map(shop=>[shop,{data_source:shop+'_live',
     configuration_writes:!viewer,workspace_writes:!viewer}]))}});
   if(path.endsWith('/workspace/activity'))return reply({page:0,pageSize:30,total:1,
    rows:[{kind:'quotations',resource_id:'config',created_at:new Date().toISOString(),action:'update'}]});
   if(path.endsWith('/workspace/quotations/config'))return reply({spu:'001',sku_id:'002',amount_cents:123400,published:true});
   if(path.endsWith('/workspace-index'))return reply({revision:'1',updatedAt:null,
    summaries:holdDetails?[{...summaryOf(config),nasVersion:'1'}]:[]});
   if(path.endsWith('/workspace-catalog'))return reply(metadata);
   if(path.endsWith('/configurations/config')){
    await holdDetails.promise;
    return reply({document:config,version:'1',dependencies:{sources:{},costs:{}}});
   }
   if(path==='/api/workspace/index')return route.fulfill({json:{revision:1,metadata,summaries:[]}});
   if(path==='/api/state')return route.fulfill({json:{...metadata,revision:1,configs:[]}});
   if(path==='/api/session')return route.fulfill({json:{defaultOperator:'隔离验收'}});
   return reply([]);
  });
  const url=new URL('/workbench/lite-topbar-fixture',origin);
  if(nas)url.searchParams.set('workspace','nas');
  if(webLite)url.searchParams.set('mode','web-lite');
  await page.goto(url.href);
  await page.waitForFunction(()=>window.workbenchReady||document.querySelector('#save-status').textContent==='载入失败');
  assert.ok(await page.evaluate(()=>window.workbenchReady),await page.locator('#editor').textContent());
  return {page,calls,topbar:page.locator('#topbar-lite-maintenance'),price:page.locator('#pp-lite-maintenance'),
   dialog:page.locator('#lite-maintenance-dialog')};
 }
 const waitState=(button,state)=>button.locator(`.lms-dot[data-state="${state}"]`).waitFor({state:'attached'});
 async function assertIndicatorPair(topbar,price,state){
  await waitState(topbar,state);await waitState(price,state);
  assert.equal(await topbar.getAttribute('title'),await price.getAttribute('title'));
 }

 const holdDetails=Promise.withResolvers();
 const {page,topbar,price,dialog}=await openWorkbench({nas:true,holdDetails});
 assert.equal(await page.locator('#price-profit-page').isVisible(),false);
 assert.equal(await topbar.innerText(),'轻量维护表同步');
 assert.deepEqual(await topbar.evaluate(button=>({previous:button.previousElementSibling.id,next:button.nextElementSibling.id,
  gap:getComputedStyle(button).gap,alignment:getComputedStyle(button).alignItems,background:getComputedStyle(button).backgroundColor,
  sameCut:getComputedStyle(button).clipPath===getComputedStyle(document.querySelector('#erp-sync')).clipPath})),
 {previous:'nas-catalog-receipts',next:'save',gap:'6px',alignment:'center',background:'rgb(53, 53, 53)',sameCut:true});
 for(const id of ['nas-workspace-plan','nas-retry-save','nas-catalog-receipts']){
  assert.ok(await topbar.evaluate((button,id)=>document.getElementById(id).compareDocumentPosition(button)&Node.DOCUMENT_POSITION_FOLLOWING,id));
 }
 await assertIndicatorPair(topbar,price,'bound');
 await topbar.click();
 const closeButton=dialog.locator('.lms-close:enabled');
 await closeButton.waitFor();
 // 测量按钮外框与字符的渲染位置，允许小于等于 1px 的字体度量误差。
 const closeLayout=await closeButton.evaluate(button=>{
  const bounds=button.getBoundingClientRect();
  const range=document.createRange();
  range.selectNodeContents(button);
  const glyph=range.getBoundingClientRect();
  return {text:button.textContent,width:bounds.width,height:bounds.height,
   offsetX:glyph.left+glyph.width/2-(bounds.left+bounds.width/2),
   offsetY:glyph.top+glyph.height/2-(bounds.top+bounds.height/2)};
 });
 assert.equal(closeLayout.text,'×');
 assert.deepEqual([closeLayout.width,closeLayout.height],[28,28],'关闭按钮实际尺寸');
 assert.ok(Math.abs(closeLayout.offsetX)<=1,'× 水平偏移 '+closeLayout.offsetX+'px');
 assert.ok(Math.abs(closeLayout.offsetY)<=1,'× 垂直偏移 '+closeLayout.offsetY+'px');
 assert.equal(await dialog.evaluate(el=>el.parentElement===document.body&&el.matches(':modal')),true);
 assert.equal(await dialog.locator('.lms-shop-picker').isVisible(),false);
 const palette=()=>dialog.evaluate(el=>{
  const style=getComputedStyle(el),head=getComputedStyle(el.querySelector('.lms-head'));
  const primary=getComputedStyle(el.querySelector('[data-act=diff]'));
  return [style.backgroundColor,style.color,style.borderTopColor,style.fontSize,style.fontFamily.split(',')[0],
   head.backgroundColor,primary.backgroundColor,primary.color,primary.clipPath,style.borderRadius,style.boxShadow];
 });
 const light=['rgb(255, 255, 255)','rgb(22, 22, 22)','rgb(209, 209, 204)','13px','"Segoe UI"',
  'rgb(244, 244, 242)','rgb(38, 38, 38)','rgb(255, 255, 255)','none','0px','none'];
 assert.deepEqual(await palette(),light);
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:'dark'})));
 const dark=['rgb(29, 29, 29)','rgb(237, 237, 237)','rgb(63, 63, 63)','13px','"Segoe UI"',
  'rgb(22, 22, 22)','rgb(255, 250, 0)','rgb(22, 22, 22)','none','0px','none'];
 assert.deepEqual(await palette(),dark);
 await page.evaluate(()=>window.openedFromTopbar=document.querySelector('#lite-maintenance-dialog'));
 await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
 await page.getByRole('button',{name:'价格',exact:true}).click();
 await page.waitForFunction(()=>window.workbenchPriceProfitView.detailsPending());
 assert.equal(await topbar.isDisabled(),true);
 assert.equal(await price.isDisabled(),true);
 assert.equal(await topbar.isVisible(),false);assert.equal(await page.locator('#save').isVisible(),false);
 assert.equal(await price.isVisible(),true);
 holdDetails.resolve();
 await price.click();await dialog.locator('.lms-close:enabled').waitFor();
 assert.equal(await dialog.evaluate(el=>el===window.openedFromTopbar),true);
 assert.deepEqual(await palette(),dark);
 await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
 await page.locator('.pp-menu > summary').click();await page.locator('#pp-back').click();await topbar.waitFor();await page.locator('#save').waitFor();
 // 从真实记录入口定位已确认的历史报价，只允许回读，不能再编辑或发布。
 assert.deepEqual(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('diy-nas-price-draft:')).map(k=>localStorage[k])),['other']);
 await clickWorkbenchControl(page,'#logs-open');
 await page.locator('#activity-list [data-activity-locate]').click();
 await page.locator('#dialog-title').getByText('维护表报价与销售可见状态').waitFor();
 assert.match((await page.locator('#dialog-body').innerText()).replaceAll(',',''),/SPU 001 · SKU 002[\s\S]*已确认到手价 ¥1234[\s\S]*已向销售发布/);
 assert.equal(await page.locator('#dialog-body :is(button,input,select,textarea)').count(),0);
 await closeWorkbenchDialog(page);
 await page.close();

 const holdRead=Promise.withResolvers();
 async function assertNoPackAction(root){
  await root.locator('.rail-navigation').getByRole('button',{name:'维护',exact:true}).click();
  assert.equal(await root.locator('#rail-tool-panel').getByRole('button',{name:'加购包维护'}).count(),0);
  await root.keyboard.press('Escape');
 }
 const local=await openWorkbench({holdRead});
 await assertNoPackAction(local.page);
 await assertIndicatorPair(local.topbar,local.price,'bound');
 await local.topbar.click();await local.dialog.locator('.lms-close:enabled').waitFor();
 await local.dialog.locator('[data-act=diff]').click();
 assert.equal(await local.page.evaluate(()=>window.workbenchPriceProfitView.sheetBusy()),true);
 await local.page.keyboard.press('Escape');
 assert.equal(await local.dialog.isVisible(),true);
 assert.match(await local.page.evaluate(()=>window.workbenchBeforeQuit().catch(error=>error.message)),/等待轻量维护表同步完成/);
 holdRead.resolve();
 await assertIndicatorPair(local.topbar,local.price,'conflict');
 const header=local.dialog.locator('.lms-diff-table th').first();
 assert.equal(await header.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(38, 38, 38)');
 assert.equal(await header.evaluate(el=>getComputedStyle(el).borderRightColor),'rgb(68, 68, 68)');
 await local.page.keyboard.press('Escape');await local.dialog.waitFor({state:'hidden'});
 await local.page.locator('#shop-picker').selectOption('gigabyte');
 await local.page.waitForFunction(()=>document.querySelector('#shop-card').dataset.shop==='gigabyte');
 await waitState(local.topbar,'unbound');await waitState(local.price,'conflict');
 await local.topbar.click();await local.dialog.locator('.lms-close:enabled').waitFor();
 assert.equal(await local.dialog.locator('.lms-shop-tag').innerText(),'技嘉旗舰店');
 await local.page.close();

 for(const mode of [{nas:true,viewer:true},{nas:true,webLite:true},{bridge:false}]){
  const hidden=await openWorkbench(mode.viewer?{...mode,holdDetails:{promise:Promise.resolve()}}:mode);
  if(mode.viewer){
   const root=hidden.page;
   await assertNoPackAction(root);
   await root.locator('[data-product-toggle="link"]').first().waitFor();
   if(!await root.locator('[data-id="config"]').isVisible())await root.locator('[data-product-toggle="link"] .link-arrow').click();
   await root.locator('[data-id="config"]').click();
   await root.locator('[data-continuous-config="config"]').waitFor();
   assert.equal(await root.locator('.heading-actions .ov-link-more').isVisible(),false);
   assert.equal(await root.locator('#product-panel').evaluate(n=>n.inert),false);
   assert.equal(await root.locator('.link-batch-menu').isVisible(),false);
   assert.deepEqual(await root.locator('.product-actions > :visible').evaluateAll(rows=>rows.map(row=>row.id)),['overview','copy-open','product-stock-check']);
   for(const id of ['overview','copy-open','product-stock-check']){
    const button=root.locator('#'+id);
    await button.click();
    assert.ok((await root.locator('#toast').innerText()).includes('只读账号，'+(await button.innerText()).trim()));
   }
   assert.equal(await root.locator('#copy-shop').evaluate(n=>n.hidden),true);
  }
  assert.equal(await hidden.topbar.isVisible(),false,JSON.stringify(mode));
  assert.deepEqual(hidden.calls,[]);
  await hidden.page.close();
 }
 assert.deepEqual(errors,[]);
 console.log('顶栏轻量维护表 Edge 验收通过：入口位置、可见权限、浅深主题、明细加载、同一弹窗、忙时关闭保护、状态同步、本地切店、历史报价只读、旧草稿清理与加购权限。');
}finally{
 await browser?.close();
 await server.close();
}
