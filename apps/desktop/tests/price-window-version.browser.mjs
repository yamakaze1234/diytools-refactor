// 使用无头 Edge、真实价格页与共享 IndexedDB；消息时序和 NAS 数据在回环地址上可控。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';

const origin=new URL(process.env.REACT_TEST_URL??'http://127.0.0.1:5298').origin;
assert.equal(new URL(origin).hostname,'127.0.0.1');
const actor=['price-window-fixture','workspace-test','operator-test'];
const dependencies={costs:{},sources:{}};
const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace(
 '<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
const source=(await readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8')).replace(
 'apply:applyPriceEdits,prepareEdit:preparePriceEdit,',
 `apply:applyPriceEdits,prepareEdit:(ids,options)=>!options?.observedOnly&&window.failPriceEdit&&ids.includes('config-0')
  ?window.failPriceEdit():preparePriceEdit(ids,options),`);
const browser=await chromium.launch({channel:'msedge',headless:true});

async function fixture(run,{localErpSql=false}={}){
 const context=await browser.newContext({viewport:{width:1600,height:1000},bypassCSP:true});
 const docs=new Map(),receipts=new Map(),writes=[],events=[],queries=[],errors=[];
 let revision=1,beforeRead,beforeWrite,rejectDependency,loseReceipt=false,viewer=false;
 const product={id:'link',name:'隔离价格链接',shopId:'intel'};
 for(let i=0;i<11;i++){
  const id='config-'+i;
  docs.set(id,{version:'1',document:{...blankConfig(null,product,'原配置 '+i),id,price:2099+i,workspaceOrder:i},dependencies});
 }
 function advance(id,fields){
  const before=docs.get(id),after={...before,version:String(Number(before.version)+1),document:{...before.document,...fields}};
  docs.set(id,after);revision++;return after;
 }
 function applied(input,id){
  const {version,document}=advance(id,input.document);
  assert.equal(document.id,id);
  return {configuration_id:id,shop_id:'intel',operation_id:input.operation_id,version,archived:false};
 }
 await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.fallback():route.abort());
 await context.route('**/workbench/price-version-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await context.route('**/workbench/app.js',route=>route.fulfill({contentType:'text/javascript',body:source+`
 window.priceProbe={drafts:()=>nasWorkspace.drafts(),open:()=>workbenchPriceProfitView.show(),
  async flush(){await workbenchPriceProfitView.flush();await nasWorkspace.flushDrafts();},
  raw:async id=>configDraftStorage.getFresh('diy-nas-draft:'+JSON.stringify(['price-window-fixture:main','workspace-test','operator-test'])+':'+JSON.stringify(id)),
  version:id=>nasWorkspace.configurationVersion(id),seen:id=>nasWorkspace.serverVersion(id),queue:()=>nasWorkspace.queue().read(),
  indexVersion:id=>lazyWorkspace.index().summaries.find(row=>row.id===id)?.nasVersion,
  patch(id,fields){const c=state.configs.find(row=>row.id===id);Object.assign(c,fields);changed('隔离输入',[id]);},
  floor:async id=>(await (await import('/workbench/nas-detail-cache.js')).createNasDetailCache().currentDetailVersion(
   ['price-window-fixture','workspace-test','operator-test','intel'],id)).confirmed,
 };`}));
 await context.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),method=request.method();
  const path=url.pathname.replace('/api/native-nas',''),page=request.frame().page(),label=new URL(page.url()).searchParams.get('case');
  const ok=data=>route.fulfill({json:{ok:true,data}});
  const fault=(error,details,status=409)=>route.fulfill({status,json:{ok:false,error,details}});
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:actor[0],local_erp_sql:localErpSql}});
  if(!path.startsWith('/api/v1/'))return ok({});
  // 大部分用例沿用旧 NAS 的顶层能力；切店用例另提供店铺级权限。
  if(path==='/api/v1/me'&&(label==='S'||localErpSql)){
   const shops=['intel','jonsbo'];
   return route.fulfill({json:{ok:true,uid:actor[2],workspace_id:actor[1],
    shops:shops.map(shop_id=>({shop_id,role:localErpSql&&(viewer||shop_id==='jonsbo')?'viewer':'operations'})),
    shop_capabilities:Object.fromEntries(shops.map(shop=>[shop,{data_source:shop+'_live',configuration_writes:true,...(localErpSql?{workspace_writes:true}:{})}]))}});
  }
  if(path==='/api/v1/me')return route.fulfill({json:{ok:true,uid:actor[2],workspace_id:actor[1],
   data_source:'intel_live',configuration_writes:true,workspace_writes:true,shops:[{shop_id:'intel',role:'operations'}]}});
  if(url.searchParams.get('shop_id')==='jonsbo'){
   if(path.endsWith('/workspace-index'))return ok({revision:'1',summaries:[]});
   if(path.endsWith('/workspace-catalog'))return ok({sourceCatalog:[],costSource:[],shopSettings:{jonsbo:{coupon:0}}});
  }
  if(path.endsWith('/workspace-index'))return ok({revision:String(revision),summaries:[...docs.values()].map(row=>({...summaryOf(row.document),nasVersion:row.version}))});
  if(path.endsWith('/workspace-catalog'))return ok({sourceCatalog:[],costSource:localErpSql?[{goodsId:'1001',tax:0}]:[],shopSettings:{intel:{coupon:0}}});
  if(method==='POST'&&path.endsWith('/workspace/source-usage'))return ok([]);
  const id=path.match(/\/configurations\/([^/]+)$/)?.[1];
  if(id&&method==='GET'){
   const captured=docs.get(id);
   await beforeRead?.({label,id,captured});return ok(captured);
  }
  if(method==='GET'&&path.includes('/save-receipts/')){
   const op=path.split('/').at(-1);queries.push(op);
   return receipts.has(op)?ok(receipts.get(op)):fault('NOT_FOUND',null,404);
  }
  if(id&&method==='PUT'){
   const input=request.postDataJSON(),write={id,input};writes.push(write);await beforeWrite?.({label,id,input});
   const current_version=docs.get(id).version;
   if(input.expected_version!==current_version){write.status=409;return fault('VERSION_CONFLICT',{configuration_id:id,current_version});}
   if(rejectDependency){write.status=409;return fault('DEPENDENCY_CONFLICT',{field:rejectDependency,resource_id:'fixture-part'});}
   const receipt=applied(input,id);write.status=200;receipts.set(input.operation_id,receipt);
   if(loseReceipt){loseReceipt=false;return route.abort('failed');}
   return ok(receipt);
  }
  if(method==='POST'&&path.endsWith('/workspace/configurations')){
   const input=request.postDataJSON();writes.push({input,status:200});
   for(const row of input.changes)assert.equal(row.expected_version,docs.get(row.id).version);
   // 内层旧回执使用 id，顶层才带店铺和操作号。
   const changes=input.changes.map(row=>{const {configuration_id,version,archived}=applied({...row,operation_id:input.operation_id},row.id);return {id:configuration_id,version,archived};});
   return ok({changes,kind:'configurations',operation_id:input.operation_id,shop_id:'intel'});
  }
  if(method==='GET')return ok([]);
  throw Error('意外写入隔离 NAS：'+method+' '+path);
 });
 async function open(label,query){
  const page=await context.newPage();page.setDefaultTimeout(12000);
  page.on('pageerror',error=>errors.push(error.message));page.on('dialog',dialog=>dialog.accept());
  await page.exposeFunction('recordPriceUpdate',update=>events.push({label,update}));
  await page.addInitScript(()=>{window.workbenchPriceWindow={updated:update=>window.recordPriceUpdate(update)};});
  await page.goto(origin+'/workbench/price-version-fixture?workspace=nas&case='+label+(query??(label==='A'?'':'&window=price-profit')));
  await page.waitForFunction(()=>window.workbenchReady);
  if(query!==undefined)return page;
  if(label==='A')await page.evaluate(()=>priceProbe.open());
  await cell(page,'config-10').waitFor();return page;
 }
 try{
  await run({open,docs,writes,events,queries,advance,revoke:()=>{viewer=true;},
   holdRead:fn=>{beforeRead=fn;},holdWrite:fn=>{beforeWrite=fn;},dependency:field=>{rejectDependency=field;},dropReceipt:()=>{loseReceipt=true;}});
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
}

const cell=(page,id)=>page.locator(`[data-pp-cell="price"][data-row-id="${id}"]`);
const baseline=(page,id)=>page.evaluate(id=>priceProbe.version(id),id);
const raw=(page,id)=>page.evaluate(id=>priceProbe.raw(id),id);
const waitDrafts=(page,count)=>page.waitForFunction(count=>priceProbe.drafts().length===count,count);
const save=page=>page.locator('#pp-save').click();
async function edit(page,id,price){
 const input=cell(page,id);await input.fill(String(price));await input.press('Enter');
 await page.evaluate(()=>priceProbe.flush());
 assert.equal(JSON.parse(await raw(page,id))?.document.price,price);
}
const title=(page,name)=>page.locator('#dialog[open] #dialog-title').getByText(name,{exact:true}).waitFor();
const compare=(page,id)=>page.locator(`[data-nas-save-locate="${id}"][data-compare]`).click();
const blockedEdit='隔离查验暂不可用';
async function failPriceInput(page){
 await page.evaluate(message=>{window.failPriceEdit=async()=>{throw Error(message);};},blockedEdit);
 const input=cell(page,'config-0');
 await input.fill('2299');
 await input.press('Enter');
 await page.waitForFunction(message=>document.querySelector('#pp-status').textContent.includes(message),blockedEdit);
 assert.equal(await page.evaluate(()=>workbenchPriceProfitView.hasInput()),true);
 assert.equal(await raw(page,'config-0'),null);
 return input;
}
const recoverPriceEdit=page=>page.evaluate(()=>{delete window.failPriceEdit;});
async function checkCrossWindow(page,advance){
 const id='config-2',remote=advance(id,{price:3199});
 await page.evaluate(id=>workbenchReceivePriceUpdate({shop:'intel',kind:'configurations',shared:false,ids:[id]}),id);
 await page.waitForFunction(({id,version})=>priceProbe.indexVersion(id)===version,{id,version:remote.version});
}

try{
 // 使用同一身份的真实窗口和详情缓存，检查原账号模式的切店、撤权及旧链接恢复。
 await fixture(async({open,docs,writes,revoke})=>{
  const denied=async page=>{
   await page.evaluate(async()=>{document.querySelector('#price-profit-open').click();await workbenchPriceProfitView.show({resume:true});});
   assert.equal(await page.locator('.price-profit-active,#price-profit-page:not([hidden]),#pp-rows tr,.rail-nav-button[title="价格与利润"]').count(),0);
   assert.equal(new URL(page.url()).searchParams.has('show_price'),false);
  };
  const first=await open('P','&window=price-profit');
  await cell(first,'config-10').waitFor();
  await first.locator('#pp-shop').selectOption('jonsbo');
  await first.waitForURL(url=>url.searchParams.get('nas_shop')==='jonsbo');
  await first.waitForFunction(()=>window.workbenchReady);
  await denied(first);
  const current=await open('P','&show_price=1');
  await cell(current,'config-10').waitFor();
  assert.equal(new URL(current.url()).searchParams.has('show_price'),false);
  await current.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await cell(current,'config-10').waitFor();
  const cached=await open('P','&window=price-profit');
  await cell(cached,'config-10').waitFor();
  revoke();
  await current.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await current.locator('#price-profit-page').waitFor({state:'hidden'});
  await denied(current);
  await cached.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await cached.locator('#price-profit-open[hidden]').waitFor({state:'attached'});
  await denied(cached);
  await cached.evaluate(()=>workbenchPriceCloseCheck());
  // 即使浏览响应误带完整金额，也不能依据金额推断权限。
  for(const row of docs.values())row.document.actualParts=[{slot:'CPU',goodsId:'1001',qty:1,tax:0}];
  const restored=await open('P','&show_price=1');
  await denied(restored);
  await restored.locator('[data-product-toggle]').first().click();
  await restored.locator('.ov-config').first().waitFor();
  assert.equal(await restored.locator('.overview-tax-count,.overview-manual-tax').count(),0);
  assert.equal(writes.length,0);
  console.log('通过：运营恢复、独立窗切到浏览店、撤权、旧地址及库存返回均按当前权限展示，无写入');
 },{localErpSql:true});

 // 全部实际配件为零成本、单套改价、缺核算数据分别走不同的总表提示。
 await fixture(async({open,docs,advance,writes})=>{
  const part={slot:'CPU',name:'测试处理器',goodsId:'1001',qty:1,tax:0};
  const check=async text=>{
   const page=await open('P','');
   await page.locator('[data-product-toggle]').first().click();
   await page.waitForFunction(text=>document.querySelector('.overview-tax-count')?.textContent===text,text);
   await page.close();
  };
  await check('核算价资料不全，无法统计差异');
  for(const id of docs.keys())advance(id,{actualParts:[part]});
  await check('0 套配置核算价有差异');
  advance('config-0',{actualParts:[{...part,tax:8,taxOverride:{goodsId:'1001',base:0,value:8}}]});
  await check('1 套配置核算价有差异');
  advance('config-0',{actualParts:[{...part,tax:null}]});
  await check('核算价资料不全，无法统计差异');
  assert.equal(writes.length,0);
  console.log('通过：运营无核算数据、核算价为零、单套差异和部分缺价不会混淆');
 },{localErpSql:true});

 await fixture(async({open,docs,writes,events,holdRead})=>{
  const a=await open('A'),b=await open('B'),id='config-0';
  assert.equal(await baseline(b,id),'1');
  const began=Promise.withResolvers(),release=Promise.withResolvers();
  holdRead(async({label,id:readId,captured})=>{
   if(label==='B'&&readId===id&&captured.version==='1'){began.resolve();await release.promise;}
  });
  const input=cell(b,id);await input.fill('2299');await began.promise;await input.press('Enter');
  try{
   await a.evaluate(id=>priceProbe.patch(id,{name:'窗口 A 更新的配置名称',price:2199}),id);
   await save(a);await waitDrafts(a,0);
   assert.equal(await b.evaluate(id=>priceProbe.floor(id),id),'2');
   assert.equal(await input.inputValue(),'2299');
  }finally{release.resolve();}
  await waitDrafts(b,1);
  const draft=JSON.parse(await raw(b,id));
  assert.equal(draft.version,'2');assert.equal(draft.base.price,2199);assert.equal(draft.document.price,2299);
  assert.equal(draft.document.name,'窗口 A 更新的配置名称');
  await save(b);await waitDrafts(b,0);
  assert.deepEqual(writes.map(row=>[row.input.expected_version,row.status]),[['1',200],['2',200]]);
  assert.equal(docs.get(id).version,'3');
  assert.deepEqual(events[0].update.versions,[{configuration_id:id,version:'2'}]);
  await b.evaluate(update=>workbenchReceivePriceUpdate(update),events[0].update);
  assert.equal(await b.evaluate(id=>priceProbe.floor(id),id),'3');
  assert.equal(await b.evaluate(id=>priceProbe.seen(id),id),'3');
  console.log('通过：A 保存 v2，B 已输入且详情仍在飞行，消息延迟时重读 v2，保留价格并按 v2 提交');
 });

 await fixture(async({open,docs,writes,advance,holdWrite})=>{
  const b=await open('B'),id='config-0';
  await edit(b,id,2199);const original=await raw(b,id);
  advance(id,{price:2399,name:'另一客户端的 v2'});
  await save(b);await title(b,'保存配置结果');
  assert.match(await b.locator('#toast').innerText(),/原配置 0.*本机草稿已保留/);
  assert.equal(writes.length,0);assert.equal(await raw(b,id),original);
  await compare(b,id);await title(b,'处理配置冲突');
  const compareBody=b.locator('#dialog-body');
  for(const value of ['双方修改冲突','2099','2199','2399','另一客户端的 v2'])assert.match(await compareBody.innerText(),new RegExp(value));
  await b.locator('#nas-use-server').click();await waitDrafts(b,0);
  assert.equal(await baseline(b,id),'2');
  await edit(b,id,2499);const resumed=await raw(b,id);
  holdWrite(({id})=>advance(id,{price:2599,name:'第三次更新 v3'}));
  await save(b);await title(b,'保存配置结果');
  assert.deepEqual(writes.map(row=>[row.input.expected_version,row.status]),[['2',409]]);
  assert.equal(docs.get(id).document.price,2599);assert.equal(await raw(b,id),resumed);
  console.log('通过：真实同字段冲突保留原 v1 草稿，载入 v2 后遇到飞行中的 v3 写入仍返回 409');
 });

 await fixture(async({open,writes,events,advance})=>{
  const b=await open('B');
  const ids=Array.from({length:11},(_,i)=>'config-'+i);
  for(const [i,id] of ids.entries())await edit(b,id,3100+i);
  const serialized=()=>Promise.all(ids.map(id=>raw(b,id))),before=await serialized();
  advance(ids[4],{price:4104,name:'隔离 v2'});
  await save(b);await title(b,'保存配置结果');
  assert.match(await b.locator('#dialog-body').innerText(),/11 套草稿均已保留/);
  assert.match(await b.locator('[data-nas-save-locate="config-4"]').locator('..').innerText(),/原配置 4[\s\S]*config-4 · 草稿基线 v1 · 服务器 v2/);
  assert.equal(writes.length,0);assert.deepEqual(await serialized(),before);assert.equal(await b.evaluate(()=>priceProbe.queue()),null);
  await compare(b,ids[4]);await title(b,'处理配置冲突');
  await b.locator('#nas-back-save-results').click();await title(b,'保存配置结果');
  await compare(b,ids[4]);await title(b,'处理配置冲突');
  await b.locator('#nas-use-server').click();await waitDrafts(b,10);
  await edit(b,ids[4],4204);await save(b);await waitDrafts(b,0);
  assert.equal(writes.length,1);assert.equal(writes[0].input.changes.length,11);
  assert.equal(events.at(-1).update.versions.length,11);
  for(const id of ids)assert.equal(await b.evaluate(id=>priceProbe.floor(id),id),id===ids[4]?'3':'2');
  console.log('通过：11 套草稿中一套版本变更时零写入且草稿逐字保留，逐行进入比较，后续旧批量回执逐套持久化');
 });

 for(const field of ['costs','sources'])await fixture(async({open,writes,dependency})=>{
  const b=await open('B'),id='config-0';await edit(b,id,2199);
  const before=await raw(b,id);dependency(field);
  await save(b);await title(b,'保存配置结果');
  const body=await b.locator('#dialog-body').innerText();
  assert.match(body,field==='costs'?/配件成本已变化/:/配件来源资料已变化/);
  assert.doesNotMatch(body,/草稿基线|处理冲突/);assert.equal(await raw(b,id),before);
  assert.deepEqual(writes.map(row=>[row.input.expected_version,row.status]),[['1',409],['1',409],['1',409]]);
  console.log('通过：'+field+' 依赖冲突使用独立提示，未变更原配置版本或草稿');
 });

 await fixture(async({open,writes,queries,advance,dropReceipt})=>{
  const a=await open('A'),b=await open('B'),id='config-0';
  // 模拟提示存储不可写，保存结果仍来自 NAS 回执。B 没收到通知，在实际输入时查到 v2。
  await a.evaluate(()=>{
   const put=IDBObjectStore.prototype.put;
   IDBObjectStore.prototype.put=function(...args){if(this.name==='confirmed-versions'){this.transaction.abort();return;}return put.apply(this,args);};
  });
  await edit(a,id,2199);await save(a);await waitDrafts(a,0);
  assert.equal(writes[0].status,200);assert.equal(await b.evaluate(id=>priceProbe.floor(id),id),undefined);
  await edit(b,id,2299);assert.equal(JSON.parse(await raw(b,id)).version,'2');
  dropReceipt();await save(b);await title(b,'保存配置结果');
  const pending=JSON.parse(await raw(b,id));assert.equal(pending.pending.body.operation_id,writes[1].input.operation_id);
  advance(id,{price:2399});
  await b.evaluate(id=>workbenchReceivePriceUpdate({shop:'intel',kind:'configurations',shared:false,ids:[id]}),id);
  assert.deepEqual(JSON.parse(await raw(b,id)),pending);
  await b.locator('[data-nas-save-query="config-0"]').click();await waitDrafts(b,0);
  assert.equal(writes.length,2);assert.deepEqual(queries,[pending.pending.body.operation_id]);
  console.log('通过：版本提示落盘失败不改保存结果，旧消息兼容，未知结果只查原操作号');
 });

 for(const action of ['折叠链接','搜索过滤'])await fixture(async({open,writes,advance})=>{
  const page=await open('B'),id='config-1';
  await edit(page,id,2399);
  const original=await raw(page,id),input=await failPriceInput(page);
  await assert.rejects(page.evaluate(()=>workbenchPriceCloseCheck()),/未保存草稿/);
  if(action==='折叠链接')await page.locator('[data-pp-collapse]').click();
  else await page.locator('#pp-search').fill('没有匹配的合成关键字');
  await input.waitFor({state:'detached'});
  assert.equal(await raw(page,id),original);
  await recoverPriceEdit(page);
  await checkCrossWindow(page,advance);
  await save(page);await waitDrafts(page,0);
  await page.evaluate(()=>workbenchPriceCloseCheck());
  assert.deepEqual(writes.map(row=>[row.input.document.id,row.input.document.price]),[[id,2399]]);
  console.log('通过：'+action+'移除查验失败行后，原草稿保留，跨窗刷新落地，保存和关闭检查成功');
 });

 await fixture(async({open,writes,advance})=>{
  const page=await open('A'),id='config-1';
  await edit(page,id,2399);
  const original=await raw(page,id),input=await failPriceInput(page);
  await page.evaluate(()=>workbenchPriceProfitView.hide());
  await page.waitForFunction(()=>document.activeElement?.dataset.rowId==='config-0');
  assert.equal(await input.inputValue(),'2299');
  assert.equal(await raw(page,id),original);
  await recoverPriceEdit(page);
  await page.evaluate(()=>workbenchPriceProfitView.hide());
  await page.locator('#price-profit-page').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>workbenchPriceProfitView.hasInput()),false);
  assert.equal(JSON.parse(await raw(page,'config-0')).document.price,2299);
  await page.evaluate(()=>workbenchBeforeQuit());
  await checkCrossWindow(page,advance);
  await page.evaluate(()=>priceProbe.open());
  await save(page);await waitDrafts(page,0);
  assert.deepEqual(writes.map(row=>row.input.document.price).sort(),[2299,2399]);
  console.log('通过：内嵌返回失败时聚焦原格，恢复后成稿并关闭价格页，跨窗刷新与再次保存成功');
 });

 await fixture(async({open,writes})=>{
  const page=await open('B'),input=await failPriceInput(page);
  // 用非焦点元素触发保存，验证 flush 主动重试而非借助单元格失焦提交。
  await page.locator('#pp-search').focus();
  await assert.rejects(page.evaluate(()=>workbenchPriceProfitView.flush()),/隔离查验暂不可用/);
  await page.waitForFunction(()=>document.activeElement?.dataset.rowId==='config-0');
  assert.equal(await input.inputValue(),'2299');
  await page.locator('#pp-search').focus();
  await page.waitForFunction(()=>!document.querySelector('[data-pp-cell="price"][data-row-id="config-0"]').readOnly);
  await recoverPriceEdit(page);
  await save(page);
  await page.waitForFunction(()=>priceProbe.version('config-0')==='2');
  await waitDrafts(page,0);
  await page.evaluate(()=>workbenchPriceCloseCheck());
  assert.deepEqual(writes.map(row=>row.input.document.price),[2299]);
  console.log('通过：可见未核验输入重试失败时定位聚焦，恢复后由保存主动成稿和提交');
 });

 await fixture(async({open,writes})=>{
  const page=await open('B'),input=cell(page,'config-0');
  await page.evaluate(message=>{
   const gate=Promise.withResolvers();
   window.failPriceEdit=()=>gate.promise;
   window.rejectDetachedInput=()=>gate.reject(Error(message));
  },blockedEdit);
  await input.fill('2299');await input.press('Enter');
  await input.evaluate(el=>el.closest('tr').remove());
  await page.evaluate(()=>rejectDetachedInput());
  await page.evaluate(()=>workbenchPriceProfitView.flush());
  await page.evaluate(()=>workbenchPriceCloseCheck());
  assert.equal(writes.length,0);assert.equal(await raw(page,'config-0'),null);
  console.log('通过：行已脱离 DOM 后返回的在途查验失败没有重新留下保存或关闭拦截');
 });

 await fixture(async({open,writes})=>{
  const page=await open('S'),input=await failPriceInput(page);
  await page.locator('#pp-search').fill('没有匹配的合成关键字');
  await input.waitFor({state:'detached'});
  await page.evaluate(()=>workbenchPriceProfitView.clearCaches());
  await page.locator('#pp-shop').selectOption('jonsbo');
  await page.waitForURL(url=>url.searchParams.get('nas_shop')==='jonsbo');
  await page.waitForFunction(()=>window.workbenchReady&&document.querySelector('#pp-shop').value==='jonsbo');
  assert.equal(await page.evaluate(()=>workbenchPriceProfitView.hasInput()),false);
  assert.equal(writes.length,0);
  console.log('通过：清理缓存后独立价格窗可切换乔思伯，脱链输入未成为草稿或阻止切店');
 });
}finally{await browser.close();}
