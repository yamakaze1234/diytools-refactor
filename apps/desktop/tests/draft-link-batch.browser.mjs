// 只接入合成三店 NAS，断言同名空 SPU 的正式配置不被草稿操作改写。
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';

const fixture=process.argv[2];
if(!fixture)throw Error('请指定合成 fixture 目录');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5199';
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
const api=await startSourceAcceptance({fixture,root:join(fixture,'draft-link-browser-uploads'),
 authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
let browser;
try{
 const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
 const client=createNasApiClient({nativeRequest:send,shopId:'intel'});
 client.bindIdentity(fixtureWorkspace,fixtureActor);

 const ids=['draft-a','draft-b','draft-c','live'];
 for(const [i,goodsId] of ['991100','991101'].entries()){
  const row=await client.saveCatalog('shared-sources',goodsId,'create',{operation_id:randomUUID(),
   document:{id:goodsId,name:'验收处理器'+i,erpAdoption:{name:'验收处理器'+i,erp:100,stockAvailable:5,sku:'TEST'}}});
  if(i)continue;
  await api.db.exec("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel','draft'),('intel','live')");
  for(const [n,id] of ids.entries()){
   await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
    VALUES($1,'intel',$2,$3,'','',$4,319900,$5,'{}')`,[id,n===3?'live':'draft','配置'+(n%3+1),100+n,{product:'同名空号',productDraft:n!==3}]);
   for(const [kind,qty] of [['display',1],['actual',2]])
    await api.db.query(`INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
     VALUES($1,$2,1,'test-cpu','CPU',$3,$4,$5,$6,'{}')`,[id,kind,goodsId,'验收处理器0',qty,row.document.sourceId]);
  }
 }
 const writes=[];
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1800,height:1050},bypassCSP:true});
 page.setDefaultTimeout(8000);
 const errors=[];
 page.on('pageerror',error=>errors.push(error.stack));
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8'))
  .replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
   import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
   window.__vite_plugin_react_preamble_installed__=true;
   const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
   window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');
   document.body.classList.remove('login-required');
  </script>`);
 await page.route('**/workbench/draft-link-nas-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/catalog.json',route=>route.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'isolated-draft-link',deployment_id:fixtureDeployment}});

  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  if(req.method()!=='GET'&&!path.endsWith('/workspace/source-usage'))writes.push(path);
  const response=await send(path+url.search,{method:req.method(),headers:req.headers(),body:req.postData()??undefined});
  await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});
 });
 page.on('dialog',dialog=>void dialog.accept());
 await page.goto(base+'/workbench/draft-link-nas-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady===true,undefined,{timeout:10000});

 const l=s=>page.locator(s),close=async()=>{await l('#dialog').press('Escape');await l('#dialog').waitFor({state:'hidden'});};
 const check=async(id,flag)=>l('.config-item[data-id="'+id+'"] input[type=checkbox]').setChecked(flag);
 const open=async action=>{if(!await l(action).isVisible())await l('.link-batch-menu summary').click();await l(action).click();};
 const read=async()=>Promise.all(ids.map(async id=>(await client.detail(id)).document));
 const before=await read();
 for(const id of ['live','draft'])await l('[data-product-toggle="'+id+'"] .link-arrow').click();
 await l('.config-item[data-id="draft-a"]').click();
 await check('live',true);await check('draft-a',true);
 await open('#link-parts');
 assert.equal(await l('#link-part-save').count(),0);
 assert.match(await l('#link-part-scope-summary').innerText(),/草稿区.*3 套/);
 await l('#link-part-scope').selectOption('selected');
 await l('#link-part-preview').click();
 assert.match(await l('#link-part-scope-summary').innerText(),/混选/);
 assert.ok(await l('#link-part-apply').isDisabled());
 await close();
 assert.deepEqual(writes,[]);assert.deepEqual(await read(),before);
 console.log('混选无写入');
 await check('live',false);await check('draft-c',true);
 await open('#link-parts');
 await l('#link-part-scope').selectOption('selected');
 await l('#link-part-query').fill('991100');
 await l('#link-part-match').selectOption('id:991100');
 await l('#link-part-new-query').fill('991101');
 await l('#link-part-new [data-product-id]').click();
 await l('#link-part-preview').click();
 assert.match(await l('#link-part-status').innerText(),/将修改 2 套/);
 await l('#link-part-apply').click();
 await l('#link-part-export-panel').waitFor();
 const download=page.waitForEvent('download');
 await l('#link-part-export').click();
 assert.ok((await readFile(await (await download).path())).length>1000);
 await close();
 assert.deepEqual(writes,[]);
 const saved=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().includes('/configurations/draft-c'));
 await l('#save').click();
 assert.equal((await saved).status(),200);
 await page.waitForFunction(()=>!document.querySelector('.workspace').inert);

 const after=await read();
 for(const i of [0,2]){
  assert.equal(after[i].parts[0].goodsId,'991101');assert.equal(after[i].actualParts[0].goodsId,'991101');
  assert.equal(after[i].parts[0].qty,1);assert.equal(after[i].actualParts[0].qty,2);
  assert.equal(after[i].productDraft,true);
 }
 for(const i of [1,3])assert.deepEqual(after[i],before[i]);
 assert.deepEqual(errors,[]);
 console.log('草稿勾二换件、导图、手动保存通过');
 // 用只在草稿出现的 991101 验证全选下载，而非仅核对界面数字。
 await page.getByRole('button',{name:'库存',exact:true}).click();
 await l('#rail-tool-panel').getByRole('button',{name:'导出库存监控清单',exact:true}).click();
 await l('#inventory-search').fill('同名空号');
 assert.equal(await l('[data-inventory-link]').count(),1);
 await l('#inventory-search').fill('');await l('#inventory-all').check();
 const csv=page.waitForEvent('download');await l('#inventory-download').click();
 const content=await readFile(await (await csv).path(),'utf8');
 assert.match(content,/991100/);assert.doesNotMatch(content,/991101/);
 console.log(await l('#inventory-summary').innerText());
 await close();
 await l('#product-stock-check').click();
 await l('#stock-results .stock-no-results').waitFor();
 assert.match(await l('#stock-results').innerText(),/已跳过商品草稿.*没有可检查/);
 assert.doesNotMatch(await l('#stock-message').innerText(),/检查完成/);
 console.log(await l('#stock-message').innerText());
 await l('#stock-back').click();
 // 关闭后回读，整链先统一换回原配件；随后按勾选改加购、按整链改展示名称。
 const mark=writes.length;
 await open('#link-parts');
 await l('#link-part-query').fill('991101');
 await l('#link-part-match').selectOption('id:991101');
 await l('#link-part-new-query').fill('991100');
 await l('#link-part-new [data-product-id]').click();
 await l('#link-part-preview').click();await l('#link-part-apply').click();
 await l('#link-part-export-panel').waitFor();await close();
 for(const [action,value] of [['#link-upgrades','自定义加购'],['#link-display-names','草稿处理器']]){
  await open(action);
  assert.equal(await l('#upgrade-batch-save').count(),0);
  if(action==='#link-upgrades')await l('#upgrade-batch-scope').selectOption('selected');
  await l('#upgrade-batch-query').fill('991100');
  console.log(await l('#upgrade-scope-summary').innerText(),await l('#upgrade-batch-candidates').innerText());
  await l('[data-upgrade-part]').check();
  await l('#upgrade-batch-text').fill(value);
  await l('#upgrade-batch-preview').click();
  await page.waitForFunction(()=>!document.querySelector('#upgrade-batch-preview').disabled);
  console.log(await l('#upgrade-batch-status').innerText());
  await l('#upgrade-batch-apply').click();
  await l('#upgrade-batch-undo').waitFor();
  await close();
 }
 assert.equal(writes.length,mark);
 const last=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().includes('/configurations/draft-c'));
 await l('#save').click();assert.equal((await last).status(),200);
 await page.waitForFunction(()=>!document.querySelector('.workspace').inert);
 const final=await read();
 for(const i of [0,1,2]){
  assert.equal(final[i].parts[0].goodsId,'991100');assert.equal(final[i].actualParts[0].goodsId,'991100');
  assert.equal(final[i].parts[0].displayName,'草稿处理器');
  assert.equal(final[i].parts[0].upgrade||'',i===1?'':'自定义加购');
  assert.equal(final[i].actualParts[0].qty,2);
 }
 assert.deepEqual(final[3],before[3]);
 // 全店仅返回正式配置，同名正式链接仍可从本链入口直接保存。
 await page.getByRole('button',{name:'维护',exact:true}).click();
 await l('#rail-tool-panel').getByRole('button',{name:'批量修改配件 / 加购 / 导图',exact:true}).click();
 await l('#global-query').fill('991100');
 await l('[data-global-part]').click();
 assert.match(await l('#global-summary').innerText(),/1 链 · 1 套，自动跳过草稿/);
 await close();
 await l('[data-product-toggle="live"]').click();
 await open('#link-parts');
 assert.match(await l('#link-part-scope-summary').innerText(),/链接区.*1 套/);
 await l('#link-part-query').fill('991100');
 await l('#link-part-match').selectOption('id:991100');
 await l('#link-part-new-query').fill('991101');
 await l('#link-part-new [data-product-id]').click();
 await l('#link-part-preview').click();
 await l('#link-part-save').click();
 await page.waitForFunction(()=>document.querySelector('#link-part-status').textContent.startsWith('已保存到服务端'));
 const control=await read();
 assert.deepEqual(control.slice(0,3),final.slice(0,3));
 assert.equal(control[3].actualParts[0].goodsId,'991101');
 console.log('全店排除草稿、正式链接直接保存通过');
 assert.deepEqual(errors,[]);
 console.log('整链换件、勾选加购和整链展示名通过');
}finally{await browser?.close();await api.close();}
