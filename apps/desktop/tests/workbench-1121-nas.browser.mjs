/** 用合成三店服务验收现有 NAS 模板和 ERP 建源从界面到数据库的路径。 */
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
const api=await startSourceAcceptance({fixture,root:join(fixture,'1121-browser-uploads'),
 authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
let browser;
try{
 // 展示型号先使用另一条来源，验收按实际货号打开快速维护。
 await api.db.query(`UPDATE intel_live.templates SET configurations=jsonb_set(configurations,'{0,parts}',(configurations#>'{0,parts}')||$1::jsonb)
  WHERE template_id='fixture-template'`,[JSON.stringify([{slot:'主板',lineId:'test-display-board',sourceId:'fixture-cost-history',
   goodsId:'9900011',name:'独立展示配件',qty:1}])]);
 // 单独的配置组只随索引返回摘要，先拦住详情回执再检查切换。
 const templateOnly=process.argv.includes('--saved-template-row');
 let denyTemplates=false;
 const delayed=new Map();
 for(const [key,name] of [['slow-a','慢加载模板甲'],['slow-b','慢加载模板乙']]){
  const rowId=key+'-row';
  await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[key]);
  await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   VALUES($1,'intel',$2,'配置1','','',100,0,$3,'{}')`,[rowId,key,JSON.stringify({product:name,productCategory:'主机模板',version:'配置1'})]);
  delayed.set(rowId,Promise.withResolvers());
 }
 const send=(path,options)=>fetch(api.url+path,{...options,headers:{...options?.headers,'x-workbench-deployment':fixtureDeployment}});
 const client=createNasApiClient({nativeRequest:send,shopId:'intel'});
 client.bindIdentity(fixtureWorkspace,fixtureActor);
 // 跨店目录可能包含只在另一家店建档的来源，当前店维护应照常打开和保存。
 const otherShop=createNasApiClient({nativeRequest:send,shopId:'gigabyte'});
 otherShop.bindIdentity(fixtureWorkspace,fixtureActor);
 const otherId='9900727',otherName='仅技嘉有的验收内存';
 await otherShop.saveCatalog('shared-sources',otherId,'create',{operation_id:randomUUID(),document:{
  id:otherId,name:otherName,erpAdoption:{name:otherName,erp:110,stockAvailable:5,sku:'TEST'},
 }});
 assert.deepEqual(Object.keys((await client.catalog('shared-sources',otherId)).document.stores),['gigabyte']);
 // 通过真实建源接口添加可维护的样本，模板只引用原配件与货号。
 const samples=[
  ['显卡','9900722','验收 RTX 5070 显卡 黑色'],
  ['机箱','9900723','验收 Z20 MATX 机箱 黑色'],
  ['内存','9900724','验收 DDR5 内存 16GB 黑色'],
  ['风扇','9900725','验收 ZE-240B 风扇 黑色'],
  ['硬盘','9900726','验收 SSD 固态硬盘 1TB'],
 ];
 const parts=[];
 for(const [slot,id,name] of samples){
  const saved=await client.saveCatalog('shared-sources',id,'create',{operation_id:randomUUID(),
   document:{id,name,erpAdoption:{name,erp:100,stockAvailable:5,sku:'TEST'}}});
  parts.push({slot,goodsId:id,sourceId:saved.document.sourceId,name,erpName:name,qty:1,lineId:'test-'+id});
 }
 // 两个链接使用同一货号，展示数量和实际数量各自独立，便于核对撤销结果。
 const oldMemory=parts.find(part=>part.slot==='内存');
 const nextMemoryId='9900728',nextMemoryName='验收 DDR5 内存 24GB 白色';
 const nextMemory=(await client.saveCatalog('shared-sources',nextMemoryId,'create',{operation_id:randomUUID(),
  document:{id:nextMemoryId,name:nextMemoryName,erpAdoption:{name:nextMemoryName,erp:125,stockAvailable:5,sku:'TEST'}}})).document;
 const batchIds=['batch-memory-a','batch-memory-b'];
 for(const [index,id] of batchIds.entries()){
  await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel',$1)",[id]);
  await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   VALUES($1,'intel',$1,'配置1','','',100,319900,$2,'{}')`,[id,JSON.stringify({product:'批量换件验收 '+(index+1),version:'配置1'})]);
  for(const [kind,qty] of [['display',index+1],['actual',index+2]])
   await api.db.query(`INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
    VALUES($1,$2,1,'memory-line','内存',$3,$4,$5,$6,'{}')`,[id,kind,oldMemory.goodsId,oldMemory.name,qty,oldMemory.sourceId]);
 }
 if(templateOnly){
  // 有绑定的整链只显示一项搜索结果，菜单仍应复制全部十五套。
  await api.db.query("INSERT INTO intel_live.products(shop_id,product_id) VALUES('intel','menu-link')");
  await api.db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   SELECT 'menu-'||n,'intel','menu-link','配置'||n,'99000'||n,'1234567890123456789',100+n,320000,
   jsonb_build_object('product','英特尔双十二主机','productCategory','日常主推链接','version','配置'||n,'productUrl','https://example.test/link'),
   '{"modules":[]}'::jsonb FROM generate_series(1,15) AS n`);
  // 图位另表存储，直接比较保存前后的完整记录，防止原链定位被迁移或复用。
  await api.db.exec(await readFile(new URL('../../../services/nas-api/sql/042-detail-maps.sql',import.meta.url),'utf8'));
  await api.db.query(`INSERT INTO intel_live.detail_maps(shop_id,internal_id,external_id,spu,record_version,detail_count,start_pos,counts,updated_by_uid,body)
   VALUES('intel','menu-link','1234567890123456789','1234567890123456789','test-v1',15,1,'{}',$1,'{"productId":"1234567890123456789"}')`,[fixtureActor]);
  // 同一草稿两套配置，用真实目录回读检查未编辑行。
  await api.db.query(`UPDATE intel_live.configurations SET product_id=$1,design='{"modules":[]}'::jsonb,fields=fields||'{"productDraft":true,"product":"整组草稿","shortNameAuto":true,"shortName":"验收旧简称"}'::jsonb
   WHERE configuration_id IN ($1,$2)`,batchIds);
  // 同槽位尾行独立保留，即使行名重复也不能按名称覆盖其它 lineId。
  await api.db.query(`INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
   VALUES($1,'actual',2,'extra-memory','内存',$2,$3,1,$4,'{}')`,[batchIds[0],oldMemory.goodsId,oldMemory.name,oldMemory.sourceId]);
  delayed.get('slow-a-row').resolve();
 }
 await api.db.query(`UPDATE intel_live.templates SET configurations=jsonb_set(
  jsonb_set(configurations,'{0,parts}',(configurations#>'{0,parts}')||$1::jsonb),'{0,actualParts}',$1::jsonb)
  WHERE template_id='fixture-template'`,[JSON.stringify(parts)]);
 // 同一张模板中并排对照已绑定、仅规格、无卡和空白四种状态。
 const gpuCases=[
  [parts.find(part=>part.slot==='显卡')],
  [{slot:'显卡',name:'RTX 5070 12G',qty:1,lineId:'gpu-spec'}],
  [{slot:'显卡',name:'无卡',qty:1,lineId:'gpu-none'}],
  [],
 ].map((parts,index)=>({id:'gpu-status-'+index,name:'显卡标记验收',parts,actualParts:[]}));
 await api.db.query(`INSERT INTO intel_live.templates(template_id,shop_id,name,configurations,attrs)
  VALUES('gpu-status-fixture','intel','显卡标记验收',$1,'{}')`,[JSON.stringify(gpuCases)]);
 browser=await chromium.launch({channel:'msedge',headless:true});
 const page=await browser.newPage({viewport:{width:1800,height:1050},bypassCSP:true});
 page.setDefaultTimeout(8000);
 const errors=[];
 page.on('pageerror',error=>errors.push(error.stack));
 await page.addInitScript(()=>{
  // 记录 innerHTML 插入即刻的状态，避免事后断言错过首次绘制。
  window.templateInsertions=[];
  const property=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');
  Object.defineProperty(Element.prototype,'innerHTML',{...property,set(value){
   property.set.call(this,value);
   if(this.id!=='host-template-sheet')return;
   const create=this.querySelector('#host-template-create'),copy=this.querySelector('#host-template-copy');
   if(create&&copy)window.templateInsertions.push({
    createDisabled:create.hasAttribute('disabled'),copyDisabled:copy.hasAttribute('disabled'),label:create.textContent,
    hint:this.querySelector('.host-template-generate-hint').textContent,
    preview:this.querySelector('.host-template-copy-preview').textContent,
   });
  }});
 });
 const html=(await readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8'))
  .replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
   import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
   window.__vite_plugin_react_preamble_installed__=true;
   const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
   window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');
   document.body.classList.remove('login-required');
  </script>`);
 await page.route('**/workbench/1121-nas-fixture?*',route=>route.fulfill({contentType:'text/html',body:html}));
 await page.route('**/catalog.json',route=>route.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'isolated-1121',deployment_id:fixtureDeployment}});
  if(path==='/erp-read'){
   const {kind}=req.postDataJSON();
   const rows=kind==='erp-catalog'?[{goodsId:'9900721',name:'验收新款主板 X870 白色 (DDR5)',erp:1680,stockAvailable:5}]:[];
   return route.fulfill({json:{ok:true,complete:true,total:rows.length,rows}});
  }
  if(!path.startsWith('/api/v1/'))return route.fulfill({json:{}});
  const gate=delayed.get(path.split('/').at(-1));
  if(gate)await gate.promise;
  const response=await send(path+url.search,{method:req.method(),headers:req.headers(),body:req.postData()??undefined});
  const content=await response.text();
  // 保持普通配置可写，单独撤掉目录维护权限。
  await route.fulfill({status:response.status,contentType:'application/json',body:denyTemplates?content.replaceAll('"catalog_writes":true','"catalog_writes":false'):content});
 });
 let dialogAction='accept';
 const dialogMessages=[];
 page.on('dialog',dialog=>{dialogMessages.push(dialog.message());void (dialogAction==='dismiss'?dialog.dismiss():dialog.accept());});
 await page.goto(base+'/workbench/1121-nas-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady===true,undefined,{timeout:10000});
 // 批量事务完成后的按钮必须在当前链接生效，中途不切换链接或主动重绘。
 await page.locator('[data-product-toggle="'+batchIds[0]+'"]').click();
 const overview=page.locator('#continuous-workbench');
 await overview.locator('.ov-config[data-active="true"]').waitFor();
 if(templateOnly){

 const layout=async container=>container.locator('.ov-table').first().evaluate(table=>{
  const styles=selector=>{const node=table.querySelector(selector),css=getComputedStyle(node);
   return [node.getBoundingClientRect().width,css.fontSize,css.backgroundColor,css.color];};
  return ['.ov-dark','.ov-quantity','.ov-actual','.ov-display','[data-row-slot]'].map(styles);
 });
 const ordinaryLayout=await layout(overview);
 const totals=container=>container.locator('.ov-sum-values').first().locator('td').allTextContents();
 const ordinaryTotals=await totals(overview);
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'ordinary.png')});
 const active=overview.locator('.ov-config[data-active="true"]');
 const sheet=page.locator('#host-template-sheet');
 const card=page.locator('[data-template-snapshot="fixture-template"]');
 // 从草稿保存整组，编辑必须只写快照。
 const sourceId=await active.getAttribute('data-continuous-config');
 const originalDraft=await client.detail(sourceId);
 assert.equal(originalDraft.document.productDraft,true);
 const countLinks=async()=> (await api.db.query('SELECT count(*) FROM intel_live.products')).rows[0].count;
 const oldCount=await countLinks();
 // 原商品先留一份同 ID 未提交改动，比较持久化草稿、原页和全部写请求。
 const readDrafts=()=>page.evaluate(()=>new Promise((resolve,reject)=>{
  const req=indexedDB.open('diy-nas-drafts');
  req.onsuccess=()=>{const db=req.result,r=db.transaction('drafts').objectStore('drafts').getAll();
   r.onsuccess=()=>{resolve(r.result);db.close();};r.onerror=()=>reject(r.error);};
  req.onerror=()=>reject(req.error);
 }));
 const sourceDisplay=active.locator('[aria-label="CPU展示明细"]');
 await sourceDisplay.fill('仅来源未保存');await sourceDisplay.press('Enter');
 await page.locator('#save:enabled').waitFor();
 await page.waitForFunction(()=>document.querySelector('#save-status').textContent.includes('待保存'));
 const pending=await readDrafts();
 assert.ok(JSON.stringify(pending).includes('仅来源未保存'));
 // 正在编辑 A，筛选后点 B，取消不写入，再保存并通过服务端目录回读。
 const search=page.locator('#search'),menu=page.locator('[data-link-menu="menu-link"]');
 const add=page.locator('[data-edit-category] + [data-add-host-template]');
 const originalB=await client.detail('menu-15');
 const readBindings=async()=> (await api.db.query(`SELECT
  (SELECT jsonb_agg(m ORDER BY internal_id) FROM intel_live.detail_maps m) AS maps,
  (SELECT jsonb_agg(c ORDER BY configuration_id) FROM intel_live.configurations c WHERE product_id='menu-link') AS configs`)).rows;
 const bindings=await readBindings();
 const countTemplates=async()=> (await api.db.query('SELECT count(*) FROM intel_live.templates')).rows[0].count;
 const initial=await countTemplates();
 await search.fill('配置15');
 assert.match(await page.locator('[data-product-toggle="menu-link"]').innerText(),/1\/15/);
 await page.locator('[data-group-select="menu-link"]').check();
 await menu.click();
 await add.waitFor();
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'link-menu.png')});
 await add.click();
 assert.equal(await page.locator('#template-name').inputValue(),'英特尔双十二主机');
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'link-confirm.png')});
 await page.keyboard.press('Escape');
 await page.locator('#dialog').waitFor({state:'hidden'});
 assert.equal(await countTemplates(),initial);
 await menu.click();await add.click();
 await page.locator('#template-name').fill('双十二整组模板');
 await page.locator('#template-save').click();
 await sheet.getByRole('heading',{name:'双十二整组模板'}).waitFor();
 const savedB=await page.locator('[data-template-snapshot]').filter({hasText:'双十二整组模板'}).getAttribute('data-template-snapshot');
 const rows=(await client.catalog('templates',savedB)).document.configs;
 assert.equal(rows.length,15);
 assert.equal(new Set(rows.map(row=>row.id)).size,15);
 assert.equal(new Set(rows.map(row=>row.productId)).size,1);
 assert.ok(rows.every(row=>!row.id.startsWith('menu-')&&row.productId!=='menu-link'&&!row.spu&&!row.skuId&&!row.productUrl&&!row.detailMap));
 assert.deepEqual(await client.detail('menu-15'),originalB);
 assert.deepEqual(await readBindings(),bindings);
 assert.deepEqual(await readDrafts(),pending);
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'link-saved.png')});
 await search.fill('');
 await page.locator('[data-product-toggle="'+batchIds[0]+'"]').click();
 await active.waitFor();
 assert.equal(await active.getAttribute('data-continuous-config'),sourceId);
 await page.locator('.ov-link-more > summary').click();
 await page.locator('#save-product-template').click();
 await page.locator('#template-name').fill('单套编辑验收');
 await page.locator('#template-save').click();
 await sheet.getByRole('heading',{name:'单套编辑验收'}).waitFor();
 const savedCard=page.locator('[data-template-snapshot]').filter({hasText:'单套编辑验收'});
 const key=await savedCard.getAttribute('data-template-snapshot');
 const before=await client.catalog('templates',key);
 assert.notEqual(before.document.configs[0].id,sourceId);
 assert.ok(JSON.stringify(before.document.configs).includes('仅来源未保存'));
 const writes=[];
 page.on('request',req=>{if(['PUT','PATCH','POST','DELETE'].includes(req.method())&&req.url().includes('/api/v1/'))writes.push([req.method(),new URL(req.url()).pathname.split('/api/v1/')[1]]);});
 const edit=sheet.locator('[data-host-template-edit]').first();
 const modal=page.locator('dialog.saved-template-dialog');
 const editor=modal.locator('.saved-template-editor');
 const previewSide=modal.locator('.saved-template-preview');
 const qty=editor.locator('tr').filter({has:page.getByRole('button',{name:'内存',exact:true})}).locator('.ov-quantity input');
 const changeQty=async n=>{await qty.fill(String(n));await qty.press('Tab');};
 const picks=sheet.locator('[data-host-template-pick]');
 await picks.first().check();
 await edit.click();
 await modal.waitFor({state:'visible'});
 await editor.locator('.ov-table').waitFor();
 await previewSide.locator('canvas').waitFor();
 // 模板列表留在背景，不跳页；大弹窗适配窗口、不裁切且保留普通配置完整编辑布局。
 assert.equal(await sheet.isVisible(),true);
 assert.equal(await modal.evaluate(el=>el.open),true);
 const modalBox=await modal.boundingBox(),editorBox=await editor.boundingBox(),previewBox=await previewSide.boundingBox();
 assert.ok(modalBox&&modalBox.x>=0&&modalBox.y>=0&&modalBox.x+modalBox.width<=1800&&modalBox.y+modalBox.height<=1050);
 assert.ok(editorBox&&previewBox&&editorBox.x+editorBox.width<=previewBox.x+1);
 const modalLayout=await layout(editor);
 // 样式、字体、配色与普通配置总表完全一致，列宽比例保持同一总表规格，未退回旧简化卡片。
 assert.deepEqual(modalLayout.map(row=>row.slice(1)),ordinaryLayout.map(row=>row.slice(1)));
 assert.ok(modalLayout.every((row,i)=>row[0]>0&&row[0]>=ordinaryLayout[i][0]*0.85));
 assert.deepEqual(await totals(editor),ordinaryTotals);
 assert.equal(await page.evaluate(async()=>{try{await window.workbenchBeforeQuit();return false;}catch(e){return e.message.includes('模板');}}),true);
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'template.png')});
 // 校验独立预览模式切换正常工作，不触碰普通页预览。
 await previewSide.getByRole('button',{name:'SKU 补白',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('dialog.saved-template-dialog [data-mode="padded"]')?.getAttribute('aria-pressed')==='true');
 await previewSide.locator('canvas').waitFor();
 await previewSide.getByRole('button',{name:'清单图',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('dialog.saved-template-dialog [data-mode="long"]')?.getAttribute('aria-pressed')==='true');
 // 版本下拉挂载在顶层弹窗内且不被遮挡，按 Esc 只关闭下拉不关弹窗。
 const versionBtn=editor.locator('.ov-table thead .ov-version button');
 await versionBtn.click();
 const versionMenu=modal.locator('.ov-version-menu');
 await versionMenu.waitFor({state:'visible'});
 const menuHit=await versionMenu.evaluate(el=>{
  const r=el.getBoundingClientRect();
  return r.width>0&&r.height>0&&r.right<=window.innerWidth&&r.bottom<=window.innerHeight&&el.contains(document.elementFromPoint(r.left+r.width/2,r.top+Math.min(14,r.height/2)));
 });
 assert.equal(menuHit,true);
 await editor.locator('.ov-table thead .ov-version input').press('Escape');
 await versionMenu.waitFor({state:'detached'});
 assert.equal(await modal.evaluate(el=>el.open),true);
 // 配件选择器挂载在顶层弹窗内且不被遮挡，按 Esc 只关闭选件弹层不关弹窗。
 await editor.locator('tr').filter({has:page.getByRole('button',{name:'内存',exact:true})}).locator('.ov-actual').dblclick();
 const pickerInput=editor.getByRole('combobox',{name:/内存 实际配件/});
 await pickerInput.fill(nextMemoryId);
 const popup=modal.locator('.continuous-part-popup');
 await popup.waitFor({state:'visible'});
 const popupHit=await popup.evaluate(el=>{
  const r=el.getBoundingClientRect();
  const hit=document.elementFromPoint(r.left+Math.min(40,r.width/2),r.top+Math.min(20,r.height/2));
  return r.width>0&&r.height>0&&r.right<=window.innerWidth&&r.bottom<=window.innerHeight&&el.contains(hit);
 });
 assert.equal(popupHit,true);
 await page.waitForFunction(()=>{
  const el=document.querySelector('dialog.saved-template-dialog .continuous-part-popup');
  return el&&Number(getComputedStyle(el).opacity)>=0.99;
 });
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'template-picker.png')});
 await pickerInput.press('Escape');
 await popup.waitFor({state:'detached'});
 assert.equal(await modal.evaluate(el=>el.open),true);
 // 无未保存修改时 Esc 直接关闭，不弹确认框。
 dialogMessages.length=0;
 await editor.locator('[data-cancel]').press('Escape');
 await modal.waitFor({state:'detached'});
 assert.equal(dialogMessages.length,0);
 assert.equal(await picks.first().isChecked(),true);
 assert.equal(await edit.evaluate(node=>node===document.activeElement),true);
 // 注入固定滚动容器高度，保持第 1 行编辑按钮可见的同时产生横纵滚动，核对取消和保存后全部恢复。
 const scrollMetrics=await page.evaluate(()=>{
  const style=document.createElement('style');
  style.id='test-template-scroll-cap';
  style.textContent='#host-template-sheet .host-template-scroll{max-height:110px!important;max-width:640px!important;}';
  document.head.append(style);
  const el=document.querySelector('#host-template-sheet .host-template-scroll');
  el.scrollTo(el.scrollWidth,20);
  return [el.scrollLeft,el.scrollTop];
 });
 assert.ok(scrollMetrics[0]>0&&scrollMetrics[1]>0);
 // 重新打开验证自动保存隔离、列切换、撤销重做、未保存取消/Esc保护及窄窗适配。
 await edit.click();
 await modal.waitFor({state:'visible'});
 await editor.locator('.ov-table').waitFor();
 // 将焦点唤醒推进到自动保存到期，原商品仍不得提交。
 await page.evaluate(()=>{
  const now=Date.now;Date.now=()=>now()+7500000;
  try{window.dispatchEvent(new Event('focus'));}finally{Date.now=now;}
 });
 assert.equal(await page.evaluate(()=>window.workbenchHasPendingChanges()),true);
 const toggle=editor.locator('thead').getByText('实际配件',{exact:true}).filter({has:page.locator('input')});
 await toggle.click();
 assert.equal(await editor.locator('.ov-actual').count(),0);
 await toggle.click();
 await changeQty(6);
 await editor.getByRole('button',{name:'撤销',exact:true}).click();
 await page.waitForFunction(([input,value])=>input.value===value,[await qty.elementHandle(),String(before.document.configs[0].actualParts.find(p=>p.slot==='内存').qty)]);
 await editor.getByRole('button',{name:'重做',exact:true}).click();
 await page.waitForFunction(input=>input.value==='6',await qty.elementHandle());
 // 窄窗口下大弹窗仍完整适配视口、可滚动且预览可见不遮挡。
 await page.setViewportSize({width:1080,height:720});
 await page.waitForTimeout(120);
 const narrowModal=await modal.boundingBox(),narrowPreview=await previewSide.boundingBox();
 const narrowTabs=await editor.locator(':scope > .tabs').boundingBox(),narrowTable=await editor.locator('.ov-table').boundingBox();
 assert.ok(narrowModal&&narrowModal.width<=1080&&narrowModal.height<=720);
 assert.ok(narrowPreview&&narrowPreview.height>100);
 assert.ok(narrowTabs&&narrowTable&&narrowTabs.y+narrowTabs.height<=narrowTable.y+1);
 if(process.env.TEMPLATE_COMPARE_DIR)await page.screenshot({path:join(process.env.TEMPLATE_COMPARE_DIR,'template-narrow.png')});
 await page.setViewportSize({width:1800,height:1050});
 // 有未保存修改时，Esc 和取消按钮拒绝确认都必须保留编辑，确认后才关闭并恢复滚动/勾选/焦点。
 dialogAction='dismiss';dialogMessages.length=0;
 await editor.locator('[data-cancel]').press('Escape');
 assert.equal(dialogMessages.length,1);
 assert.match(dialogMessages[0],/未保存/);
 assert.equal(await modal.evaluate(el=>el.open),true);
 assert.equal(await qty.inputValue(),'6');
 await editor.locator('[data-cancel]').click();
 assert.equal(dialogMessages.length,2);
 assert.equal(await modal.evaluate(el=>el.open),true);
 assert.equal(await qty.inputValue(),'6');
 dialogAction='accept';
 await editor.locator('[data-cancel]').press('Escape');
 await modal.waitFor({state:'detached'});
 assert.deepEqual(await client.catalog('templates',key),before);
 assert.deepEqual(await sheet.locator('.host-template-scroll').evaluate(el=>[el.scrollLeft,el.scrollTop]),scrollMetrics);
 assert.equal(await picks.first().isChecked(),true);
 assert.equal(await edit.evaluate(node=>node===document.activeElement),true);
 await edit.click();
 await editor.locator('tr').filter({has:page.getByRole('button',{name:'内存',exact:true})}).locator('.ov-actual').dblclick();
 await editor.getByRole('combobox',{name:/内存 实际配件/}).fill(nextMemoryId);
 await modal.locator('.continuous-candidate').filter({hasText:'GoodID '+nextMemoryId}).click();
 await changeQty(3);
 const display=editor.getByRole('textbox',{name:'内存展示明细',exact:true});
 await display.fill('模板展示内存');await display.press('Enter');
 const memoryRow=editor.locator('tr').filter({has:page.getByRole('button',{name:'内存',exact:true})});
 await memoryRow.getByText('添加加购',{exact:true}).click();
 const addon=editor.getByRole('textbox',{name:'内存加购',exact:true});
 await addon.fill('模板加购文案');await addon.press('Enter');
 await editor.locator('[data-save]').click();
 await modal.waitFor({state:'detached'});
 assert.deepEqual(await sheet.locator('.host-template-scroll').evaluate(el=>[el.scrollLeft,el.scrollTop]),scrollMetrics);
 assert.equal(await picks.first().isChecked(),true);
 assert.equal(await edit.evaluate(node=>node===document.activeElement),true);
 await page.evaluate(()=>document.getElementById('test-template-scroll-cap')?.remove());
 const after=await client.catalog('templates',key);
 assert.equal(after.document.configs[0].actualParts.find(p=>p.slot==='内存').qty,3);
 assert.equal(after.document.configs[0].actualParts.find(p=>p.slot==='内存').goodsId,nextMemoryId);
 assert.deepEqual(after.document.configs[0].actualParts.map(p=>p.lineId),before.document.configs[0].actualParts.map(p=>p.lineId));
 assert.deepEqual(after.document.configs[0].actualParts.find(p=>p.lineId==='extra-memory'),before.document.configs[0].actualParts.find(p=>p.lineId==='extra-memory'));
 assert.equal(after.document.configs.length,2);
 assert.equal(after.document.configs[0].shortNameAuto,true);
 assert.notEqual(after.document.configs[0].shortName,before.document.configs[0].shortName);
 assert.deepEqual(writes,[['PUT','operations/catalog/templates/'+key]]);
 assert.deepEqual(await readDrafts(),pending);
 assert.equal(await active.getAttribute('data-continuous-config'),sourceId);
 assert.equal(await sourceDisplay.textContent(),'仅来源未保存');
 assert.deepEqual(after.document,{...before.document,configs:[after.document.configs[0],before.document.configs[1]]});
 await card.click();await savedCard.click();await edit.click();
 assert.equal(await qty.inputValue(),'3');
 assert.equal(await display.innerText(),'模板展示内存');
 assert.equal(await addon.innerText(),'模板加购文案');
 // 另一客户端改名后，旧版本不得覆盖对方，编辑页保留本次改动。
 await changeQty(5);
 const remote={...after.document,name:'并发改名'};
 await client.saveCatalog('templates',key,'replace',{operation_id:randomUUID(),expected_version:after.version,document:remote});
 await editor.locator('[data-save]').click();
 await editor.getByText(/未覆盖/).waitFor();
 assert.equal(await qty.inputValue(),'5');
 assert.deepEqual((await client.catalog('templates',key)).document,remote);
 await editor.locator('[data-cancel]').click();
 await sheet.locator('#host-template-reload').click();
 await sheet.getByRole('heading',{name:'并发改名'}).waitFor();
 // 表内还有未保存修改时，不切走或隐式提交。
 const inline=sheet.locator('[data-template-qty]').first();
 await inline.fill('7');await inline.press('Tab');
 await edit.click();
 assert.equal(await editor.count(),0);
 assert.equal(await inline.inputValue(),'7');
 assert.deepEqual((await client.catalog('templates',key)).document,remote);
 assert.deepEqual(await client.detail(sourceId),originalDraft);
 assert.equal(await countLinks(),oldCount);
 // 既有配置组仍在原工作区编辑。
 await page.locator('[data-template-product-toggle="slow-a"]').click();
 await sheet.locator('[data-host-template-edit="slow-a-row"]').click();
 await overview.locator('[data-continuous-config="slow-a-row"]').waitFor();
 assert.equal(await editor.count(),0);
 // 切回同一个双配置草稿，比较同一滚动条条件下的布局与核算。
 await page.locator('[data-product-toggle="'+batchIds[0]+'"]').click();
 await overview.locator('[data-continuous-config="'+sourceId+'"]').waitFor();
 assert.deepEqual(await layout(overview),ordinaryLayout);
 assert.deepEqual(await totals(overview),ordinaryTotals);
 assert.equal(await page.locator('.sidebar').evaluate(node=>node.inert),false);
 assert.deepEqual(errors,[]);
 denyTemplates=true;
 await page.reload();
 await page.waitForFunction(()=>window.workbenchReady===true);
 await menu.click();
 assert.equal(await page.locator('[data-add-host-template]').count(),0);
 await page.keyboard.press('Escape');
 if(!await savedCard.count()&&!await page.locator('[data-template-snapshot]').count())await page.locator('#template-section-toggle .zone-arrow').click();
 await page.locator('[data-template-snapshot="'+key+'"]').click();
 await sheet.getByRole('heading',{name:'并发改名'}).waitFor();
 assert.equal(await edit.count(),0);
 assert.deepEqual(await readDrafts(),pending);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({savedTemplateRow:true,permissions:true,sourceDraftPreserved:true,isolatedWrite:true}));
 }else{
 await page.getByRole('button',{name:'维护',exact:true}).click();
 await page.locator('#rail-tool-panel').getByRole('button',{name:'批量修改配件 / 加购 / 导图',exact:true}).click();
 await page.locator('#global-query').fill(oldMemory.goodsId);
 await page.locator('[data-global-part]').filter({hasText:oldMemory.goodsId}).click();
 assert.equal(await page.locator('[data-global-link]:checked').count(),2);
 await page.locator('#global-new-query').fill(nextMemoryId);
 await page.locator('#global-product-search [data-product-id="'+nextMemory.sourceId+'"]').click();
 await page.locator('#global-qty').fill('4');
 await page.locator('#global-preview').click();
 // 现行 NAS 批量换件中 #global-apply 仅应用到本机草稿，直接写入服务端并登记总表撤销记录须走 #global-save。
 await page.locator('#global-save').click();
 await page.waitForFunction(()=>document.querySelector('#global-status')?.textContent.startsWith('已保存到服务端'));
 await page.locator('#dialog').press('Escape');
 await page.locator('#dialog').waitFor({state:'hidden'});
 const readMemoryBatch=async()=>Promise.all(batchIds.map(async id=>{
  const {document}=await client.detail(id);
  return [document.parts,document.actualParts].map(parts=>{
   const memory=parts.find(part=>part.slot==='内存');
   return [memory.goodsId,memory.qty];
  });
 }));
 const restoredMemory=batchIds.map((_,index)=>[[oldMemory.goodsId,index+1],[oldMemory.goodsId,index+2]]);
 const replacedMemory=batchIds.map(()=>[[nextMemoryId,4],[nextMemoryId,4]]);
 assert.deepEqual(await readMemoryBatch(),replacedMemory);
 // 总表工具栏现通过 portal 挂到页签行 #ov-tabs-tools，仍保留批量直存后的原地撤销与重做校验。
 const historyTools=page.locator('#ov-tabs-tools');
 const undo=historyTools.getByRole('button',{name:'撤销',exact:true}),redo=historyTools.getByRole('button',{name:'重做',exact:true});
 await undo.click({timeout:2500});
 await redo.click({trial:true,timeout:2500});
 assert.deepEqual(await readMemoryBatch(),restoredMemory);
 await redo.click();
 await undo.click({trial:true,timeout:2500});
 assert.equal(await overview.locator('.ov-config[data-active="true"]').getAttribute('data-continuous-config'),batchIds[0]);
 assert.deepEqual(await readMemoryBatch(),replacedMemory);

 const heading=page.locator('#template-section-toggle');
 await heading.locator('.zone-arrow').click();
 const card=page.locator('[data-template-snapshot="fixture-template"]');
 const sheet=page.locator('#host-template-sheet');
 await page.locator('[data-template-snapshot="gpu-status-fixture"]').click();
 const gpuCells=sheet.locator('td').filter({has:page.locator('[data-template-cell="显卡"]')});
 assert.deepEqual(await gpuCells.evaluateAll(cells=>cells.map(cell=>cell.querySelector('.host-template-gpu-pending')?.textContent??null)),
  [null,'待选货号',null,null]);
 const marker=sheet.getByText('待选货号',{exact:true});
 assert.equal(await marker.isVisible(),true);
 assert.equal(await marker.evaluate(el=>el.getBoundingClientRect().height<=el.previousElementSibling.getBoundingClientRect().height),true);
 // 左栏已载入模板全文，打开当次就应显示表格，不出现中间的空面板。
 assert.equal(await card.evaluate(el=>{el.click();return Boolean(document.querySelector('#host-template-sheet table'));}),true);
 await sheet.locator('tbody tr').first().waitFor();
 const firstPaint=()=>page.evaluate(()=>window.templateInsertions.at(-1));
 const copy=sheet.locator('#host-template-copy');
 const buttonShape=()=>copy.evaluate(button=>{
  const style=getComputedStyle(button);
  return [style.borderTopWidth,style.clipPath,button.getBoundingClientRect().height];
 });
 const initial=await firstPaint();
 assert.equal(initial.createDisabled,true);assert.equal(initial.copyDisabled,true);
 assert.equal(initial.label,'生成到草稿区（0 套）');assert.equal(initial.hint,'先勾选要生成的行');
 assert.match(initial.preview,/选号（0 套）/);
 assert.equal(await copy.evaluate(button=>getComputedStyle(button).transitionDuration),'0s');
 const disabledShape=await buttonShape();
 const exterior=sheet.locator('[data-exterior="机箱"]');
 await exterior.focus();
 assert.equal(await exterior.evaluate(field=>{
  document.querySelector('#search').dispatchEvent(new Event('input',{bubbles:true}));
  return field.isConnected&&document.activeElement===field;
 }),true);
 const generate=sheet.locator('#host-template-create');
 const top=await generate.evaluate(button=>button.getBoundingClientRect().top);
 await sheet.locator('tbody [data-host-template-pick]:enabled').first().check();
 assert.equal(await generate.evaluate(button=>button.getBoundingClientRect().top),top);
 await sheet.locator('#host-template-good-id').check();
 assert.equal((await firstPaint()).createDisabled,false);assert.equal((await firstPaint()).copyDisabled,false);
 assert.equal((await firstPaint()).label,'生成到草稿区（1 套）');
 assert.deepEqual(await buttonShape(),disabledShape);
 await sheet.locator('tbody [data-host-template-pick]:enabled').first().uncheck();
 const pendingA=page.waitForRequest(request=>request.url().includes('/configurations/slow-a-row?'));
 await page.locator('[data-template-product-toggle="slow-a"]').click();
 await pendingA;
 assert.equal(await sheet.locator('.host-template-toolbar h2').textContent(),'模板');
 assert.equal(await sheet.getByText('正在载入模板…',{exact:true}).count(),0);
 delayed.get('slow-a-row').resolve();
 await sheet.getByRole('heading',{name:'慢加载模板甲',exact:true}).waitFor();
 assert.equal((await firstPaint()).copyDisabled,true);
 const pendingB=page.waitForRequest(request=>request.url().includes('/configurations/slow-b-row?'));
 await page.locator('[data-template-product-toggle="slow-b"]').click();
 await pendingB;
 assert.equal(await sheet.locator('.host-template-toolbar h2').textContent(),'慢加载模板甲');
 await card.click();
 const late=page.waitForResponse(response=>response.url().includes('/configurations/slow-b-row?'));
 delayed.get('slow-b-row').resolve();
 await late;
 await sheet.getByRole('heading',{name:'模板',exact:true}).waitFor();
 await card.locator('strong').dblclick();
 await page.locator('.host-template-rename').fill('NAS 模板验收');
 await page.locator('.host-template-rename').press('Enter');
 await sheet.locator('#host-template-save').click();
 await sheet.locator('.host-template-state[data-dirty="false"]').waitFor();
 assert.equal((await client.catalog('templates','fixture-template')).document.name,'NAS 模板验收');
 await sheet.locator('tbody [data-host-template-pick]:enabled').first().check();
 await sheet.locator('#host-template-create').click();
 await page.locator('#host-template-link-name').fill('NAS 新草稿验收');
 await page.locator('#host-template-link-save').click();
 await page.waitForFunction(()=>!document.querySelector('#dialog').open,undefined,{timeout:8000});
 await page.locator('#config-list').getByText('NAS 新草稿验收',{exact:false}).first().waitFor();
 const active=page.locator('.ov-config[data-active="true"]');
 await active.waitFor();
 const board=active.locator('tr').filter({has:page.getByRole('button',{name:'主板',exact:true})});
 await board.locator('[data-ov-cell="0"]').press('F2');
 const input=active.getByRole('combobox',{name:/主板 实际配件/});
 await input.fill('验收新款主板');
 const boardCandidate=page.locator('.ov-erp-candidate').filter({hasText:'验收新款主板 X870 白色'});
 await boardCandidate.locator('.ov-erp-color[data-color="白"]').waitFor();
 await boardCandidate.click();
 await board.getByText('验收新款主板 X870 白色',{exact:false}).first().waitFor();
 assert.deepEqual(Object.keys((await client.catalog('shared-sources','9900721')).document.stores),['intel']);
 assert.equal((await client.resource('sources','erp:intel:9900721')).document.name,'验收新款主板 X870 白色');
 assert.equal((await client.resource('costs','9900721')).document.tax,1680);
 // 无需先手动保存配置，也能直接维护刚建成的输出源。
 await board.getByRole('button',{name:'修改输出源',exact:true}).click();
 const edit=page.locator('#dialog.source-quick-dialog');
 await edit.locator('#source-tax').waitFor();
 assert.equal(await edit.locator('#source-id').inputValue(),'9900721');
 assert.equal(await edit.getByLabel('本店含税核算单价',{exact:true}).inputValue(),'1680');
 assert.ok(await edit.locator('#source-maintenance-fields').isVisible());
 const color=edit.locator('#source-hardware-color');
 const colorHint=edit.locator('[data-hardware-hint="color"]');
 const openHardware=async()=>{
  const details=edit.locator('#source-maintenance-fields');
  if(!await details.evaluate(el=>el.open))await details.locator('summary').click();
 };
 const saveSource=async()=>{
  await edit.locator('#source-save-all').click();
  await page.waitForFunction(()=>document.querySelector('#source-message')?.textContent?.includes('已保存 1 条'));
 };
 const closeSource=async()=>{await page.keyboard.press('Escape');await edit.waitFor({state:'hidden'});};
 await openHardware();
 assert.equal(await color.inputValue(),'');
 assert.equal(await colorHint.textContent(),'自动：白');
 await color.selectOption('黑');
 assert.equal(await colorHint.textContent(),'人工：黑');
 await edit.locator('#source-name').fill('本店新款主板');
 await edit.locator('#source-tax').fill('1725.50');
 await saveSource();
 const boardSource=async()=>(await client.resource('sources','erp:intel:9900721')).document;
 assert.equal((await boardSource()).name,'本店新款主板');
 assert.equal((await boardSource()).hardwareOverrides.color,'黑');
 const updated=await client.resource('costs','9900721');
 assert.equal(updated.document.tax,1725.5);
 assert.equal(updated.document.nasManualTax,true);
 assert.deepEqual(Object.keys((await client.catalog('shared-sources','9900721')).document.stores),['intel']);
 await closeSource();
 const configId=await active.getAttribute('data-continuous-config');
 const saveConfig=async()=>{
  const saveResult=page.waitForResponse(response=>response.request().method()==='PUT'&&new URL(response.url()).pathname.endsWith('/configurations/'+configId));
  await page.locator('#save').click();
  const response=await saveResult;
  assert.ok(response.ok(),await response.text());
  await page.waitForFunction(()=>!window.workbenchHasPendingChanges());
  return client.detail(configId);
 };
 const config=await saveConfig();
 assert.equal(config.document.actualParts.find(row=>row.slot==='主板')?.goodsId,'9900721');
 assert.equal(config.document.parts.find(row=>row.slot==='主板')?.goodsId,'9900011');
 for(const [slot,id] of samples)assert.equal(config.document.actualParts.find(row=>row.slot===slot)?.goodsId,id,slot);
 const badge=(row,value)=>row.locator(`.ov-erp-color[data-color="${value}"]`);
 await badge(board,'黑').waitFor();
 await board.locator('[data-ov-cell="0"]').press('F2');
 await active.getByRole('combobox',{name:/主板 实际配件/}).fill('9900721');
 const savedBoardCandidate=page.locator('.continuous-candidate').filter({hasText:'GoodID 9900721'});
 await badge(savedBoardCandidate,'黑').waitFor();
 await savedBoardCandidate.click();
 await board.getByRole('button',{name:'修改输出源',exact:true}).click();
 await openHardware();
 assert.equal(await color.inputValue(),'黑');
 await color.selectOption('');
 assert.equal(await colorHint.textContent(),'自动：白');
 await saveSource();
 assert.equal((await boardSource()).hardwareOverrides?.color,undefined);
 await closeSource();
 await badge(board,'白').waitFor();

 for(const [slot,id] of samples){
  const row=active.locator('tr').filter({has:page.getByRole('button',{name:slot,exact:true})});
  if(slot==='显卡')await badge(row,'黑').waitFor();
  await row.getByRole('button',{name:'修改输出源',exact:true}).click();
  await openHardware();
  assert.equal(await edit.locator('#source-id').inputValue(),id);
  if(slot==='硬盘'){assert.equal(await color.isVisible(),false);await closeSource();continue;}
  await color.selectOption('白');
  assert.equal(await colorHint.textContent(),'人工：白');
  await saveSource();
  assert.equal((await client.resource('sources','erp:intel:'+id)).document.hardwareOverrides.color,'白');
  await closeSource();
  if(slot==='显卡')await badge(row,'白').waitFor();
  else assert.equal(await row.locator('.ov-erp-color').count(),0,slot);
  await row.locator('[data-ov-cell="0"]').press('F2');
  await active.getByRole('combobox',{name:new RegExp(slot+' 实际配件')}).fill(id);
  const candidate=page.locator('.continuous-candidate').filter({hasText:'GoodID '+id});
  await candidate.waitFor();
  if(slot==='显卡')await badge(candidate,'白').waitFor();
  else assert.equal(await candidate.locator('.ov-erp-color').count(),0,slot);
  await candidate.click();
 }
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,nasTemplateSaved:true,nasDraftGenerated:true,erpSourceSelected:true,stableTemplatePanel:true,
  initialButtonsStable:true,slowTemplateSwitch:true,quickEditActualSource:true,singleShopSources:true,hardwareColors:true,
  batchHistoryWithoutLinkSwitch:true}));
 }
}finally{await browser?.close();await api.close();}
