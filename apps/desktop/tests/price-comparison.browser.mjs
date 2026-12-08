/** 验证主编辑器与全功能独立价格窗的真实页面、共享 IndexedDB、刷新及定位。仅连接回环合成 API。 */
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {saveSpecialAddon} from '../public/workbench/overview-special-addon.js';

const desktop=fileURLToPath(new URL('../',import.meta.url)),total=100,target='intel-30',actor=['workspace-fixture','operator-fixture'];
const calls=[],writes=[],confirmed=[],errors=[],versions=new Map(),catalog={};
const shops=['intel','gigabyte','jonsbo'],docs=new Map();
for(const shop of shops){
 const part={sourceId:'part-'+shop,shopId:shop,goodsId:'100',name:'测试处理器',slot:'CPU',qty:1,tax:420,erp:386};
 const replacement={...part,sourceId:'other-'+shop,goodsId:'200',name:'替换处理器'};
 catalog[shop]={sourceCatalog:[part,replacement],costSource:[part,replacement].map(row=>({...row,stockAvailable:99})),shopSettings:{[shop]:{coupon:0}},addonPacksSupported:true};
 for(let i=0;i<(shop==='intel'?total:4);i++){
  const product={id:shop+'-link-'+(i%2),name:'核对链接 '+(i%2),spu:'000'+(i%2),shopId:shop};
  const config=blankConfig(null,product,'对照配置 '+i);
  Object.assign(config,{id:shop+'-'+i,shopId:shop,workspaceOrder:i,price:2200+i,skuId:'00080'+i,parts:[{...part}],actualParts:[{...part}],addons:[]});
  const saved=i===0?saveSpecialAddon(config,'CPU',{choices:[{id:'upgrade',goodsId:'200',label:'替换处理器',
   qty:1,originalQty:1,priceCents:10000,enabled:true}]},catalog[shop].sourceCatalog):config;
  docs.set(config.id,saved);
 }
}

let revision=1,context,server,browser;
async function serve(req,res,url){
 const child=url.searchParams.get('window')==='price-profit';
 const viewer=url.searchParams.get('viewer')==='1';
 const route=url.pathname.replace('/api/native-nas','');
 const shop=url.searchParams.get('shop_id')||'intel';
 const reply=data=>{res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify(data));};
 if(viewer&&req.method!=='GET'){
  writes.push({viewer,child,route,method:req.method});res.statusCode=403;return reply({ok:false,error:'FORBIDDEN'});
 }
 if(req.method==='POST'&&route==='/api/v1/operations/workspace/source-usage')return reply({ok:true,data:[]});
 if(req.method==='PUT'&&route.startsWith('/api/v1/operations/configurations/')){
  const id=route.split('/').at(-1);let raw='';for await(const chunk of req)raw+=chunk;
  const input=JSON.parse(raw);
  if(!docs.has(id)||id!==input.document?.id||input.expected_version!==String(versions.get(id)||1)||input.document.shopId!==shop){
   res.statusCode=409;return reply({ok:false,error:'VERSION_CONFLICT'});
  }
  docs.set(id,input.document);revision++;versions.set(id,revision);
  const receipt={shop_id:shop,configuration_id:id,version:String(revision),operation_id:input.operation_id,archived:false};
  confirmed.push({child,...receipt});return reply({ok:true,data:receipt});
 }
 if(req.method!=='GET'){writes.push({child,route,method:req.method});res.statusCode=405;return reply({ok:false,error:'FORBIDDEN'});}
 calls.push({child,route,shop});
 if(route==='/settings')return reply({configured:true,main_editor:true,endpoint_id:'comparison-fixture',deployment_id:'compare-local'});
 if(route==='/api/v1/me')return reply({ok:true,uid:viewer?'viewer-fixture':actor[1],workspace_id:actor[0],deployment_id:'compare-local',
  shops:shops.map(shop_id=>({shop_id,role:viewer?'viewer':'operations'})),shop_capabilities:Object.fromEntries(shops.map(id=>[id,{data_source:id+'_live',configuration_writes:!viewer,workspace_writes:!viewer,shared_sources:!viewer}]))});
 if(route.endsWith('/workspace-index'))return reply({ok:true,data:{revision:String(revision),updatedAt:null,
  summaries:[...docs.values()].filter(c=>c.shopId===shop).map(c=>({...summaryOf(c),nasVersion:String(versions.get(c.id)||1)}))}});
 if(route.endsWith('/workspace-catalog'))return reply({ok:true,data:catalog[shop]});
 const resource=route.match(/\/(costs|sources)\/([^/]+)$/);
 if(resource){
  const document=resource[1]==='costs'?catalog[shop].costSource.find(row=>row.goodsId===resource[2]):
   catalog[shop].sourceCatalog.find(row=>row.sourceId===resource[2]);
  if(document)return reply({ok:true,data:{document,version:'1'}});
 }
 const id=route.match(/\/configurations\/([^/]+)$/)?.[1];
 if(id){
  const doc=docs.get(id);if(!doc||doc.shopId!==shop){res.statusCode=404;return reply({ok:false,error:'NOT_FOUND'});}
  return reply({ok:true,data:{version:String(versions.get(id)||1),document:doc,dependencies:{costs:{'100':'1'},sources:{['part-'+shop]:'1'}}}});
 }
 return reply({ok:true,data:[]});
}
const details=(child,from=0)=>calls.slice(from).filter(c=>c.child===child&&c.route.includes('/configurations/')).map(c=>c.route.split('/').at(-1));

