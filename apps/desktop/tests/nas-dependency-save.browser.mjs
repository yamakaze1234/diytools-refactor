/** 真实 NAS 页面隔离验收：依赖自动接续与总表焦点回落后的冲突处理。 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
const fixture=process.argv[2],out=process.env.DEPENDENCY_BROWSER_OUTPUT;if(!fixture||!out)throw Error('请指定合成 fixture 和回执目录');
await mkdir(out,{recursive:true});
const api=await startSourceAcceptance({fixture,root:join(fixture,'dependency-browser-uploads'),authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5243';
let browser;
try{
 for(const name of ['027-quotation-identity-invalidation.sql','028-cross-shop-cost-sync.sql','030-incoming-stock.sql'])await api.db.exec(await readFile(new URL('../../../services/nas-api/sql/'+name,import.meta.url),'utf8'));
 await api.db.exec(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
  SELECT 'dependency-other',shop_id,product_id,'对照配置','','',workspace_order+1,workbench_price_cents,fields,design FROM intel_live.configurations WHERE configuration_id='fixture-overlap';
 INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
  SELECT 'dependency-other',part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs FROM intel_live.parts WHERE configuration_id='fixture-overlap';
 INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel','template-link');
 INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,fields,design)
  SELECT 'template-config',shop_id,'template-link','配置1','','',workspace_order+2,
   fields||'{"product":"隔离模板","productCategory":"主机模板"}',design FROM intel_live.configurations WHERE configuration_id='fixture-overlap';
 INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
  SELECT 'template-config',part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs FROM intel_live.parts WHERE configuration_id='fixture-overlap';`);
 const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
 const client=createNasApiClient({nativeRequest:send,shopId:'intel'});client.bindIdentity(fixtureWorkspace,fixtureActor);
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1700,height:1040},bypassCSP:true});page.setDefaultTimeout(15000);
 // 仅在隔离库注入旧客户端提交结果未知的场景。旧代码通过指定正式提交读取。
 const legacy=process.env.TEST_PENDING_RECEIPT;
 let upgrading=!!legacy,miss='RECEIPT_NOT_FOUND',drop='before';
 const writes=[];
 if(legacy){
  await api.db.exec("UPDATE intel_live.configurations SET fields=fields||'{\"productDraft\":true}',spu='',sku='' WHERE product_id=(SELECT product_id FROM intel_live.configurations WHERE configuration_id='fixture-overlap')");
  for(const file of ['nas-draft-controller.js','nas-api-client.js','nas-main-workspace.js','continuous-workbench.js','scroll-spy.js']){
   const body=execFileSync('git',['show',legacy+':apps/desktop/public/workbench/'+file],{encoding:'utf8'});
   await page.route('**/workbench/'+file,route=>upgrading?route.fulfill({contentType:'text/javascript',body}):route.continue());
  }
 }
 const errors=[],saves=[],dialogs=[];let holdCompare=null,malformedCatalog=false,erpFailure=false;
 page.on('pageerror',error=>errors.push(error.stack));page.on('dialog',dialog=>dialog.accept());
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 const source=await readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 await page.route('**/workbench/dependency-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/workbench/app.js',route=>route.fulfill({contentType:'text/javascript',body:(upgrading?execFileSync('git',['show',legacy+':apps/desktop/public/workbench/app.js'],{encoding:'utf8'}):source)+`
 window.dependencyProbe={activate,active:()=>current()?.id,stage(id,name){const c=state.configs.find(row=>row.id===id);c.name=name;changed('隔离文案编辑',[id]);renderAll();},drafts:()=>nasWorkspace.drafts(),document:id=>state.configs.find(row=>row.id===id),part(id,name){const c=state.configs.find(row=>row.id===id);c.actualParts[0].name=name;changed('隔离配件编辑',[id]);renderAll();},close:closeDialog};
 window.dependencyBatchProbe={
  preview(id){
   const before=structuredClone(dependencyProbe.document(id)),after=structuredClone(before);
   delete after.actualParts[0].sourceId;
   Object.assign(after.actualParts[0],{goodsId:'99006600',name:'隔离替换实际配件',taxOverride:{goodsId:'99006600',value:123.45,base:null}});
   this.plan={changes:[{id,before,after}],nasPreview:captureNasPreview([before])};
  },
  async save(source){try{await savePartBatch(this.plan,source,'隔离换件');return null;}
   catch(error){return {code:error.code,text:nasErrorText(error,listConfigs()),cleared:error.nasPlanCleared};}},
  queue:()=>nasWorkspace.queue().read(),undo:()=>stepHistory(history,redoHistory,'撤销原批次'),redo:()=>stepHistory(redoHistory,history,'重做原批次'),
  async naming(){await activate('fixture-overlap');selected=new Set(['fixture-overlap']);await openNameFormatsFull();},
  service:()=>openShopSettingsFull(),
  source:()=>openNasSources({storeOnly:true}),template:()=>openHostTemplate('group','template-link'),
  renameTemplate:()=>renameHostTemplate('group','template-link','保存后的隔离模板'),
 };
 const dependencyShowModal=HTMLDialogElement.prototype.showModal;HTMLDialogElement.prototype.showModal=function(){window.dependencyDialogTitles??=[];window.dependencyDialogTitles.push(document.querySelector('#dialog-title')?.textContent);return dependencyShowModal.call(this);};
 `}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'dependency-isolated',deployment_id:fixtureDeployment}});
  if(path==='/erp-read'){
   if(erpFailure&&request.method()==='POST'&&request.postDataJSON()?.kind==='erp-catalog')
    return route.fulfill({status:409,json:{ok:false,error:'DEPENDENCY_CONFLICT',details:{field:'costs',resource_id:'100001'}}});
   return route.fulfill({json:{ok:true,saved:false,settings:{path:''}}});
  }
  if(malformedCatalog&&path.endsWith('/workspace-catalog'))return route.fulfill({json:{ok:true,data:{sourceCatalog:[]}}});
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  if(path.endsWith('/configurations/fixture-overlap')&&request.method()==='GET'&&holdCompare)await holdCompare;
  if(legacy&&path.includes('/save-receipts/')&&miss)
   return route.fulfill({status:miss==='NETWORK_OR_RESPONSE_ERROR'?503:404,json:{ok:false,error:miss}});
  const writing=legacy&&request.method()==='PUT'&&path.endsWith('/configurations/fixture-overlap');
  if(writing){
   writes.push([url.search,request.postData()]);
   if(drop==='before')return route.fulfill({status:503,json:{ok:false,error:'NETWORK_OR_RESPONSE_ERROR'}});
  }
  const response=await send(path+url.search,{method:request.method(),headers:request.headers(),body:request.postData()??undefined});
  if(writing&&drop==='after')return route.fulfill({status:503,json:{ok:false,error:'NETWORK_OR_RESPONSE_ERROR'}});
  if(request.method()==='PUT'&&path.endsWith('/configurations/fixture-overlap'))saves.push({status:response.status,body:request.postDataJSON()});
  await route.fulfill({status:response.status,contentType:'application/json',body:await response.text()});
 });
 await page.goto(base+'/workbench/dependency-fixture?workspace=nas');await page.waitForFunction(()=>window.workbenchReady);
 await page.evaluate(async()=>{await dependencyProbe.activate('fixture-overlap');await dependencyProbe.activate('dependency-other');await dependencyProbe.activate('fixture-overlap');});
 if(legacy){
  const save=page.locator('#save'),retry=page.locator('[data-nas-save-retry]');
  const close=()=>page.evaluate(()=>dependencyProbe.close());
  const pending=async name=>{
   await page.evaluate(name=>dependencyProbe.stage('fixture-overlap',name),name);
   await save.click();await retry.waitFor();await close();
  };
  const reload=async()=>{
   await page.reload();await page.waitForFunction(()=>window.workbenchReady);
   await page.evaluate(async()=>{await dependencyProbe.activate('dependency-other');await dependencyProbe.activate('fixture-overlap');});
  };
  await pending('配置1');upgrading=false;await reload();
  assert.equal(await page.evaluate(()=>dependencyProbe.drafts().some(d=>d.pending)),true);
  const locked=page.locator('[data-continuous-config="fixture-overlap"]'),other=page.locator('[data-continuous-config="dependency-other"]');
  await locked.getByText(/本套保存回执待核对/).waitFor();
  assert.equal(await locked.locator('[data-ov-cell]').count(),0);
  assert.equal(await page.locator('.main').evaluate(e=>e.inert),false);
  await other.locator('[data-ov-cell]').first().focus();
  await page.waitForFunction(()=>dependencyProbe.active()==='dependency-other');
  const sheet=page.locator('#continuous-workbench .ov-sheet-scroll');
  await sheet.evaluate(e=>{e.style.height='280px';e.style.maxHeight='280px';e.scrollTop=e.scrollHeight;});
  await page.waitForFunction(()=>document.querySelector('.ov-sheet-scroll').scrollTop>0);
  await sheet.evaluate(e=>e.scrollTop=0);await page.waitForTimeout(420);
  assert.equal(await page.evaluate(()=>dependencyProbe.active()),'dependency-other');
  assert.equal(await sheet.evaluate(e=>e.scrollTop),0);
  await page.evaluate(()=>dependencyProbe.activate('fixture-overlap'));
  drop=null;await save.click();await page.waitForFunction(()=>dependencyProbe.drafts().length===0);
  assert.equal(writes.length,2);assert.deepEqual(writes[1],writes[0]);
  const detail=await client.detail('fixture-overlap');
  assert.equal(detail.document.name,'配置1');assert.equal(detail.document.productDraft,true);
  assert(!detail.document.spu&&!detail.document.skuId);
  assert.equal(BigInt(detail.version),BigInt(JSON.parse(writes[0][1]).expected_version)+1n);
  await reload();assert.equal(await page.evaluate(()=>dependencyProbe.document('fixture-overlap').name),'配置1');
  assert.equal(await page.evaluate(()=>dependencyProbe.drafts().length),0);
  drop='after';miss=null;await pending('服务端已有回执');
  await save.click();await page.waitForFunction(()=>dependencyProbe.drafts().length===0);
  assert.equal(writes.length,3);assert.equal((await client.detail('fixture-overlap')).document.name,'服务端已有回执');
  drop='before';miss='NOT_FOUND';await pending('旧版回执');
  await page.evaluate(()=>dependencyProbe.activate('fixture-overlap'));
  await page.locator('#nas-query-save').click();await retry.waitFor();
  assert.match(await page.locator('#dialog').innerText(),/暂未查到回执/);assert.equal(writes.length,4);
  miss='NETWORK_OR_RESPONSE_ERROR';await retry.click();
  await page.locator('#dialog').getByText(/暂时无法连接 NAS/).first().waitFor();
  assert.equal(writes.length,4);assert.equal(await page.evaluate(()=>dependencyProbe.drafts().some(d=>d.pending)),true);
  miss='NOT_FOUND';drop=null;await retry.click();await page.waitForFunction(()=>dependencyProbe.drafts().length===0);
  assert.equal(writes.length,5);assert.deepEqual(writes[4],writes[3]);assert.deepEqual(errors,[]);
  // 已知版本冲突只解除旧提交的待查标记，保留用户文案，不覆盖另一人的新版本。
  drop='before';miss='RECEIPT_NOT_FOUND';await pending('配置1保留的修改');
  const before=await client.detail('fixture-overlap');
  await client.save('replace','fixture-overlap',{operation_id:crypto.randomUUID(),expected_version:before.version,
   dependencies:before.dependencies,document:{...before.document,name:'另一人已保存'}});
  drop=null;await save.click();
  await page.locator('[data-nas-save-locate="fixture-overlap"][data-compare]').waitFor();
  assert.equal((await client.detail('fixture-overlap')).document.name,'另一人已保存');
  assert.equal(await page.evaluate(()=>dependencyProbe.drafts()[0].name),'配置1保留的修改');
  assert.deepEqual(writes[6],writes[5]);assert.equal(writes.length,7);
  console.log('PASS version conflict kept, legacy pending, draft no SPU/SKU, scrolling, both 404, read-only query, unknown retained, exact replay, confirmed no resend, reload');
 }else{
 await page.evaluate(()=>dependencyProbe.stage('fixture-overlap','依赖刷新后保存'));
 await api.db.exec("UPDATE intel_live.costs SET version=version+1,erp=erp+1,tax=432.1,attrs=attrs||'{\"nasErpOverride\":true,\"nasTaxOverride\":true}' WHERE goodsid='100001'; UPDATE intel_live.sources SET version=version+1 WHERE source_id='fixture-local';");
 await page.locator('#save').click();await page.waitForFunction(()=>dependencyProbe.drafts().length===0);
 assert.equal((await client.detail('fixture-overlap')).document.name,'依赖刷新后保存');
 await page.waitForFunction(()=>dependencyProbe.document('fixture-overlap').actualParts[0].tax===432.1);
 assert.deepEqual(saves.map(row=>row.status),[409,200]);assert.notEqual(saves[0].body.operation_id,saves[1].body.operation_id);
 assert.equal(await page.locator('#dialog[open]').count(),0);assert(!(await page.evaluate(()=>window.dependencyDialogTitles??[])).includes('保存配置结果'));
 await page.screenshot({path:join(out,'dependency-saved.png')});
 // 同配置真正发生并发保存时，结果弹窗仍出现。
 await page.evaluate(()=>{dependencyProbe.stage('fixture-overlap','A 保留的草稿');dependencyProbe.part('fixture-overlap','A 修改的内存');});
 const before=await client.detail('fixture-overlap');await client.save('replace','fixture-overlap',{operation_id:crypto.randomUUID(),expected_version:before.version,dependencies:before.dependencies,document:{...before.document,name:'B 已保存的版本',actualParts:before.document.actualParts.map((part,index)=>index===0?{...part,name:'B 修改的内存',qty:part.qty+1}:part)}});
 await page.locator('#save').click();await page.locator('#dialog-title').filter({hasText:'保存配置结果'}).waitFor();
 // 放大实际焦点竞争：查比较详情期间聚焦背景另一配置总表单元格，触发真实 onFocusCapture。
 const release=Promise.withResolvers();holdCompare=release.promise;
 await page.locator('[data-nas-save-locate="fixture-overlap"][data-compare]').click();
 await page.locator('[data-continuous-config="dependency-other"] [data-ov-cell]').first().evaluate(node=>node.focus());
 await page.waitForFunction(()=>dependencyProbe.active()==='dependency-other');holdCompare=null;release.resolve();
 await page.locator('#dialog-title').filter({hasText:'处理配置冲突'}).waitFor();
 assert.match(await page.locator('#dialog-body').innerText(),/B 已保存的版本/);assert.match(await page.locator('#dialog-body').innerText(),/A 保留的草稿/);
 const details=await page.getByRole('table',{name:'配置冲突明细'}).innerText();for(const text of ['实际配件','数量','A 修改的内存','B 修改的内存','双方修改冲突','开始编辑时'])assert(details.includes(text),text);
 await page.locator('#dialog').evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished)));
 await page.screenshot({path:join(out,'version-conflict.png')});
 await page.locator('#nas-use-server').click();await page.waitForFunction(()=>dependencyProbe.drafts().length===0);
 assert.equal(await page.evaluate(()=>dependencyProbe.document('fixture-overlap').name),'B 已保存的版本');assert.equal(await page.locator('#dialog[open]').count(),0);
 const oldPart=(await client.detail('fixture-overlap')).document.actualParts[0].goodsId;
 await page.evaluate(()=>dependencyBatchProbe.preview('fixture-overlap'));
 await api.db.exec("UPDATE intel_live.costs SET version=version+1,erp=erp+1,tax=432.2 WHERE goodsid='100001'");
 const rejected=await page.evaluate(()=>dependencyBatchProbe.save('global_batch'));
 assert.equal(rejected.code,'DEPENDENCY_CONFLICT');
 assert.equal(rejected.cleared,true);
 assert.match(rejected.text,/配件成本.*刷新.*重新预览/);
 assert.doesNotMatch(rejected.text,/草稿已保留/);
 assert.equal(await page.evaluate(()=>dependencyBatchProbe.queue()),null);
 assert.equal((await client.detail('fixture-overlap')).document.actualParts[0].goodsId,oldPart);
 // 只收到目录变化标记时也重载干净配置；再从刷新后的输入预览换件并核对还原入口。
 await page.evaluate(()=>window.workbenchReceivePriceUpdate({shop:'intel',kind:'configurations',catalog:true,ids:[]}));
 await page.waitForFunction(()=>dependencyProbe.document('fixture-overlap')?.actualParts[0].tax===432.2);
 await page.evaluate(()=>dependencyBatchProbe.preview('fixture-overlap'));
 assert.equal(await page.evaluate(()=>dependencyBatchProbe.save('link_parts')),null);
 assert.equal((await client.detail('fixture-overlap')).document.actualParts[0].goodsId,'99006600');
 await page.evaluate(()=>dependencyBatchProbe.undo());
 assert.equal((await client.detail('fixture-overlap')).document.actualParts[0].goodsId,oldPart);
 await page.evaluate(()=>dependencyBatchProbe.redo());
 assert.equal((await client.detail('fixture-overlap')).document.actualParts[0].goodsId,'99006600');

 await api.db.exec("INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs) VALUES('99006600','intel',false,NULL,NULL,'{}')");
 await page.evaluate(()=>dependencyBatchProbe.source());
 await page.locator('[data-sheet-action="link-costs"]').click();
 await page.locator('.source-cost-link summary').click();
 await api.db.exec("UPDATE intel_live.costs SET version=version+1,tax=234.56,attrs=attrs||'{\"nasTaxOverride\":true}' WHERE goodsid='99006600'");
 await page.locator('[data-update-link-cost="fixture-overlap"]').click();
 await page.getByText(/已更新 1 套配置、1 项核算价/).waitFor();
 const restoredCost=(await client.detail('fixture-overlap')).document.actualParts[0];
 assert.equal(restoredCost.tax,234.56);
 assert.ok(restoredCost.taxOverride==null);
 await page.evaluate(()=>dependencyProbe.close());
 await page.locator('[data-sheet-action="back"]').click();

 await page.evaluate(()=>dependencyBatchProbe.naming());
 await page.locator('[data-batch-name-manual]').check();
 await page.locator('[data-batch-name-preview]').click();
 await api.db.exec("UPDATE intel_live.costs SET version=version+1 WHERE goodsid='100001'");
 await page.locator('#batch-name-format-apply').click();
 await page.locator('#dialog[open]').waitFor({state:'hidden'});
 assert.equal((await client.detail('fixture-overlap')).document.shortNameAuto,true);

 await page.evaluate(()=>dependencyBatchProbe.service());
 await page.locator('[data-shop-tab="base"]').click();
 await page.locator('#shop-service-text').fill('新增合成服务承诺');
 await page.locator('#shop-service-existing').check();
 await page.locator('#service-save').click();
 await page.locator('#dialog[open]').waitFor({state:'hidden'});
 assert.equal((await client.detail('fixture-overlap')).document.modules.find(row=>row.type==='service').text,'新增合成服务承诺');

 await page.evaluate(()=>{dependencyBatchProbe.template();});
 await page.locator('#host-template-save').waitFor();
 await page.evaluate(()=>dependencyBatchProbe.renameTemplate());
 await api.db.exec("UPDATE intel_live.sources SET version=version+1 WHERE source_id='fixture-local'");
 await page.locator('#host-template-save').click();
 await page.locator('.host-template-state[data-dirty="false"]').waitFor();
 assert.equal((await client.detail('template-config')).document.product,'保存后的隔离模板');

 // 启动、独立价格窗和输出源工作表保留错误的对象、真实状态与后续操作。
 malformedCatalog=true;
 await page.reload();
 const startup=page.locator('#editor');
 await startup.locator('[role="alert"]').waitFor();
 assert.match(await startup.innerText(),/当前店铺的 NAS 工作台.*当前工作台未完成载入.*重新载入/s);
 assert.doesNotMatch(await startup.innerText(),/INVALID_API_RESPONSE/);
 malformedCatalog=false;
 await page.goto(base+'/workbench/dependency-fixture?workspace=nas&window=price-profit');
 await page.waitForFunction(()=>window.workbenchReady);
 await page.evaluate(async()=>{
  const {NasApiError}=await import('/workbench/nas-api-client.js');
  window.workbenchPriceCloseCheck=async()=>{throw new NasApiError('VERSION_CONFLICT',409,{configuration_id:'fixture-overlap',resource_id:'100001'});};
 });
 await page.locator('#shop-picker').evaluate(picker=>{
  picker.value=[...picker.options].find(option=>option.value!==picker.value).value;
  picker.dispatchEvent(new Event('change',{bubbles:true}));
 });
 await page.locator('#pp-window-notice').waitFor();
 assert.match(await page.locator('#pp-window-notice').innerText(),/配置「.+」.*100001.*核对服务端版本/);
 assert.equal(await page.locator('#shop-picker').inputValue(),'intel');
 await page.goto(base+'/workbench/dependency-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady);
 erpFailure=true;
 await page.evaluate(()=>dependencyBatchProbe.source());
 await page.locator('#source-sheet-erp').fill('100001');
 const sheetError=page.locator('#source-sheet-options').getByText(/预览使用的配件成本已变化/);
 await sheetError.waitFor();
 assert.match(await sheetError.innerText(),/100001.*刷新相关资料并重新预览/);
 assert.doesNotMatch(await sheetError.innerText(),/DEPENDENCY_CONFLICT/);
 assert.deepEqual(errors,[]);
 const result={passed:true,realHttp:true,dependencyRefreshWithoutDialog:true,versionConflictDialog:true,backgroundFocusChangedTarget:true,partConflictDetails:true,refreshedDisplayedCost:true,abandonCorrectDraft:true,
  removedPartDependency:true,clearedRejectedQueue:true,catalogEventRefresh:true,linkPartUndoRedo:true,
  nameFormatWithNewCost:true,serviceDefaultOnly:true,sharedLinkCost:true,hostTemplate:true,
  localizedStartup:true,localizedPriceShopSwitch:true,localizedSourceSheet:true,errors,saves:saves.map(row=>row.status)};
 await writeFile(join(out,'browser-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 }
}finally{await browser?.close();await api.close();}
