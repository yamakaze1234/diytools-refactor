// 用隔离三店 HTTP 和真实 Edge IndexedDB 验证侧栏搜索、勾选与草稿回执。
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const [fixture,out]=process.argv.slice(2);
const base=process.env.REACT_TEST_URL??'http://127.0.0.1:5299';
if(!fixture||!out||new URL(base).hostname!=='127.0.0.1')throw Error('需要合成数据、回执目录和回环 Web 地址');
await mkdir(out,{recursive:true});
const api=await startSourceAcceptance({fixture,root:join(out,'uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
const client=createNasApiClient({nativeRequest:send,shopId:'intel'});client.bindIdentity(fixtureWorkspace,fixtureActor);
const endpoint='sidebar-goods-test',id='goods-exact',first='goods-first',other='goods-other',long='12345678901234567890';
let browser,legacy=true;
try{
 await api.db.exec(`INSERT INTO intel_live.products(shop_id,product_id) VALUES ('intel','goods-link'),('intel','collision-link');
  INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,fields,design) VALUES
  ('goods-first','intel','goods-link','非命中配置','','',130,'{"product":"实际测试链接","productCategory":"搜索测试"}','{}'),
  ('goods-exact','intel','goods-link','命中配置','','',131,'{"product":"实际测试链接","productCategory":"搜索测试"}','{}'),
  ('goods-other','intel','collision-link','碰撞配置','9000','800140602',132,'{"product":"网址碰撞","productUrl":"https://fixture.invalid/4060","productCategory":"其他分类"}','{}');
  INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,attrs) VALUES
  ('goods-first','display',1,'display1','CPU','00012','展示件',1,'{}'),
  ('goods-first','actual',1,'real1','CPU','140602','较长货号',1,'{}'),
  ('goods-exact','display',1,'display2','CPU','86888','不同展示件',1,'{}'),
  ('goods-exact','actual',1,'real2','CPU','4060','真实配件',1,'{}'),
  ('goods-exact','actual',2,'real3','内存','00012','前导零配件',1,'{}'),
  ('goods-exact','actual',3,'real4','硬盘','12345678901234567890','长配件',1,'{}');`);
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1700,height:1040},bypassCSP:true});
 page.setDefaultTimeout(15000);
 const reads=[],writes=[],errors=[],dialogs=[];
 page.on('pageerror',error=>errors.push(error.message));
 page.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.dismiss();});
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 const app=await readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 await page.route('**/*',route=>new URL(route.request().url()).origin===new URL(base).origin?route.fallback():route.abort());
 await page.route('**/workbench/goods-search?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/workbench/app.js',route=>route.fulfill({contentType:'text/javascript',body:app+`
  window.goodsTest={refresh:async()=>{await readNasIndex();renderList();},head:()=>lazyWorkspace.index(),details:()=>state.configs.map(row=>row.id),active:()=>active,
   editActual(id,goodsId){state.configs.find(row=>row.id===id).actualParts.find(part=>part.goodsId==='4060').goodsId=goodsId;changed('编辑实际配件货号',[id]);}};` }));
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:endpoint,deployment_id:fixtureDeployment}});
  if(path==='/erp-read')return route.fulfill({json:{ok:true,saved:false,settings:{path:''}}});
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  if(legacy&&path.endsWith('/workspace-index')&&url.searchParams.has('index_format'))
   return route.fulfill({status:400,json:{ok:false,error:'INVALID_REQUEST'}});
  const res=await send(path+url.search,{method:req.method(),headers:req.headers(),body:req.postData()??undefined}),body=await res.json();
  if(path.includes('/operations/configurations/')){
   if(req.method()==='GET')reads.push(path.split('/').at(-1));
   else writes.push({id:path.split('/').at(-1),status:res.status});
  }
  await route.fulfill({status:res.status,json:body});
 });
 const open=()=>page.waitForFunction(()=>window.workbenchReady);
 await page.goto(base+'/workbench/goods-search?workspace=nas');await open();
 const search=page.locator('#search'),list=page.locator('#config-list'),product=list.locator('[data-product-toggle="goods-link"]');
 const cards=async()=>list.locator('[data-list-product]').evaluateAll(rows=>rows.map(row=>row.dataset.listProduct));
 const config=key=>list.locator(`.config-item[data-id="${key}"]`);
 const marker=()=>list.locator('.actual-goods-match');
 const collapse=()=>product.getAttribute('aria-expanded');
 const revision=await page.evaluate(()=>goodsTest.head().revision);
 await search.fill('00012');assert.deepEqual(await cards(),[]);
 await search.fill('9000');assert.deepEqual(await cards(),['collision-link']);
 legacy=false;await page.evaluate(()=>goodsTest.refresh());
 assert.equal(await page.evaluate(()=>goodsTest.head().revision),revision);
 assert.deepEqual(await page.evaluate(key=>goodsTest.head().summaries.find(row=>row.id===key).actualGoodsIds,other),[]);
 await search.fill('');assert.equal(await collapse(),'false');
 await list.locator('[data-group-select="collision-link"]').check();
 await search.fill('4060');
 assert.deepEqual(await cards(),['goods-link']);
 assert.equal(await page.locator('#count').innerText(),'1 个 · 1 套');
 assert.match(await product.innerText(),/1\/2 套/);
 assert.equal(await marker().innerText(),'实际配件 #4060');
 assert.match(await page.locator('#selected-count').innerText(),/隐藏已选 1 套/);
 await list.locator('[data-group-select="goods-link"]').check();
 assert.ok(await config(id).locator('input').isChecked());
 assert.ok(await page.locator('#select-all').isChecked());
 await page.locator('.list-actions-menu summary').click();await page.locator('#delete-selected').click();
 assert.match(dialogs.at(-1),/将 1 套配置移入 NAS 回收站/);
 await page.locator('#select-all').uncheck();
 assert.match(await page.locator('#selected-count').innerText(),/批量已选 0 套.*隐藏已选 1 套/);
 assert.equal(reads.filter(key=>key===id).length,0);
 await product.click();await page.waitForFunction(key=>goodsTest.active()===key,id);
 await search.fill('140602');
 await product.click();await page.waitForFunction(key=>goodsTest.active()===key,first);
 await search.fill('4060');
 const arrow=product.locator('.link-arrow');
 await arrow.click();await page.waitForFunction(()=>document.querySelector('[data-product-toggle="goods-link"]')?.getAttribute('aria-expanded')==='false');
 await arrow.click();await page.waitForFunction(key=>goodsTest.active()===key,id);
 await search.fill('00012');assert.equal(await marker().innerText(),'实际配件 #00012');
 await search.fill(long);assert.equal(await marker().innerText(),'实际配件 #'+long);
 await search.fill('009985');
 assert.deepEqual(await cards(),[]);
 await page.evaluate(id=>goodsTest.editActual(id,'009985'),id);
 assert.equal(await marker().innerText(),'实际配件 #009985');
 await search.fill('');assert.equal(await collapse(),'false');
 assert.ok(await list.locator('[data-group-select="collision-link"]').isChecked());

 const saved=await client.detail(id),draftGoods='0099988';
 const seedDraft=async parts=>page.evaluate(async({endpoint,actor,workspace,saved,parts,id})=>{
  const key='diy-nas-draft:'+JSON.stringify([endpoint+':main',workspace,actor])+':'+JSON.stringify(id);
  const {createNasDraftStorage}=await import('/workbench/nas-draft-storage.js');
  await createNasDraftStorage().setNow(key,JSON.stringify({format:1,id,version:saved.version,dependencies:saved.dependencies,
   base:saved.document,document:{...saved.document,actualParts:parts},pending:null}));
 },{endpoint,actor:fixtureActor,workspace:fixtureWorkspace,saved,parts,id});
 await seedDraft([{...saved.document.actualParts[0],goodsId:draftGoods}]);
 await page.reload();await open();
 assert.ok(!(await page.evaluate(()=>goodsTest.details())).includes(id));
 await search.fill(draftGoods);assert.equal(await marker().innerText(),'实际配件 #'+draftGoods);
 await seedDraft([]);await page.reload();await open();
 assert.ok(!(await page.evaluate(()=>goodsTest.details())).includes(id));
 await search.fill('00012');assert.deepEqual(await cards(),[]);
 await page.locator('#save').click();
 await page.waitForFunction(key=>goodsTest.head().summaries.find(row=>row.id===key).actualGoodsIds.length===0,id);
 assert.equal(writes.at(-1)?.status,200);
 assert.ok(!(await page.evaluate(()=>goodsTest.details())).includes(id));
 assert.deepEqual((await client.detail(id)).document.actualParts,[]);
 await search.fill('00012');assert.deepEqual(await cards(),[]);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,loadedBeforeSave:false,clearedActualParts:true,hiddenChecksPreserved:true,writes}));
}finally{await browser?.close();await api.close();}