const layout=view=>view.locator('#price-profit-page').evaluate(page=>{
 const box=el=>{
  const {left,top,width,height,right,bottom}=el.getBoundingClientRect();
  return {left,top,width,height,right,bottom};
 };
 const rect=selector=>box(document.querySelector(selector));
 const style=selector=>getComputedStyle(document.querySelector(selector));
 const checkboxes=['#pp-select-all','[data-pp-pick-link]','[data-pp-pick]'].map(selector=>{
  const checkbox=page.querySelector(selector);
  const {colorScheme,appearance}=getComputedStyle(checkbox);
  return {scheme:colorScheme,appearance,checked:checkbox.checked};
 });
 const grid=page.querySelector('.pp-grid');
 const root=document.documentElement;
 return {
  viewport:[innerWidth,innerHeight],documentWidth:root.scrollWidth,bodyWidth:document.body.scrollWidth,
  bodyPadding:style('body').paddingLeft,bodyOverflow:style('body').overflowX,
  topbar:rect('.topbar'),topbarControls:rect('.top-right'),workspace:rect('.workspace'),page:box(page),
  header:rect('.pp-header'),actions:rect('.pp-actions'),toolbar:rect('.pp-toolbar'),summary:rect('.pp-summary'),
  footer:rect('.pp-footer'),grid:box(grid),gridScroll:[grid.scrollWidth,grid.scrollHeight],
  rail:{display:style('.reui-rail').display,width:rect('.reui-rail').width},
  scheme:getComputedStyle(page).colorScheme,theme:root.dataset.workbenchTheme,
  checkboxes,
  paint:['.topbar','#price-profit-page','.pp-letters th','.pp-fields th','.pp-footer'].map(selector=>{
   const {backgroundColor,color,fontSize}=style(selector);
   return [backgroundColor,color,fontSize];
  }),
  groups:[...page.querySelectorAll('[data-pp-collapse]')].map(el=>el.getAttribute('aria-expanded')),
  rows:page.querySelectorAll('[data-pp-row]').length,footerText:page.querySelector('.pp-footer').innerText,
 };
});
const hostLayout=page=>page.locator('.legacy-workbench-frame').evaluate(frame=>{
 const root=document.documentElement,host=frame.closest('main');
 const bounds=el=>{
  const {left,top,width,height}=el.getBoundingClientRect();
  return [left,top,width,height];
 };
 return {viewport:[innerWidth,innerHeight],documentWidth:root.scrollWidth,theme:root.dataset.workbenchTheme,
  scheme:getComputedStyle(root).colorScheme,systemDark:matchMedia('(prefers-color-scheme: dark)').matches,
  host:bounds(host),workbench:bounds(frame.parentElement),frame:bounds(frame)};
});

