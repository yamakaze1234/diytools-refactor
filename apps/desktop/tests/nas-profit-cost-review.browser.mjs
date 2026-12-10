// 用真实调价弹窗和隔离 NAS 验证成本版本更新、金额变化及提交竞争。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const [fixture,uploads]=process.argv.slice(2);
if(!fixture||!uploads)throw Error('需要合成三店 fixture 目录和隔离上传目录');
const api=await startSourceAcceptance({fixture,root:uploads,authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const product='profit-cost-link',id=i=>'profit-cost-config-'+i;
const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
const client=createNasApiClient({nativeRequest:send,shopId:'intel'});client.bindIdentity(fixtureWorkspace,fixtureActor);
const updateCost=async(amount=0)=>api.db.query(`UPDATE intel_live.costs SET version=version+1, tax=tax+$1,
 attrs=attrs||'{"nasTaxOverride":true}' WHERE goodsid='100001'`,[amount]);
let browser,server;
try{
 await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[product]);
 await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
  SELECT 'profit-cost-config-'||i,'intel',$1,'配置'||i,(20261000+i)::text,'100020003000400',200+i,280000,
  '{"product":"利润定价测试链接","installment":0,"overviewFeeRate":0}','{}' FROM generate_series(1,20) i`,[product]);
 await api.db.exec(`INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
  SELECT 'profit-cost-config-'||i,kind,position,line_id,slot,goodsid,name,qty,source_id,attrs||'{"tax":13,"erp":12}'
  FROM intel_live.parts CROSS JOIN generate_series(1,20) i CROSS JOIN (VALUES ('display'),('actual')) AS kinds(kind)
  WHERE configuration_id='fixture-overlap' AND part_kind='display';`);
 await updateCost();
 server=await createServer({root:fileURLToPath(new URL('../',import.meta.url)),server:{host:'127.0.0.1',port:0}});
 await server.listen();
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1700,height:1040},bypassCSP:true});
 page.setDefaultTimeout(12000);
 const writes=[],errors=[];let race=false,singleWrites=0;
 page.on('pageerror',error=>errors.push(error.message));
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 await page.route('**/workbench/profit-cost-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'profit-cost-isolated',deployment_id:fixtureDeployment}});
  if(path==='/erp-read')return route.fulfill({json:{ok:true,saved:false,settings:{path:''}}});
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  if(request.method()==='PUT'&&path.endsWith('/configurations/'+id(1)))singleWrites++;
  const writesConfig=request.method()==='POST'&&path.endsWith('/workspace/configurations');
  if(writesConfig&&race){race=false;await updateCost(7);}
  const response=await send(path+url.search,{method:request.method(),headers:request.headers(),body:request.postData()??undefined});
  const body=await response.text();
  if(writesConfig)writes.push({status:response.status,request:request.postDataJSON(),response:JSON.parse(body)});
  await route.fulfill({status:response.status,contentType:'application/json',body});
 });
 await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/workbench/profit-cost-fixture?workspace=nas`);
 await page.waitForFunction(()=>window.workbenchReady,null,{timeout:25000}).catch(async error=>{
  throw Error('隔离工作台启动失败：'+await page.locator('#editor').textContent()+' '+errors.join('\n'),{cause:error});
 });
 async function selectProduct(){
  const link=page.locator(`[data-product-toggle="${product}"]`);
  if(await link.getAttribute('aria-expanded')==='false')await link.locator('.link-arrow').click();
  await page.locator(`.config-item[data-id="${id(1)}"]`).click();
 }
 await selectProduct();
 const menu=page.locator('.link-batch-menu'),dialog=page.locator('#dialog[open]'),submit=dialog.locator('#bpp-apply');
 const target=dialog.locator('#bpp-target'),price=dialog.locator('#bpp-rows tr').first().locator('td').nth(3);
 const readPrice=async()=>Number((await price.innerText()).replaceAll(',',''));
 async function openPrice(value){
  if(!await menu.evaluate(node=>node.open))await menu.locator('summary').click();
  await menu.locator('#batch-profit-price').click();await target.fill(String(value));
  await page.waitForFunction(()=>document.querySelectorAll('#bpp-rows tr').length===20&&!document.querySelector('#bpp-apply').disabled);
 }
 const succeeded=()=>dialog.waitFor({state:'hidden'}).catch(async()=>{
  throw Error('调价未确认：'+JSON.stringify(writes.map(row=>[row.status,row.response.error,row.response.details]))+' '+await page.locator('#toast').textContent());
 });
 const review=()=>page.getByText(/已按最新成本重新预览/).first().waitFor();

 await openPrice(0);const initial=await readPrice();
 await updateCost();await submit.click();await succeeded();
 assert.deepEqual(writes.map(row=>row.status),[200]);
 assert.equal(writes[0].request.changes.length,20);
 assert.equal((await client.detail(id(1))).document.price,initial);

 await openPrice(100);const old=await readPrice();
 await updateCost(23);await submit.click();await review();
 assert.equal(await target.inputValue(),'100');assert.equal(await readPrice(),old+23);assert.equal(writes.length,1);
 race=true;await submit.click();
 await page.waitForFunction(expected=>Number(document.querySelector('#bpp-rows tr td:nth-child(4) strong')?.textContent.replaceAll(',',''))===expected,old+30);
 assert.deepEqual(writes.map(row=>row.status),[200,409]);
 assert.equal(writes[1].response.error,'DEPENDENCY_CONFLICT');
 assert.equal((await client.detail(id(1))).document.price,initial);
 await submit.click();await succeeded();
 assert.deepEqual(writes.map(row=>row.status),[200,409,200]);
 assert.notEqual(writes[1].request.operation_id,writes[2].request.operation_id);
 const confirmed=await Promise.all(Array.from({length:20},(_,i)=>client.detail(id(i+1))));
 assert.ok(confirmed.every(row=>row.document.price===old+30));

 // 首批已明确拒绝，结束计划的 IndexedDB 事务失败时仍可核对原操作号。
 await openPrice(150);
 await page.evaluate(()=>{
  const remove=IDBObjectStore.prototype.delete;
  IDBObjectStore.prototype.delete=function(...args){
   if(this.name!=='plans')return remove.apply(this,args);
   IDBObjectStore.prototype.delete=remove;
   this.transaction.abort();
   throw new DOMException('模拟结束计划落盘失败','AbortError');
  };
 });
 race=true;await submit.click();
 await page.waitForFunction(()=>{
  const text=document.querySelector('#toast')?.textContent??'';
  return /配件成本已变化.*没有配置保存成功.*0 \/ 20.*核对原回执并结束原计划/.test(text);
 });
 const rejected=writes.at(-1);
 assert.equal(rejected.status,409);
 assert.equal(rejected.response.details.field,'costs');
 assert.equal(rejected.request.changes.length,20);
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 await page.locator('#nas-workspace-plan').click();
 const plan=await page.evaluate(async()=>{
  const {nasPlanStorage}=await import('/workbench/nas-operation-plan.js');
  return nasPlanStorage().get(JSON.stringify(['profit-cost-isolated:main','workbench-main','fixture_existing01']));
 });
 assert.equal(plan.batches[0].body.operation_id,rejected.request.operation_id);
 const panelText=await dialog.innerText();
 assert.match(panelText,/0 \/ 20/);
 assert.match(panelText,/配件成本已变化.*没有配置保存成功/);
 assert.doesNotMatch(panelText,/已确认批次已保存|草稿已保留/);
 assert.ok((await Promise.all(confirmed.map(row=>client.detail(row.document.id))))
  .every((row,i)=>row.version===confirmed[i].version&&row.document.price===confirmed[i].document.price));
 await dialog.locator('#nas-plan-clear').click();await succeeded();
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);await selectProduct();

 // 先应用到草稿，再更新成本并重开工作台，旧预览价格仍须复核。
 await openPrice(200);await dialog.locator('#bpp-hold-sales').uncheck();await submit.click();await succeeded();
 await page.waitForFunction(()=>!window.workbenchHasPendingChanges());
 await updateCost(9);
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);
 await page.locator('#save').click();
 await page.getByText(/配件成本已更新。.*本机草稿已保留。请按原目标利润重新预览/).first().waitFor();
 assert.equal(writes.length,4);
 assert.equal((await client.detail(id(1))).document.price,old+30);
 await selectProduct();await openPrice(200);const updated=await readPrice();
 await dialog.locator('#bpp-hold-sales').uncheck();await submit.click();await succeeded();
 await page.locator('#save').click();
 await page.waitForFunction(()=>document.querySelector('#save')?.disabled&&document.querySelector('#save-status')?.textContent==='已载入服务端配置');
 assert.equal(writes.at(-1).status,200);
 assert.equal(writes.at(-1).request.changes.length,20);
 assert.equal((await client.detail(id(1))).document.price,updated);

 // 单套草稿走独立保存请求，也必须先确认成本，而不能让被复用的草稿绕过核对。
 await page.locator(`.config-item[data-id="${id(1)}"] input[type=checkbox]`).check();
 await openPrice(300);await dialog.locator('input[name="bpp-scope"][value="selected"]').check();
 await dialog.locator('#bpp-hold-sales').uncheck();await submit.click();await succeeded();
 await updateCost(3);await page.locator('#save').click();
 await page.getByText(/配件成本已更新。.*本机草稿已保留。请按原目标利润重新预览/).first().waitFor();
 assert.equal(singleWrites,0);
 assert.equal((await client.detail(id(1))).document.price,updated);
 assert.deepEqual(errors,[]);
 console.log('20 套利润定价、零确认成本冲突与原计划、并发成本复核、重开后批量及单套草稿共 5 项通过。');
}finally{await browser?.close();await server?.close();await api.close();}
