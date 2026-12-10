// 用合成三店库验证 20 套 SKU 通过真实弹窗保存，以及成本与配置分别并发修改的行为。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const [fixture,uploads]=process.argv.slice(2);
if(!fixture||!uploads)throw Error('需要合成三店 fixture 目录和隔离的上传目录');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5267';
const api=await startSourceAcceptance({fixture,root:uploads,authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const product='platform-ids-test',id=i=>'platform-id-'+i,spu='1000000000000000001',updatedSpu='1000000000000000002';
const sku=i=>'20000000000000000'+String(i).padStart(2,'0');
const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
const client=createNasApiClient({nativeRequest:send,shopId:'intel'});client.bindIdentity(fixtureWorkspace,fixtureActor);
const costUpdate=()=>api.db.exec("UPDATE intel_live.costs SET version=version+1,erp=erp+1 WHERE goodsid='100001'");
const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
let browser;
try{
 await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[product]);
 await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
  SELECT 'platform-id-'||i,'intel',$1,'配置'||i,'',$2,100+i,280000,'{"product":"平台 ID 测试链接"}','{}' FROM generate_series(1,20) i`,[product,spu]);
 await api.db.query(`INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
  SELECT 'platform-id-'||i,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs FROM intel_live.parts CROSS JOIN generate_series(1,20) i
  WHERE configuration_id='fixture-overlap'`);
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1700,height:1040},bypassCSP:true});
 page.setDefaultTimeout(15000);
 const writes=[],errors=[];let bumpAtWrite=false;
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/workbench/platform-ids-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'platform-ids-isolated',deployment_id:fixtureDeployment}});
  if(path==='/erp-read')return route.fulfill({json:{ok:true,saved:false,settings:{path:''}}});
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  const write=request.method()==='POST'&&path.endsWith('/workspace/configurations');
  if(write&&bumpAtWrite){bumpAtWrite=false;await costUpdate();}
  const response=await send(path+url.search,{method:request.method(),headers:request.headers(),body:request.postData()??undefined});
  const body=await response.text();
  if(write)writes.push({status:response.status,request:request.postDataJSON(),response:JSON.parse(body)});
  await route.fulfill({status:response.status,contentType:'application/json',body});
 });
 await page.goto(base+'/workbench/platform-ids-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady);
 const link=page.locator(`[data-product-toggle="${product}"]`);
 if(await link.getAttribute('aria-expanded')==='false')await link.locator('.link-arrow').click();
 const item=i=>page.locator(`.config-item[data-id="${id(i)}"]`);
 await item(1).click();
 for(let i=1;i<=20;i++)await item(i).locator('input[type=checkbox]').check();
 const menu=page.locator('.link-batch-menu');
 async function openIds(){
  if(!await menu.evaluate(node=>node.open))await menu.locator('summary').click();
  await menu.locator('#ids').click();
  await page.locator('#dialog[open] #ids-apply').waitFor();
 }
 const input=page.locator('#ids-values'),submit=page.locator('#ids-apply');
 const lines=Array.from({length:20},(_,i)=>sku(i+1)).join('\n');
 const original=await client.detail(id(1)),before=original.document;
 // 模拟升级前留下的已拒绝批次。重填后应能直接提交，无需先到批量操作面板清理。
 await page.evaluate(async ([actor,workspace,change])=>{
  const {buildNasOperationPlan,nasPlanStorage}=await import('/workbench/nas-operation-plan.js');
  const plan=buildNasOperationPlan('configurations',[change],{title:'批量修改平台 ID'});
  Object.assign(plan.batches[0],{status:'rejected',error:{code:'DEPENDENCY_CONFLICT'}});
  await nasPlanStorage().put(JSON.stringify(['platform-ids-isolated:main',workspace,actor]),plan);
 },[fixtureActor,fixtureWorkspace,{id:id(1),action:'replace',expected_version:original.version,
  document:{...before,skuId:sku(1)},dependencies:original.dependencies}]);
 await openIds();await page.locator('#ids-spu').fill(updatedSpu);await input.fill(lines);
 // 窗口打开后成本和配件来源先更新一次，首次提交发到服务端前成本再更新一次。
 await costUpdate();
 await api.db.exec("UPDATE intel_live.sources SET version=version+1 WHERE source_id='fixture-local'");
 bumpAtWrite=true;
 await submit.click();
 await page.locator('#dialog[open]').waitFor({state:'hidden'}).catch(async error=>{
  throw Error(`批量保存未确认：${await page.locator('#toast').textContent()}；${writes.map(row=>row.status)}；${error.message}`);
 });
 assert.deepEqual(writes.map(row=>row.status),[409,200]);
 assert.equal(writes[0].response.error,'DEPENDENCY_CONFLICT');
 assert.equal(writes[0].response.details.field,'costs');
 assert.notEqual(writes[0].request.operation_id,writes[1].request.operation_id);
 assert.equal(writes[0].request.changes[0].dependencies.sources['fixture-local'],writes[1].request.changes[0].dependencies.sources['fixture-local']);
 assert.notEqual(writes[0].request.changes[0].dependencies.costs['100001'],writes[1].request.changes[0].dependencies.costs['100001']);
 const loaded=await Promise.all(Array.from({length:20},(_,i)=>client.detail(id(i+1))));
 assert.deepEqual(loaded.map(row=>row.document.skuId),lines.split('\n'));
 assert.ok(loaded.every(row=>row.document.spu===updatedSpu));
 assert.deepEqual(loaded[0].document,{...before,spu:updatedSpu,skuId:sku(1)});
 await openIds();await input.fill(lines.replace(sku(1),sku(21)));
 await api.db.query("UPDATE intel_live.configurations SET name='另一窗口已修改',version=version+1 WHERE configuration_id=$1",[id(1)]);
 await submit.click();
 await page.getByText('配置已被修改。请刷新工作台，核对配置顺序和平台 ID 后再提交。',{exact:true}).waitFor();
 assert.equal(writes.length,2);
 assert.equal(await input.inputValue(),lines.replace(sku(1),sku(21)));
 assert.equal((await client.detail(id(1))).document.skuId,sku(1));
 // 重新载入接受前一次配置修改，再确认同样的成本更新不阻断整链分类修改。
 await page.reload();await page.waitForFunction(()=>window.workbenchReady);
 await page.locator(`[data-link-menu="${product}"]`).click();
 await page.locator('[data-edit-category]').click();
 await page.locator('#quick-category-name').fill('隔离验收分类');
 await costUpdate();
 await page.locator('#quick-category-save').click();
 await page.locator('#dialog[open]').waitFor({state:'hidden'});
 assert.deepEqual(writes.map(row=>row.status),[409,200,200]);
 assert.equal(writes[2].request.group.configuration_ids.length,20);
 const classified=await client.detail(id(1));
 assert.equal(classified.document.productCategory,'隔离验收分类');
 assert.equal(classified.document.name,'另一窗口已修改');
 assert.equal(classified.document.skuId,sku(1));
 assert.deepEqual(errors,[]);
 console.log('真实 NAS 弹窗：20 套 SKU 回读通过；成本并发后使用新提交编号成功；配置并发时保留输入；同样的成本变化不阻断整链分类修改。');
}finally{await browser?.close();await api.close();}