try{
 server=await createServer({root:desktop,configFile:false,resolve:{alias:{'@':path.join(desktop,'src')}},
  optimizeDeps:{include:['react','react-dom/client']},server:{host:'127.0.0.1',port:0,hmr:false},logLevel:'error',
  plugins:[react(),{name:'price-window-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
   const url=new URL(req.url,'http://127.0.0.1');
   if(url.pathname.startsWith('/api/native-nas'))await serve(req,res,url);else next();
  });}}]});
 await server.listen();const origin=server.resolvedUrls.local[0];
 browser=await chromium.launch({channel:'msedge',headless:true,args:['--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1;localhost']});
 async function openContext(viewer=false){
 context=await browser.newContext({viewport:{width:1500,height:740},colorScheme:'dark',deviceScaleFactor:1.5,
  bypassCSP:true,permissions:['clipboard-read','clipboard-write']});
 context.setDefaultTimeout(15000);context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
 // 模拟 Tauri IPC 和原生窗口事件。两个界面、React 配置卡片及 IndexedDB 都走实际入口。
 await context.addInitScript(({actor,viewer})=>{
  if(viewer&&window!==window.top){
   const open=IDBFactory.prototype.open;
   window.fixtureDraftAccesses=[];
   IDBFactory.prototype.open=function(name,...args){
    if(['diy-nas-drafts','diy-nas-operation-plans'].includes(name)){
     window.fixtureDraftAccesses.push(name);throw Error('浏览账号不应打开草稿或批量队列');
    }
    return open.call(this,name,...args);
   };
  }
  if(window!==window.top)return;
  window.isTauri=true;
  const params=new URLSearchParams(location.search),isChild=()=>window.opener!==null;
  const listeners=new Map(),handlers=new Map();let sequence=0,desiredShop=params.get('shop')||'intel';
  window.navigateRequests=[];window.fixtureUpdates=[];window.fixtureLiteCommands=[];
  window.fixtureEmit=(event,payload)=>{
   for(const [id,entry] of listeners)if(entry.event===event)void handlers.get(entry.handler)?.({id,event,payload});
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:(_,id)=>listeners.delete(id)};
  window.__TAURI_INTERNALS__={
   metadata:{currentWindow:{label:isChild()?'price-profit':'main'}},
   transformCallback(handler){const id=++sequence;handlers.set(id,handler);return id;},
   async invoke(command,args={}){
    if(command==='plugin:event|listen'){
     const id=++sequence;listeners.set(id,args);return id;
    }
    if(command==='plugin:event|unlisten')return;
    if(command==='nas_identity_request')return {status:200,body:JSON.stringify({session:{configured:true,authenticated:true,
     member:{uid:actor[1],workspaceId:actor[0]}}})};
    if(command==='updater_check')return {available:false};
    if(command==='erp_runtime_check')return {hasLocal:false};
    if(command==='nas_native_request'){
     const route=new URL('/api/native-nas'+args.route,location.origin);
     if(isChild())route.searchParams.set('window','price-profit');
     if(viewer)route.searchParams.set('viewer','1');
     const r=await fetch(route,{method:args.method,body:args.body,headers:args.body?{'Content-Type':'application/json'}:undefined});
     return {status:r.status,body:await r.text()};
    }
    if(command==='open_price_profit_window'){
     desiredShop=args.shop;
     if(window.pricePopup&&!window.pricePopup.closed)window.pricePopup.fixtureEmit('price-profit:shop',args.shop);
     else window.pricePopup=window.open('/index.html?view=price-profit&shop='+encodeURIComponent(args.shop),'price-profit');
     return;
    }
    if(command==='price_window_shop')return window.opener?.fixtureShop()??desiredShop;
    if(command==='broadcast_workbench_updated'){
     const other=isChild()?window.opener:window.pricePopup;
     if(other&&!other.closed){other.fixtureUpdates.push(args.update);other.fixtureEmit('workbench:data-updated',args.update);}
     return;
    }
    if(command==='focus_main_and_locate'){
     window.navigateRequests.push(args.payload);window.opener.fixtureEmit('workbench:locate',args.payload);return;
    }
    if(command==='close_price_profit_window'){
     if(!window.pricePopup||window.pricePopup.closed)return;
     const nonce=crypto.randomUUID();
     const reason=await new Promise(resolve=>{
      window.priceCloseReply=reply=>{assertNonce(reply.nonce);resolve(reply.blocked);};
      const assertNonce=received=>{if(received!==nonce)throw Error('价格窗回执不匹配');};
      window.pricePopup.fixtureEmit('price-profit:before-close',nonce);
     });
     if(reason)throw Error(reason);
     window.pricePopup.close();return;
    }
    if(command==='price_window_close_reply'){window.opener.priceCloseReply(args);return true;}
    if(command==='plugin:window|close'){window.fixtureEmit('tauri://close-requested',{});return;}
    if(command==='plugin:window|destroy'){window.close();return;}
    if(command.startsWith('lite_maintenance_'))window.fixtureLiteCommands.push(command);
    if(command==='lite_maintenance_status')return {path:null};
    if(command==='erp_session_request')return {status:200,body:'{}'};
    return null;
   }
  };
  window.fixtureShop=()=>desiredShop;
 },{actor:viewer?[actor[0],'viewer-fixture']:actor,viewer});
 }
 await openContext();
 const main=await context.newPage();await main.goto(new URL('/index.html',origin).href);
 const frame=page=>page.frameLocator('.legacy-workbench-frame');
 const original=frame(main);
 const waitPrice=async view=>{
  await view.locator('#price-profit-page').waitFor();
  await view.locator('#pp-batch:enabled').waitFor();
 };
 async function checkRail(view){
  const rail=view.locator('.reui-rail');
  assert.equal(await rail.getByRole('button',{name:/对照窗|独立窗口打开/}).count(),0);
  assert.equal(await view.locator('#price-profit-compare-open').count(),0);
 }
 await checkRail(original);
 await original.locator('button.rail-nav-button[title="价格与利润"]').click();await waitPrice(original);
 assert.equal(details(false).length,total);
 const opening=context.waitForEvent('page');await original.locator('#pp-comparison-open').click();
 const child=await opening,price=frame(child);await waitPrice(price);
 assert.equal(details(true).length,0);
 assert.equal(await price.locator('.workspace.price-profit-active > section#price-profit-page .pp-table').count(),1);
 assert.equal(await price.locator('.pc-row-actions,#pp-comparison-open').count(),0);
 assert.equal(await price.locator('#pp-back').isVisible(),false);
 for(const id of ['pp-undo','pp-redo','pp-batch','pp-erp-match','pp-stock-check','pp-export-price-template','pp-lite-maintenance','pp-save','pp-shop-settings','pp-new-link','pp-alert'])
  assert.equal(await price.locator('#'+id).count(),1,id);
 const shape=view=>view.locator('.pp-table').evaluate(table=>({
  letters:[...table.tHead.rows[0].cells].map(cell=>[cell.textContent,cell.className,getComputedStyle(cell).position]),
  columns:[...table.querySelectorAll('col')].map(col=>[col.className,col.style.width]),
 }));
 assert.deepEqual(await shape(price),await shape(original));

 const layouts=[];
 async function checkLayout(theme,systemDark,width,height){
  // 主窗加上导航栏宽度，使两个价格区同宽，便于对照首屏各区域的摆放。
  await main.setViewportSize({width:width+57,height});
  await child.setViewportSize({width,height});
  for(const page of [main,child])await page.locator(`html[data-workbench-theme="${theme}"]`).waitFor();
  for(const view of [original,price])await view.locator(`html[data-workbench-theme="${theme}"]`).waitFor();
  const [mainView,childView,mainHost,childHost]=await Promise.all([layout(original),layout(price),hostLayout(main),hostLayout(child)]);
  const label=`${width}×${height} ${theme}, 系统${systemDark?'深色':'浅色'}`;
  assert.deepEqual([childHost.host,childHost.workbench,childHost.frame],Array(3).fill([0,0,width,height]),label);
  for(const element of [childView.topbar,childView.workspace,childView.page]){
   assert.equal(element.left,0,`${label} 独立窗左边缘`);
   assert.ok(Math.abs(element.width-childView.viewport[0])<=1,`${label} 独立窗铺满宽度`);
  }
  assert.equal(childView.bodyPadding,'0px',label);
  assert.deepEqual(childView.rail,{display:'none',width:0});
  for(const [side,view,host] of [['主窗',mainView,mainHost],['独立窗',childView,childHost]]){
   const at=`${label} ${side}`;
   assert.equal(host.systemDark,systemDark,at);
   assert.equal(host.scheme,theme,`${at} 宿主原生配色`);
   assert.equal(view.scheme,theme,`${at} 价格页原生配色`);
   assert.deepEqual(view.checkboxes,Array(3).fill({scheme:theme,appearance:'auto',checked:false}),`${at} 原生复选框`);
   assert.ok(host.documentWidth<=host.viewport[0],`${at} 宿主横向溢出`);
   assert.ok(view.documentWidth<=view.viewport[0]&&view.bodyWidth<=view.viewport[0],`${at} 工作台横向溢出`);
   assert.equal(view.topbar.bottom,view.workspace.top,at);
   assert.equal(view.workspace.bottom,view.viewport[1],at);
   assert.ok(view.topbarControls.right<=view.topbar.right,`${at} 顶栏控件裁剪`);
   assert.ok(view.actions.right<=view.page.right&&view.footer.bottom<=view.page.bottom,`${at} 首屏控件裁剪`);
   assert.ok(view.grid.height>0&&view.gridScroll[0]>view.grid.width&&view.gridScroll[1]>view.grid.height,`${at} 表格滚动区`);
  }
  assert.deepEqual(mainView.rail,{display:'flex',width:57});
  // 先核对真实首屏，再去掉主窗专属按钮，比较相同控件数量下的换行和表格高度。
  const openButton=original.locator('#pp-comparison-open');
  await openButton.evaluate(el=>{el.style.display='none';});
  const sharedMain=await layout(original);
  await openButton.evaluate(el=>el.style.removeProperty('display'));
  for(const section of ['topbar','page','header','toolbar','summary','footer','grid']){
   assert.equal(childView[section].width,sharedMain[section].width,`${label} ${section} 宽度`);
   assert.equal(childView[section].height,sharedMain[section].height,`${label} ${section} 高度`);
  }
  assert.deepEqual(childView.paint,mainView.paint,label);
  assert.deepEqual(childView.groups,['true','false'],label);
  assert.equal(childView.rows,total/2,label);
  assert.deepEqual([childView.groups,childView.rows,childView.footerText],[mainView.groups,mainView.rows,mainView.footerText],label);
  layouts.push({label,main:mainView,independent:childView,mainHost,childHost});
 }
 await checkLayout('light',true,1500,740);
 await original.getByRole('button',{name:'切换为深色界面'}).click();
 await checkLayout('dark',true,1500,740);
 await Promise.all([main.emulateMedia({colorScheme:'light'}),child.emulateMedia({colorScheme:'light'})]);
 await checkLayout('dark',false,960,640);
 await price.getByRole('button',{name:'切换为浅色界面'}).click();
 await checkLayout('light',false,960,640);
 // 初始化和页面切换期间，独立窗也不会因遗留的导航轨类名预留宽度。
 const idlePadding=await price.locator('body').evaluate(body=>{
  const workspace=body.querySelector('.workspace');
  workspace.classList.remove('price-profit-active');
  const withRail=getComputedStyle(body).paddingLeft;
  body.classList.remove('has-reui-rail');
  const withoutRail=getComputedStyle(body).paddingLeft;
  body.classList.add('has-reui-rail');
  workspace.classList.add('price-profit-active');
  return [withRail,withoutRail];
 });
 assert.deepEqual(idlePadding,['0px','0px']);
 await Promise.all([main.setViewportSize({width:1500,height:740}),child.setViewportSize({width:1500,height:740})]);

 const row=(view,id)=>view.locator('[data-pp-row="'+id+'"]');
 const cell=(view,id)=>row(view,id).locator('[data-pp-cell=price]');
 const read=async(view,id)=>Number(await cell(view,id).getAttribute('data-pp-precise'));
 const waitValue=async(view,id,value)=>view.locator('[data-pp-row="'+id+'"] [data-pp-cell=price][data-pp-precise="'+value+'"]').waitFor();
 async function edit(view,id,value){
  const input=cell(view,id);await input.fill(String(value));await input.press('Enter');
  await view.locator('#pp-save:enabled').waitFor();
 }
 async function save(view){await view.locator('#pp-save').click();await view.locator('#pp-save:disabled').waitFor();}
 const clean='intel-32';
 await price.locator('#pp-search').fill('对照配置');
 await price.locator('#pp-product').selectOption(JSON.stringify(['intel','intel-link-0']));
 await price.locator('#pp-flat').click();
 await row(price,target).locator('[data-pp-expand]').click();
 const card=price.locator('[data-pp-card="'+target+'"] .ov-config');
 await card.waitFor();
 await card.locator('.ov-actual[aria-label$="CPU 实际配件"]').dblclick();
 await card.getByRole('combobox',{name:/CPU 实际配件/}).fill('替换处理器');
 await price.getByRole('option',{name:/替换处理器/}).click();
 const quantity=card.locator('input[aria-label$="CPU实际数量"]');
 await quantity.fill('2');await quantity.press('Enter');
 await edit(price,target,3100);

 // 主窗尝试编辑独立窗已落盘的同一行，CAS 和持久所有权均禁止接管。
 await cell(original,target).fill('9999');await cell(original,target).press('Enter');
 await original.locator('#pp-status').getByText('该配置正在另一窗口编辑',{exact:false}).waitFor({state:'attached'});
 assert.equal(await read(original,target),2230);
 assert.equal(confirmed.length,0);
 // 主窗提交其他配置。独立窗保留筛选、滚动、展开及本地草稿，干净行仍更新。
 const grid=price.locator('.pp-grid');
 await grid.evaluate(el=>{el.scrollTop=160;el.scrollLeft=70;});
 const scroll=()=>grid.evaluate(el=>[el.scrollTop,el.scrollLeft]);
 const before=await scroll();assert.ok(before.every(value=>value>0));
 const start=calls.length;
 await edit(original,clean,3200);await save(original);
 await waitValue(price,clean,3200);
 assert.ok(details(true,start).length<=1&&details(true,start).every(id=>id===clean));
 assert.match(await price.locator('#pp-window-notice').textContent(),/已保留当前未保存草稿/);
 assert.equal(await price.locator('#pp-search').inputValue(),'对照配置');
 assert.equal(await price.locator('#pp-product').inputValue(),JSON.stringify(['intel','intel-link-0']));
 assert.equal(await price.locator('#pp-flat').getAttribute('aria-pressed'),'true');
 assert.deepEqual(await scroll(),before);
 assert.equal(await read(price,target),3100);assert.equal(await quantity.inputValue(),'2');

 // 再次从主窗请求打开另一店，以及主窗请求关闭，均保留独立窗草稿。
 await main.evaluate(()=>window.__TAURI_INTERNALS__.invoke('open_price_profit_window',{shop:'gigabyte'}));
 await price.locator('#pp-window-notice').getByText('独立价格窗有未保存草稿',{exact:false}).waitFor({state:'attached'});
 assert.equal(await price.locator('#pp-shop').inputValue(),'intel');
 await assert.rejects(main.evaluate(()=>window.__TAURI_INTERNALS__.invoke('close_price_profit_window')),/独立价格窗有未保存草稿/);
 assert.ok(!child.isClosed());
 await child.evaluate(()=>window.fixtureEmit('tauri://close-requested',{}));
 await child.getByRole('alert').getByText('独立价格窗有未保存草稿',{exact:false}).waitFor();

 const first=confirmed.length,mainRequests=calls.length;
 await save(price);await waitValue(original,target,3100);
 assert.ok(details(false,mainRequests).length<=1&&details(false,mainRequests).every(id=>id===target));
 assert.deepEqual(confirmed.slice(first).map(r=>[r.child,r.configuration_id]),[[true,target]]);
 assert.ok(docs.get(target).actualParts.some(p=>p.slot==='CPU'&&p.goodsId==='200'&&p.qty===2));
 assert.equal(await card.count(),1);

 // 公式栏原「前往配置」沿用配置精确定位，独立价格页继续可编辑。
 await cell(price,target).click();await price.locator('#pp-formula-detail').click();
 await price.locator('#pp-details-config').click();
 await original.locator('.config-item[data-id="'+target+'"][aria-current=true]').waitFor();
 assert.equal(await price.locator('#price-profit-page').isVisible(),true);
 assert.deepEqual((await child.evaluate(()=>window.navigateRequests))[0],{shop:'intel',linkId:'intel-link-0',configurationId:target,actor});
 await main.evaluate(()=>window.__TAURI_INTERNALS__.invoke('open_price_profit_window',{shop:'gigabyte'}));
 await price.locator('#pp-shop option:checked[value="gigabyte"]').waitFor({state:'attached'});
 await waitPrice(price);
 const link=price.locator('.pp-link-group').first();
 await link.locator('[data-pp-select-link]').click();await link.getByRole('button',{name:'跳转'}).click();
 await original.locator('.config-item[data-id="gigabyte-0"][aria-current=true]').waitFor();
 await price.locator('#pp-shop').selectOption('jonsbo');
 await price.locator('#pp-shop option:checked[value="jonsbo"]').waitFor({state:'attached'});
 await waitPrice(price);
 assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
 const closed=child.waitForEvent('close');await main.evaluate(()=>window.__TAURI_INTERNALS__.invoke('close_price_profit_window'));await closed;

 // 同一真实入口以三店浏览身份启动；草稿与批量队列不可用时依旧可以浏览、刷新、定位和关闭。
 await context.close();
 await openContext(true);
 const viewerMain=await context.newPage();
 await viewerMain.goto(new URL('/index.html',origin).href);
 const viewerOriginal=frame(viewerMain);
 await viewerOriginal.locator('[data-product-toggle="intel-link-0"]').click();
 await viewerOriginal.locator('[data-continuous-config="intel-0"]').getByText('独立',{exact:true}).waitFor();
 assert.equal(await viewerOriginal.locator('.ov-addon-special-btn,.ov-addon-fix-btn').count(),0);
 await checkRail(viewerOriginal);
 await viewerOriginal.locator('button.rail-nav-button[title="价格与利润"]').click();
 await cell(viewerOriginal,'intel-0').waitFor();
 const viewerOpening=context.waitForEvent('page');
 await viewerOriginal.locator('#pp-comparison-open').click();
 const viewerChild=await viewerOpening,viewerPrice=frame(viewerChild);
 for(const view of [viewerOriginal,viewerPrice]){
  const amount=cell(view,'intel-0');
  await amount.waitFor();
  assert.deepEqual(await view.locator('#pp-shop option').evaluateAll(options=>options.map(el=>el.value)),shops);
  for(const id of ['pp-undo','pp-redo','pp-batch','pp-erp-match','pp-save','pp-shop-settings','pp-new-link','pp-alert','pp-export-price-template','pp-lite-maintenance']){
   const control=view.locator('#'+id);
   assert.equal(await control.isVisible(),false,id);
   assert.equal(await control.evaluate(el=>el.onclick===null),true,id);
  }
  await amount.click();
  assert.equal(await view.locator('#pp-formula-value').evaluate(el=>el.readOnly),true);
  const pasted=await amount.evaluate(el=>{
   const clipboardData=new DataTransfer();clipboardData.setData('text/plain','9999\t9999');
   return el.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
  });
  assert.equal(pasted,false);
  assert.equal(await amount.evaluate(el=>el.readOnly),true);
  assert.equal(await read(view,'intel-0'),2200);
  await view.locator('#pp-copy-range').click();
  await view.locator('#pp-status').getByText('已复制选区').waitFor({state:'attached'});
  await row(view,'intel-0').locator('[data-pp-expand]').click();
  const detail=view.locator('[data-pp-card="intel-0"] .ov-config');
  await detail.getByText('独立',{exact:true}).waitFor();
  assert.equal(await detail.locator('input,select,[contenteditable],.ov-addon-special-btn').count(),0);
 }
 await viewerOriginal.locator('#pp-shop').selectOption('gigabyte');
 await cell(viewerOriginal,'gigabyte-0').waitFor();
 await viewerPrice.locator('#pp-shop').selectOption('jonsbo');
 await cell(viewerPrice,'jonsbo-0').waitFor();
 await viewerPrice.locator('#pp-search').fill('对照配置');
 const changed=docs.get('jonsbo-0');docs.set(changed.id,{...changed,price:2468});revision++;versions.set(changed.id,revision);
 await viewerMain.evaluate(()=>window.__TAURI_INTERNALS__.invoke('broadcast_workbench_updated',{
  update:{shop:'jonsbo',kind:'configurations',shared:false,ids:['jonsbo-0']},
 }));
 await waitValue(viewerPrice,'jonsbo-0',2468);
 assert.equal(await viewerPrice.locator('#pp-search').inputValue(),'对照配置');
 const viewerLink=viewerPrice.locator('.pp-link-group').first();
 await viewerLink.locator('[data-pp-select-link]').click();
 await viewerLink.getByRole('button',{name:'跳转'}).click();
 await viewerOriginal.locator('.config-item[data-id="jonsbo-0"][aria-current=true]').waitFor();
 for(const [page,view] of [[viewerMain,viewerOriginal],[viewerChild,viewerPrice]]){
  assert.deepEqual(await page.evaluate(()=>window.fixtureLiteCommands),[]);
  assert.deepEqual(await view.locator('body').evaluate(()=>window.fixtureDraftAccesses),[]);
 }
 const viewerClosed=viewerChild.waitForEvent('close');
 await viewerMain.evaluate(()=>window.__TAURI_INTERNALS__.invoke('close_price_profit_window'));await viewerClosed;
 assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
 const result={fullEditor:true,sharedTable:true,cacheWarmDetailRequests:0,bidirectionalSaved:confirmed,casBlocked:true,
  draftPreserved:true,filtersAndScrollPreserved:true,shopAndCloseBlocked:true,crossWindowLocation:true,shops,layouts,
  viewer:{shops,readOnly:true,noWriteRequests:true,noDraftStore:true,refreshAndLocation:true},railComparisonEntry:false,errors};
 const report=process.argv.find(arg=>arg.startsWith('--output='))?.slice(9);
 if(report)await writeFile(report,JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify(result));
}catch(error){
 console.error(JSON.stringify({errors,confirmed,writes,counts:{main:details(false).length,child:details(true).length}}));
 for(const page of context?.pages()??[])console.error(await page.evaluate(()=>({
  url:location.href,opener:!!opener,updates:window.fixtureUpdates,body:document.body.innerText.slice(0,350)
 })).catch(()=>null));
 throw error;
}finally{await context?.close();await browser?.close();await server?.close();}
