/** 在隔离三店库中用真实菜单和指针拖拽切换链接，回读销售投影及工作区回执。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createLanSalesSnapshot} from '../../../services/nas-api/src/lan-sales-snapshot.mjs';

const [fixture,root]=process.argv.slice(2);
if(!fixture||!root)throw Error('需要合成三店 fixture 目录和隔离的上传目录');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5236';
const api=await startSourceAcceptance({fixture,root,authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const sales=createLanSalesSnapshot(api.databases,{refreshMs:0});
const product='browser-freeze-link',id='browser-freeze-c1',sku='886602';
async function publicRow(shop){
 const bundle=await sales.latest();
 return JSON.parse(bundle.data).configurations.find(row=>row.shop_id===shop&&row.configuration_id===id);
}
const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8'))
 .replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');
 document.body.classList.remove('login-required');
 </script>`);
let browser;
try{
 browser=await chromium.launch({channel:'msedge',headless:true});
 for(const shop of ['intel','gigabyte','jonsbo']){
  const schema=shop+'_live';
  await api.db.query('INSERT INTO '+schema+'.products(shop_id,product_id) VALUES($1,$2)',[shop,product]);
  await api.db.query('INSERT INTO '+schema+'.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design) '+
   'VALUES($1,$2,$3,$4,$5,$6,-5,123400,$7,$8)',[id,shop,product,'配置1',sku,'886601',JSON.stringify({product:'浏览器验收链接',version:'基础款',shortName:'浏览器价验收'}),'{}']);
  const client=createNasApiClient({shopId:shop,nativeRequest:(path,opts)=>fetch(api.url+path,{...opts,headers:{...opts.headers,'x-workbench-deployment':fixtureDeployment}})});
  const page=await browser.newPage({viewport:{width:1600,height:1000},bypassCSP:true});
  const calls=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(12000);
  try{
   await page.route('**/workbench/freeze-fixture?*',r=>r.fulfill({contentType:'text/html',body:html}));
   await page.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
    if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'freeze-fixture',deployment_id:fixtureDeployment}});
    if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
    const reply=await fetch(api.url+path+url.search,{method:req.method(),headers:{'x-workbench-deployment':fixtureDeployment,...(req.postData()?{'content-type':'application/json'}:{})},body:req.postData()??undefined});
    const result=await reply.text();
    if(path.endsWith('/link-zone'))calls.push({body:req.postDataJSON(),status:reply.status,result:JSON.parse(result)});
    await route.fulfill({status:reply.status,contentType:'application/json',body:result});
   });
   const url=base+'/workbench/freeze-fixture?workspace=nas&nas_shop='+shop+(shop==='gigabyte'?'&mode=web-lite':'');
   const ready=async()=>{await page.waitForFunction(()=>window.workbenchReady===true);};
   await page.goto(url);await ready();
   const menu=page.locator('[data-link-menu="'+product+'"]');
   const clickMenu=async()=>{await menu.click();await page.locator('[data-draft-link]').click();};
   const before=await publicRow(shop);
   assert.equal(before.arrival_price_cents,123400);
   const capture=async(action,status=200)=>{
    const received=page.waitForResponse(r=>r.url().includes('/workspace/link-zone?'));
    await action();await received;
    assert.equal(calls.at(-1)?.status,status,JSON.stringify(calls.at(-1)));
    await page.waitForFunction(()=>!document.querySelector('.workspace')?.inert);
   };
   await capture(clickMenu);
   assert.equal(calls[0].body.action,'freeze');assert.deepEqual(await publicRow(shop),before);
   const detail=await client.detail(id);
   assert.equal(detail.document.productDraft,true);
   const draftHeading=page.locator('[data-zone-toggle="draft"]');
   if(await draftHeading.getAttribute('aria-expanded')==='false')await draftHeading.locator('.zone-arrow').click();
   const toggle=page.locator('[data-product-toggle="'+product+'"]');
   if(await toggle.getAttribute('aria-expanded')==='false')await toggle.locator('.link-arrow').click();
   await page.locator('.config-item[data-id="'+id+'"]').click();
   const price=page.locator('[data-continuous-config="'+id+'"] .ov-price-box input:visible').first();
   await price.fill('2345');await price.press('Tab');
   await clickMenu();
   await page.getByText(/存在未保存的本地草稿/).first().waitFor();
   assert.equal(calls.length,1);
   const saved=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().includes('/configurations/'+id));
   await page.locator('#save').click();
   assert.equal((await saved).status(),200);
   await page.waitForFunction(()=>!document.querySelector('.workspace')?.inert);
   assert.equal((await client.detail(id)).document.price,2345);
   assert.deepEqual(await publicRow(shop),before);
   // 组长查看之后出现新来源，移回被明确拒绝；刷新后可直接复核，无需手动清理原队列。
   await api.db.query('INSERT INTO '+schema+'.sources(source_id,owner_shop,shared,goodsid,name,attrs) VALUES($1,$2,false,$3,$4,$5)',
    ['freeze-review-change',shop,'887701','复核后新增的隔离来源','{}']);
   await capture(clickMenu,409);
   assert.equal(calls.at(-1).result.error,'DEPENDENCY_CONFLICT');assert.deepEqual(await publicRow(shop),before);
   // 重载模拟组长打开已保存的草稿；从草稿区真实拖到链接区标题之后。
   await page.reload();await ready();
   const draftZone=page.locator('[data-zone-toggle="draft"]');
   if(await draftZone.getAttribute('aria-expanded')==='false')await draftZone.locator('.zone-arrow').click();
   const handle=page.locator('[data-list-product="'+product+'"] .link-card-text'),zone=page.locator('[data-zone-toggle="links"]');
   await handle.scrollIntoViewIfNeeded();await zone.scrollIntoViewIfNeeded();
   const from=await handle.boundingBox(),to=await zone.boundingBox();
   await capture(async()=>{
    const x=from.x+from.width/2;
    await page.mouse.move(x,from.y+from.height/2);await page.mouse.down();
    await page.mouse.move(x,to.y+to.height+4,{steps:12});await page.mouse.up();
   });
   assert.equal(calls.at(-1).body.action,'thaw');assert.equal((await publicRow(shop)).arrival_price_cents,234500);
   assert.deepEqual(calls.filter(row=>row.status===200).map(row=>Object.keys(row.body.members[0]).filter(k=>!['id','expected_version','workspaceOrder'].includes(k))),[[],[]]);
   // 整链下架和 Ctrl+Z 仍用现有菜单，恢复的配置进入草稿区。
   await capture(async()=>{
    await menu.click();page.once('dialog',dialog=>dialog.accept());
    await page.locator('[data-delete-link]').click();
   });
   assert.equal(calls.at(-1).body.action,'delete');assert.equal(await publicRow(shop),undefined);
   await page.waitForFunction(()=>!document.querySelector('#undo')?.disabled,null,{timeout:5000}).catch(async error=>{
    throw Error('整链删除后撤销按钮不可用：'+await page.locator('#toast').textContent()+'；'+errors.join()+'；'+error.message);
   });
   const restored=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/workspace/configurations?'));
   await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('Control+z');
   const reply=await restored.catch(async error=>{throw Error('整链撤销未发出：'+await page.locator('#toast').textContent()+'；'+errors.join()+'；'+error.message);});
   assert.equal(reply.status(),200);
   await page.waitForFunction(()=>!document.querySelector('.workspace')?.inert);
   assert.equal((await client.detail(id)).document.productDraft,true);
   assert.equal(await publicRow(shop),undefined);
   assert.deepEqual(errors,[]);
   console.log(shop+' 菜单冻结，草稿改价 1234 → 2345，指针拖拽移回、整链删除及撤销恢复到草稿均通过');
  }finally{await page.close();}
 }
}finally{await browser?.close();await api.close();}
