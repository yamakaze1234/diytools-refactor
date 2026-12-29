/** 正式页面与 CSP 下的工作表操作。只连接隔离 PGlite，并用合成 ERP 商品。 */
import {verifyAddonChoices} from './source-addon-redesign-check.mjs';
import {verifyQuickSource} from './source-quick-edit-check.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {chromium} from 'playwright';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../../../services/nas-api/tools/shared-sources-acceptance.mjs';

const fixture=process.argv[2];
if(!fixture)throw Error('请指定合成 NAS fixture 目录');
const origin=process.env.REACT_TEST_URL||'http://127.0.0.1:5199';
const root=await mkdtemp(join(tmpdir(),'diy-source-sheet-'));
const api=await startSourceAcceptance({fixture:resolve(fixture),root,
 authenticate:async()=>({uid:fixtureActor,workspaceId:fixtureWorkspace})});
// 用已安装 ERP 分类迁移的隔离库，验证两种权限的建源都能读回原始类别。
for(const file of ['020-workbench-global-tax.sql','021-workbench-alias-addons.sql','027-quotation-identity-invalidation.sql',
 '028-cross-shop-cost-sync.sql','029-manual-tax-protection.sql','030-incoming-stock.sql','031-erp-category.sql','033-source-default-tax-and-erp-name.sql','035-source-shared-global-tax.sql','040-source-creation-erp.sql','043-cost-sync-perf-and-parts-index.sql'])
 await api.db.exec(await readFile(new URL('../../../services/nas-api/sql/'+file,import.meta.url),'utf8'));
// 三组隔离样例分别覆盖缺共用价、缺共用名称和只有基础信息独享。
await api.db.exec(`
 -- 八天前的来源仍有一条手工名称待确认，进店角标应与首次打开弹窗一致。
 UPDATE intel_live.sources SET attrs=attrs||jsonb_build_object('updatedAt',now()-interval '8 days');
 UPDATE intel_live.parts SET attrs=attrs||'{"displayName":"待确认的旧 CPU 名称"}'
 WHERE configuration_id='fixture-overlap' AND part_kind='display' AND goodsid='100001';
 UPDATE intel_live.costs SET attrs=attrs||'{"name":"测试显卡新 ERP（16GB 新规格）","erpName":"历史 ERP 显卡","erpSpec":"旧规格","nasErpOverride":true}' WHERE goodsid='9900011';
 UPDATE workbench_sources.entries SET fields=(fields-'tax')||'{"hardwareOverrides.gpuName":"LongGPUModelName1234567890LongGPUModelName1234567890LongGPUModelName1234567890"}'::jsonb WHERE id='9900011';
 UPDATE workbench_sources.aliases SET fields=CASE shop_id
  WHEN 'intel' THEN '{"tax":1400}'::jsonb WHEN 'jonsbo' THEN '{"tax":1398}'::jsonb ELSE '{}'::jsonb END
 WHERE entry_id='9900011';
 UPDATE workbench_sources.entries SET fields=fields-'name' WHERE id='100001';
 UPDATE workbench_sources.aliases SET fields=CASE WHEN shop_id='intel' THEN '{"name":"英特尔独享 CPU"}'::jsonb ELSE '{}'::jsonb END
 WHERE entry_id='100001';
 UPDATE workbench_sources.entries SET fields=fields||'{"hardwareOverrides.color":"黑"}'::jsonb WHERE id='9900012';
 UPDATE workbench_sources.aliases SET fields=CASE WHEN shop_id='intel' THEN '{"hardwareOverrides.color":"白"}'::jsonb ELSE '{}'::jsonb END
 WHERE entry_id='9900012';
 UPDATE workbench_sources.entries SET fields=jsonb_set(fields,'{addon,addonChoices}',
  (fields#>'{addon,addonChoices}')||'[{"id":"fixture-disabled-part","goodsId":"9900013","label":"未展示的缺货升级","enabled":false,"qty":1,"originalQty":1,"priceCents":100}]'::jsonb)
 WHERE id='9900012';
`);
// 一条缺货且未展示的选项，与已有的现货加购和纯文案共用同一行。
for(const shop of ['intel','gigabyte','jonsbo'])await api.db.exec(
 `UPDATE ${shop}_live.costs SET attrs=attrs||'{"erpName":"停产 验收内存（长规格）","stockAvailable":0,"stockIncomingAvailable":8}' WHERE goodsid='9900013'`);
const browser=await chromium.launch({channel:'msedge',headless:true});
const errors=[],verified=[];
const product={goodsId:'9900931',name:'缺货 WD 合成 NVMe SSD (2TB)',erp:458,stockAvailable:0,stockIncomingAvailable:4,sku:'SYNTHETIC-SSD',erpCategory:'固态硬盘'};
const formPart={...product,goodsId:'9900934',name:'缺货 表单测试 SSD（1TB）'};
const direct={...product,name:'合成 SSD',goodsId:'41403',erp:630,stockAvailable:550,stockIncomingAvailable:550};
const excluded={goodsId:'9900932',name:'排除商品 NVMe *',erp:414,stockAvailable:9};
const cpuPart={goodsId:'9900937',name:'Intel 酷睿 i5-14600KF 散片（14核20线程）',erpCategory:'处理器',erp:1401.41,sku:'TEST-CPU',stockAvailable:42,stockIncomingAvailable:60};
const single={goodsId:'9900933',name:'仅本店合成 SSD',erp:153,stockAvailable:6,erpCategory:'固态硬盘'};
const headers={'x-workbench-deployment':fixtureDeployment,'content-type':'application/json'};
async function settings(page,{singleShop=false,configWrites=[],saveExport,forFollow=false}={}){
 page.on('pageerror',error=>{errors.push(error.message);console.error(error.stack);});
 page.on('dialog',dialog=>dialog.accept());
 page.setDefaultTimeout(14000);
 await page.exposeFunction('sheetFixtureInvoke',async(command,args)=>{
  const result=(data,status=200)=>({status,body:JSON.stringify(data)});
  if(command==='workbench_save_file'&&saveExport)return saveExport(args.payload);
  if(command==='nas_identity_request')return result({session:{configured:true,authenticated:true,
   member:{uid:fixtureActor,workspaceId:fixtureWorkspace}}});
  if(command==='nas_native_request'&&args.route==='/settings')return result({
   configured:true,main_editor:true,endpoint_id:'isolated-source-sheet',deployment_id:fixtureDeployment,acceptance:true});
  if(command==='nas_native_request'){
   if(args.method==='POST'&&args.route.includes('/workspace/configurations'))configWrites.push(...JSON.parse(args.body).changes);
   const res=await fetch(api.url+args.route,{method:args.method,headers,body:args.body??undefined});
   return {status:res.status,body:await res.text()};
  }
  if(command==='nas_erp_read'){
   const rows=singleShop?[single]:[product,excluded,cpuPart];
   if(args.kind==='erp-status')return result({ok:true,saved:true});
   if(args.kind==='erp')return result({ok:true,rows:[...rows,formPart,direct].filter(row=>args.goodsIds.includes(row.goodsId))});
   if(args.kind==='erp-catalog')return result({ok:true,total:rows.length,complete:true,rows});
   if(args.kind==='tax-status')return result({ok:true,settings:{path:'C:/fixture/合成成本表.xlsx'}});
   if(args.kind==='tax-read')return result({ok:true,rows:[{goods_id:'100001',tax:1200},{goods_id:'9900012',tax:1180}].filter(row=>args.goodsIds.includes(row.goods_id))});
   if(args.kind==='tax-current')return result({ok:true,workbook:{name:'合成成本表.xlsx',modified:Date.UTC(2026,10,30)},rows:[
    {goods_id:single.goodsId,tax:183.24},{goods_id:formPart.goodsId,tax:289.5},{goods_id:'100001',tax:forFollow?1200:0}
   ].filter(row=>args.goodsIds.includes(row.goods_id))});
   return result({ok:true,rows:[]});
  }
  return 1;
 });
 await page.addInitScript(()=>{
  window.isTauri=true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
   transformCallback:()=>1,unregisterCallback:()=>{},convertFileSrc:()=>location.origin,
   invoke:(command,args)=>window.sheetFixtureInvoke(command,args)};
 });
 await page.goto(origin);
 const frame=page.frameLocator('.legacy-workbench-frame');
 await frame.locator('#shop-picker').evaluate(async()=>{while(!window.workbenchReady)await new Promise(resolve=>setTimeout(resolve,30));});
 return frame;
}
async function openSheet(frame){
 await frame.getByRole('button',{name:'维护',exact:true}).click();
 await frame.getByRole('button',{name:'输出源维护',exact:true}).click();
 const sheet=frame.locator('#source-sheet-page');
 await sheet.waitFor();
 return sheet;
}
const button=(node,name)=>node.locator('[data-sheet-action="'+name+'"]');
const row=(node,id)=>node.locator('[data-sheet-row="'+id+'"]');
const card=(node,shop)=>node.locator('[data-sheet-action="store-override"][data-scope="'+shop+'"]');
const quick=(node,id)=>node.locator('[data-sheet-action="filter"][data-filter="'+id+'"]');
const count=(node,id)=>quick(node,id).locator('small').innerText();
// 刻意让另一个受保护货号在成本表中无价；现有验收样例在完成后才改动。
async function seedManualPrice(shop,goods,tax,global=false){
 await api.db.query(`INSERT INTO ${shop}_live.intel_cost_overrides(goodsid,document,version)
   SELECT r.id,r.document||$2::jsonb,(r.version::bigint)+1 FROM workbench_sources.sync_cost_rows($1,ARRAY[$3::text]) r WHERE r.id=$3
   ON CONFLICT(goodsid) DO UPDATE SET document=EXCLUDED.document,version=EXCLUDED.version`,
  [shop,JSON.stringify({tax,nasManualTax:true,nasTaxOverride:true,...(global?{globalTax:{base:38,baseManual:false,value:tax}}:{})}),goods]);
}
async function checkManualPrice(frame,sheet,shared){
 await sheet.locator('[data-category="全部配件"][data-sheet-action=category]').click();
 await sheet.locator('#source-sheet-filter').fill('');
 await quick(sheet,'manual-tax').click();
 await sheet.getByText(/合成成本表.xlsx/).waitFor();
 assert.equal(await row(sheet,'9900012').locator('[data-manual-pick]').isDisabled(),true);
 assert.match(await row(sheet,'9900012').innerText(),/成本表无有效价/);
 await sheet.locator('#source-sheet-filter').fill('100001');
 await sheet.getByText(/合成成本表.xlsx/).waitFor();
 const filtered=Number(await count(sheet,'manual-tax'));
 assert.ok(filtered>=1);
 const source=row(sheet,'100001');
 assert.match(await source.innerText(),/¥0\.00/);
 assert.match(await source.innerText(),/低于 -¥/);
 await button(sheet,'manual-all').click();
 assert.equal(await sheet.locator('[data-manual-count]').innerText(),'已选 1 项');
 await button(sheet,'manual-restore').click();
 const dialog=frame.locator('#dialog');
 await dialog.getByText(shared?/三店共用视角 · 实际恢复/:/仅本店 · 英特尔/).waitFor();
 assert.equal(await dialog.locator('.ss-manual-preview tbody tr').count(),shared?3:1);
 await dialog.locator('#ss-manual-confirm').click();
 await source.waitFor({state:'detached'});
 assert.equal(Number(await count(sheet,'manual-tax')),filtered-1);
}
async function checkFollowPreview(shared){
 await seedManualPrice('intel','100001',1200,true);
 await seedManualPrice('intel','9900012',1200);
 if(shared)await seedManualPrice('gigabyte','100001',1200,true);
 const page=await browser.newPage({viewport:{width:1300,height:820}});
 try{
  const frame=await settings(page,{singleShop:!shared,forFollow:true});
  const sheet=await openSheet(frame);
  await quick(sheet,'manual-tax').click();
  await row(sheet,'100001').getByText('已与成本表持平').waitFor();
  assert.equal(await row(sheet,'100001').locator('[data-manual-pick]').isEnabled(),true);
  await button(sheet,'back').click();
  // 用户仅打开和读取预览时，三店成本及手动保护原样保留。
  const before=(await api.db.query("SELECT document FROM intel_live.intel_cost_overrides WHERE goodsid='100001'")).rows[0].document;
  await frame.locator('#erp-sync').click();
  await frame.locator('#cost-read').click();
  const follow=frame.locator('[data-tax-sync-group=follow]'),protectedGroup=frame.locator('[data-tax-sync-group=protected]');
  await follow.getByText(/已与成本表持平、本次自动恢复跟随/).waitFor();
  await protectedGroup.getByText(/仍与成本表不同、继续保留手动价/).waitFor();
  assert.equal(await follow.locator('tbody tr').count(),shared?2:1);
  assert.match(await protectedGroup.innerText(),/9900012/);
  assert.deepEqual((await api.db.query("SELECT document FROM intel_live.intel_cost_overrides WHERE goodsid='100001'")).rows[0].document,before);
  await frame.locator('#cost-apply').click();
  const status=frame.locator('#cost-sync-message');
  await status.getByText(/已恢复 \d+ 项跟随成本表/).waitFor().catch(async error=>{throw Error((await status.innerText())+'\n'+error.message);});
  const {rows:[{document}]}=await api.db.query("SELECT document FROM intel_live.intel_cost_overrides WHERE goodsid='100001'");
  assert.deepEqual([document.tax,document.nasManualTax,document.globalTax],[1200,false,undefined]);
 }finally{await page.close();}
}
async function checkAddonTags(sheet,dark,scopeCount){
 const upgrades=row(sheet,'9900012').locator('.ss-upgrades');
 assert.equal(await upgrades.count(),scopeCount);
 assert.equal(await sheet.locator('.ss-grid').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'小窗口下整表不横向溢出');
 for(const cell of await upgrades.all()){
  const note=cell.locator('.ss-addon.is-note'),part=cell.locator('.ss-addon.is-part:not(.is-alert)'),alert=cell.locator('.ss-addon.is-part.is-alert');
  assert.equal(await note.locator('.is-note').textContent(),'仅文案');
  assert.equal(await note.locator('.ss-addon-copy').textContent(),'可咨询客服升级');
  assert.equal(await note.locator('.ss-addon-tag').evaluate(el=>getComputedStyle(el).borderTopStyle),'dashed');
  assert.equal(await part.locator('.ss-addon-tag').textContent(),'配件');
  assert.equal(await part.locator('.ss-addon-erp').textContent(),'测试 CPU');
  assert.equal(await part.locator('.ss-addon-meta').textContent(),'¥12 · 现货 20 · #100001');
  assert.equal(await part.locator('.ss-addon-copy').textContent(),'【+99元升级测试配件】');
  // 深色值与工作表现行的中性灰主题一致，浅色继续使用浅蓝配件底色。
  assert.equal(await part.evaluate(el=>getComputedStyle(el).backgroundColor),dark?'rgb(34, 34, 34)':'rgb(244, 248, 253)');
  assert.deepEqual(await alert.locator('.ss-addon-tag').allTextContents(),['缺货','不展示']);
  assert.equal(await alert.locator('.ss-addon-erp').textContent(),'验收内存');
  assert.equal(await alert.getAttribute('title'),'ERP ID 9900013 · 停产 验收内存（长规格）');
  assert.equal(await alert.locator('.ss-addon-meta').textContent(),'¥314.25 · 停产 · 待入 8 · #9900013');
  assert.equal(await alert.locator('.ss-addon-copy').textContent(),'【+1元未展示的缺货升级】');
  assert.match(await alert.locator('.ss-addon-copy').evaluate(el=>getComputedStyle(el).textDecorationLine),/line-through/);
  const layout=await cell.evaluate(el=>{
   const td=el.closest('td'),box=td.getBoundingClientRect(),range=document.createRange();
   range.selectNodeContents(el);
   return {
    cellOverflow:Math.max(0,td.scrollWidth-td.clientWidth-1),
    buttonOverflow:Math.max(0,el.scrollWidth-el.clientWidth-1),
    textOutside:[...range.getClientRects()].filter(r=>r.width>0&&(r.left<box.left-1||r.right>box.right+1)).map(r=>[r.left-box.left,r.right-box.right]),
    overlap:[...el.querySelectorAll('.ss-addon-head')].filter(head=>head.getBoundingClientRect().bottom>head.nextElementSibling.getBoundingClientRect().top+1).length,
   };
  });
  assert.deepEqual(layout,{cellOverflow:0,buttonOverflow:0,textOutside:[],overlap:0},'行情与海报文案分行且都在本列内');
 }
}
const readSource=async(id,shop='intel')=>{
 const response=await fetch(api.url+'/api/v1/operations/catalog/shared-sources/'+id+'?shop_id='+shop,{headers});
 assert.equal(response.status,200);
 return (await response.json()).data.document;
};
async function verifyNameAndDependencies(){
 await api.db.exec(`
  UPDATE workbench_sources.aliases a SET fields=a.fields||jsonb_build_object('name',
   CASE WHEN a.shop_id='gigabyte' THEN '技嘉独享旧名' ELSE e.fields->>'name' END)
   FROM workbench_sources.entries e WHERE a.entry_id=e.id AND e.id='9900011' AND a.shop_id IN ('gigabyte','jonsbo');
  SELECT workbench_sources.project('9900011',ARRAY['gigabyte','jonsbo'],now());
  UPDATE intel_live.parts p SET name=s.name,attrs=(p.attrs-'displayName')||jsonb_build_object(
   'sourceFollow',jsonb_build_object('sourceId',p.source_id,'name',jsonb_build_object('mode','follow','value',s.name,'sourceValue',s.name)))
  FROM intel_live.sources s WHERE s.source_id=p.source_id AND p.configuration_id='fixture-overlap' AND p.part_kind='display';
 `);
 const context=await browser.newContext({viewport:{width:1540,height:940}}),page=await context.newPage(),configWrites=[];
 try{
  const frame=await settings(page,{configWrites}),sheet=await openSheet(frame);
  const target=row(sheet,'9900011'),prompt=frame.locator('#modal-save-prompt'),review=frame.locator('#dialog');
  const sourceStatus=sheet.locator('[data-sheet-message]');
  await button(sheet,'stores').click();
  const gigabyte=target.getByRole('textbox',{name:'技嘉展示名称'});
  assert.equal(await gigabyte.inputValue(),'技嘉独享旧名');
  await gigabyte.fill('技嘉独享新名');await gigabyte.press('Enter');
  assert.equal(await gigabyte.inputValue(),'技嘉独享新名');
  await button(sheet,'common').click();
  const shared=target.getByRole('textbox',{name:'三店共用展示名称'});
  await shared.fill('三店共用新显卡');await shared.press('Enter');
  assert.match(await target.locator('[data-sheet-name-protection]').innerText(),/独享名称继续生效/);
  await button(sheet,'save').click();
  await sourceStatus.getByText(/已保存 1 条/).waitFor();
  const gpu=await readSource('9900011');
  assert.equal(gpu.stores.gigabyte[0].fields.name,'技嘉独享新名');
  assert.equal(Object.hasOwn(gpu.stores.jonsbo[0].fields,'name'),false);
  assert.equal((await api.db.query("SELECT name FROM jonsbo_live.sources WHERE goodsid='9900011'")).rows[0].name,'三店共用新显卡');

  const renameCpu=async value=>{
   await button(sheet,'stores').click();
   const input=row(sheet,'100001').getByRole('textbox',{name:'英特尔展示名称'});
   await input.fill(value);await input.press('Enter');
   await button(sheet,'save').click();
   await prompt.getByText('是否立即更新本店配置的展示名称？',{exact:true}).waitFor();
   assert.equal(await prompt.locator('#prompt-follow-cnt').innerText(),'1 套');
   await prompt.locator('#btn-defer-update').click();
   await sourceStatus.getByText(/已保存 1 条/).waitFor();
  };
  const bumpVersions=()=>api.db.exec(`
   UPDATE intel_live.sources SET version=version+1 WHERE source_id='fixture-local';
   UPDATE intel_live.costs SET version=version+1 WHERE goodsid='100001';
   UPDATE intel_live.intel_cost_overrides SET version=version+1 WHERE goodsid='100001';
  `);
  const expectSavedName=async name=>assert.equal((await api.db.query(
   "SELECT name FROM intel_live.parts WHERE configuration_id='fixture-overlap' AND part_kind='display'"
  )).rows[0].name,name);
  const selectName=async(value,sourceSheet=sheet,dialog=review)=>{
   await button(sourceSheet,'differences').click();
   await dialog.locator('[data-diff-tab=follow]').click();
   const group=dialog.locator('[data-source-description-group]').filter({hasText:value});
   await group.locator('[data-source-select-group]').check();
   await dialog.locator('[data-review-export]').uncheck();
  };
  const newName='依赖测试新展示名称';
  await renameCpu(newName);
  await bumpVersions();
  await selectName(newName);
  // 预览确认后发生版本冲突必须拦截旧方案。刷新预览并重新选择后再断言新依赖。
  await bumpVersions();
  await review.locator('#source-apply').click();
  const resultMessage=review.locator('[data-source-sync-message]');
  await resultMessage.filter({hasText:/已更新 1 套配置|资料已变化|成本已变化/}).waitFor();
  if(!(await resultMessage.innerText()).includes('已更新 1 套配置')){
   assert.match(await resultMessage.innerText(),/没有配置保存成功/);
   assert.equal(configWrites.length,1);
   assert.notEqual((await api.db.query("SELECT name FROM intel_live.parts WHERE configuration_id='fixture-overlap' AND part_kind='display'")).rows[0].name,newName);
   configWrites.length=0;
   await review.locator('[data-close]').click();await selectName(newName);
   await review.locator('#source-apply').click();
  }
  await resultMessage.filter({hasText:'已更新 1 套配置。'}).waitFor();
  await expectSavedName(newName);
  assert.equal(configWrites.length,1);
  const {rows:[versions]}=await api.db.query(`SELECT
   (SELECT version::text FROM intel_live.sources WHERE source_id='fixture-local') AS source,
   coalesce((SELECT version::text FROM intel_live.intel_cost_overrides WHERE goodsid='100001'),
    (SELECT version::text FROM intel_live.costs WHERE goodsid='100001')) AS cost`);
  assert.equal(configWrites[0].dependencies.sources['fixture-local'],versions.source);
  assert.equal(configWrites[0].dependencies.costs['100001'],versions.cost);
  await review.locator('[data-close]').click();
  await button(sheet,'back').click();

  const configuration=frame.locator('[data-id="fixture-overlap"]');
  if(!await configuration.isVisible())await frame.locator('[data-product-toggle="fixture-link"] .link-arrow').click();
  await configuration.click();
  // 同成员的第二个窗口先加载干净详情，再由第一个窗口写出实际 IndexedDB 草稿。
  const peer=await context.newPage(),peerFrame=await settings(peer,{configWrites});
  const peerConfig=peerFrame.locator('[data-id="fixture-overlap"]');
  if(!await peerConfig.isVisible())await peerFrame.locator('[data-product-toggle="fixture-link"] .link-arrow').click();
  await peerConfig.click();await peerFrame.locator('[data-continuous-config="fixture-overlap"] .ov-short-name:visible').waitFor();
  const nameInput=frame.locator('[data-continuous-config="fixture-overlap"] .ov-short-name:visible');
  await nameInput.fill('本机草稿保留');await nameInput.press('Tab');
  await nameInput.evaluate(()=>window.workbenchBeforeQuit());
  const getDraft=()=>frame.locator('body').evaluate(()=>new Promise((resolve,reject)=>{
   const request=indexedDB.open('diy-nas-drafts',1);
   request.onerror=()=>reject(request.error);
   request.onsuccess=()=>{
    const db=request.result;
    const read=db.transaction('drafts').objectStore('drafts').getAll();
    read.onerror=()=>{db.close();reject(read.error);};
    read.onsuccess=()=>{db.close();resolve(read.result.map(value=>JSON.parse(value)).find(row=>row.id==='fixture-overlap'));};
   };
  }));
  const before=await getDraft();
  assert.equal(before.document.shortName,'本机草稿保留');
  await openSheet(frame);
  const lastName='有草稿时应等待确认的名称';
  await renameCpu(lastName);
  await bumpVersions();await selectName(lastName);
  await review.locator('#source-apply').click();
  const error=review.locator('[data-source-sync-message]');
  await error.filter({hasText:/存在未保存的本地草稿/}).waitFor();
  assert.doesNotMatch(await error.innerText(),/UNSAVED_DRAFT|DEPENDENCY_CONFLICT/);
  assert.deepEqual(await getDraft(),before);
  const peerSheet=await openSheet(peerFrame),peerReview=peerFrame.locator('#dialog');
  await selectName(lastName,peerSheet,peerReview);
  await peerReview.locator('#source-apply').click();
  await peerReview.locator('[data-source-sync-message]').filter({hasText:/存在未保存的本地草稿/}).waitFor();
  assert.deepEqual(await getDraft(),before);
  await peer.close();
  assert.equal(configWrites.length,1,'有草稿的配置不得用于批量提交');
  await expectSavedName(newName);
 }finally{await context.close();}
}

try{
 // 实际桥接传 XLSX 字节，取消时从头到尾不触发浏览器下载。
 const exportPage=await browser.newPage({viewport:{width:1540,height:940}});
 const downloads=[],exports=[];let cancelExport=true;
 exportPage.on('download',download=>downloads.push(download));
 try{
  const exportFrame=await settings(exportPage,{saveExport:async payload=>{
   exports.push(payload);
   return cancelExport?{cancelled:true}:{ok:true,fileName:payload.defaultName,path:'C:/fixture/另存.xlsx'};
  }});
  const exportSheet=await openSheet(exportFrame);
  const exportButton=exportSheet.locator('[data-sheet-action=export]');
  await exportButton.click();
  await exportSheet.getByText('已取消输出源表格导出',{exact:true}).waitFor();
  assert.equal(downloads.length,0);
  const row=exportSheet.locator('tr[data-sheet-row]').filter({hasText:'9900012'}).first();
  await row.locator('[data-sheet-action=addons]').first().click();
  const draft=exportSheet.locator('.addon-choices-editor [data-choice-label]').first();
  await draft.fill('另存测试尚未应用的临时文案');
  await exportSheet.locator('[data-sheet-action=close-drawer]').filter({visible:true}).last().click();
  cancelExport=false;
  await exportButton.click();
  await exportFrame.locator('#toast').getByText(/C:\/fixture\/另存.xlsx/).waitFor();
  const workbook=Buffer.from(exports.at(-1).base64,'base64').toString('utf8');
  assert.match(workbook,/另存测试尚未应用的临时文案/);
  assert.match(workbook,/<dimension ref="A1:H\d+"\/>/);
  assert.match(workbook,/<autoFilter ref="A1:H\d+"\/>/);
  for(const header of ['加购配件ID','加购价格','加购ERP利润','加购核算利润'])assert.ok(workbook.includes(header),header);
  assert.equal(await exportSheet.locator('[data-sheet-action=resume-drawer]').isVisible(),true);
  assert.equal(downloads.length,0);
  verified.push('八列 XLSX 另存为桥接、取消、完整路径和未应用抽屉草稿');
 }finally{await exportPage.close();}
 const page=await browser.newPage({viewport:{width:1540,height:940}});
 const frame=await settings(page);
 const sheet=await openSheet(frame),filter=sheet.getByRole('searchbox',{name:'筛选已有输出源'});
 const badge=sheet.locator('[data-diff-badge]');
 await badge.filter({hasText:/^[1-9]\d*$/}).waitFor();
 const beforeReview=await badge.innerText();
 await button(sheet,'differences').click();
 const review=frame.locator('#dialog');
 await review.locator('[data-source-description-group]').first().waitFor();
 assert.equal(await review.locator('[data-count=all]').innerText(),beforeReview,'八天前未处理的差异在进店时即计入提醒');
 await review.locator('[data-close]').click();
 // 已删除区拥有自己的表头，这里核对当前显示的维护表。
 assert.equal(await sheet.locator('table:visible').getAttribute('data-view'),'common');
 assert.equal(await sheet.locator('table:visible thead th').count(),6);
 assert.equal(await sheet.locator('[data-category]').count()>13,true);
 assert.equal(await frame.locator('.workspace > .sidebar').isVisible(),false);
 assert.equal(await frame.locator('.reui-rail').isVisible(),true);
 assert.equal(await sheet.locator('[onclick]').count(),0);
 await sheet.locator('[data-category="显卡"]').first().click();
 assert.equal(await sheet.locator('[data-category="显卡"]').first().getAttribute('aria-pressed'),'true');
 assert.deepEqual(await sheet.locator('[data-sheet-filters] small').allTextContents(),['1','1','0','0','1','0','0','0','0','0']);
 await sheet.locator('[data-category="全部配件"]').click();
 await filter.fill('9900011');
 const target=row(sheet,'9900011');
 await target.waitFor();
 assert.equal(await sheet.locator('tr[data-sheet-row]').count(),1);
 const title=target.getByRole('textbox',{name:'三店共用展示名称'});
 const drawer=sheet.getByRole('complementary',{name:'编辑输出源'}),pane=drawer.locator('.ss-drawer-pane:visible');
 const original=await title.inputValue();
 assert.match(await target.locator('.ss-identity strong').innerText(),/测试显卡新 ERP/);
 assert.match(await button(target,'details').innerText(),/16GB 新规格/);
 assert.doesNotMatch(await target.innerText(),/历史 ERP 显卡|旧规格/);
 assert.equal(await target.getByRole('textbox',{name:'核算价'}).inputValue(),'');
 assert.equal(await button(target,'restore-all').isDisabled(),true,'欠缺共用核算价时应明确阻止恢复');
 assert.match(await target.innerText(),/先填写共用核算价/);
 assert.match(await target.locator('.ss-override-card[data-scope="intel"] span').getAttribute('title'),/¥1400/);
 assert.match(await target.locator('.ss-override-card[data-scope="jonsbo"]').innerText(),/¥1398/);
 await card(target,'intel').click();
 assert.equal(await pane.locator('[data-sheet-drawer-tax]').innerText(),'¥1400');
 assert.equal(await button(drawer,'drawer-restore-store').isDisabled(),true);
 await button(drawer,'drawer-promote-store').click();
 await button(drawer,'apply-drawer').click();
 assert.equal(await target.getByRole('textbox',{name:'核算价'}).inputValue(),'1400');
 await target.getByText('三店一致',{exact:true}).waitFor();
 await button(target,'reset-row').click();
 assert.equal(await target.getByRole('textbox',{name:'核算价'}).inputValue(),'');

 // 鼠标点同一行的旧差异卡片后，失焦刷新也不会吞掉打开抽屉的点击。
 const tax=target.getByRole('textbox',{name:'核算价'});
 const price=id=>sheet.locator('[data-price-filter="'+id+'"]');
 const priceCounts=()=>sheet.locator('[data-price-filter] small').allTextContents();
 assert.deepEqual(await priceCounts(),['1','0','0']);
 await tax.fill('215.50');await tax.press('Enter');
 assert.equal(await target.locator('.ss-tax.is-low small').innerText(),'↓ 低于 -¥2.50');
 await price('low').click();await quick(sheet,'tax-low').click();
 assert.deepEqual(await priceCounts(),['1','0','1']);
 assert.equal(await target.count(),1);
 // 仍在同一行编辑；改价后立即退出低价交集，两个筛选独立保留。
 await tax.fill('219');await tax.press('Enter');
 assert.equal(await target.count(),0);
 await price('all').click();await quick(sheet,'tax-high').click();await price('high').click();
 assert.equal(await target.locator('.ss-tax.is-high small').innerText(),'↑ 高于 +¥1');
 assert.deepEqual(await priceCounts(),['1','1','0']);
 await quick(sheet,'active').click();await price('all').click();
 const rowNode=await target.elementHandle();
 await tax.fill('218');await tax.press('Enter');
 assert.equal(await target.locator('.ss-tax.is-equal small').innerText(),'= 持平');
 assert.equal(await rowNode.evaluate(el=>el.isConnected),true);
 await button(target,'reset-row').click();
 await tax.fill('1400');
 await card(target,'intel').click();
 await drawer.getByRole('heading',{name:'升级项与单店覆盖'}).waitFor();
 await button(drawer,'close-drawer').click();
 assert.equal(await target.locator('.ss-override-card').count(),2);
 assert.doesNotMatch(await target.innerText(),/先填写共用核算价/);
 await button(target,'restore-all').click();
 await target.getByText('三店一致',{exact:true}).waitFor();
 assert.equal(await rowNode.evaluate(element=>element.isConnected),true);
 assert.equal(await button(target,'restore-all').count(),0);
 assert.doesNotMatch(await target.innerText(),/先填写共用核算价/);
 assert.deepEqual(await sheet.locator('[data-sheet-filters] small').allTextContents(),['1','0','0','0','0','0','1','0','1','0']);
 await button(target,'reset-row').click();
 await button(sheet,'stores').click();
 assert.equal(await target.locator('.ss-store-cell.is-override').count(),2);
 await tax.fill('1400');await tax.press('Enter');
 assert.equal(await target.locator('.ss-store-cell.is-override').count(),2);
 assert.equal(await target.locator('.ss-override-tag').count(),2);
 const intelCell=target.locator('.ss-store-cell').first();
 assert.equal(await intelCell.locator('.ss-name-scopes').isVisible(),false);
 assert.equal(await intelCell.locator('.ss-tax-chip').innerText(),'¥1400 (+¥1182)');
 await intelCell.locator('.ss-tax-chip').click();
 assert.equal(await pane.locator('[data-sheet-drawer-tax]').innerText(),'¥1400');
 await button(drawer,'close-drawer').click();
 await intelCell.locator('textarea').focus();
 assert.equal(await intelCell.locator('.ss-name-scopes').isVisible(),true);
 assert.equal(await intelCell.locator('.ss-ov-head').isVisible(),false);
 await tax.focus();
 await button(intelCell,'restore-store').click();
 assert.deepEqual(await sheet.locator('[data-store-count]').allTextContents(),['全部共用','全部共用','独享 1']);
 await button(target,'restore-all').click();
 assert.equal(await target.locator('.ss-store-cell.is-override').count(),0);
 assert.deepEqual(await sheet.locator('[data-store-count]').allTextContents(),['全部共用','全部共用','全部共用']);
 await button(target,'reset-row').click();
 const storeRestore=button(intelCell,'restore-store');
 assert.equal(await storeRestore.isDisabled(),true);
 assert.match(await storeRestore.getAttribute('title'),/先填写共用核算价/);
 await tax.fill('217.99');
 assert.equal(await storeRestore.isEnabled(),true);
 await storeRestore.click();
 assert.equal(await target.locator('.ss-tax.is-low small').innerText(),'↓ 低于 -¥0.01');
 assert.deepEqual(await sheet.locator('[data-store-count]').allTextContents(),['全部共用','全部共用','独享 1']);
 assert.deepEqual(await button(target,'restore-name').allTextContents(),['恢复共用名','恢复共用名','恢复共用名']);
 await button(target,'reset-row').click();
 await button(sheet,'common').click();

 await quick(sheet,'different').click();
 await tax.fill('abc');
 assert.equal(await button(target,'restore-all').isDisabled(),true);
 await tax.fill('1400');
 assert.equal(await button(target,'restore-all').isEnabled(),true);
 assert.equal(await tax.evaluate(el=>el===document.activeElement),true);
 assert.match(await card(target,'jonsbo').innerText(),/¥1398/);
 await button(target,'restore-all').click();
 await target.waitFor({state:'detached'});
 assert.equal(await count(sheet,'different'),'0');
 await quick(sheet,'pending').click();
 await button(target,'reset-row').click();
 await target.waitFor({state:'detached'});
 assert.equal(await count(sheet,'pending'),'0');
 await quick(sheet,'active').click();
 await target.waitFor();
 verified.push('独享核算价预览及提升，失焦和回车单行更新，筛选计数同步');

 await filter.fill('');
 const cpu=row(sheet,'100001'),cpuName=cpu.getByRole('textbox',{name:'三店共用展示名称'});
 await card(cpu,'intel').click();
 assert.equal(await drawer.locator('.ss-store-override:visible [data-sheet-action=drawer-restore-store]').isDisabled(),true);
 assert.match(await drawer.locator('.ss-store-override:visible [data-restore-hint]').innerText(),/先填写共用显示名称/);
 assert.equal(await pane.locator('[data-sheet-drawer-name]').inputValue(),'英特尔独享 CPU');
 await drawer.locator('.ss-store-override:visible [data-sheet-action=drawer-promote-store]').click();
 await drawer.locator('[data-sheet-action="close-drawer"]').click();
 const resume=button(sheet,'resume-drawer');
 await resume.waitFor();
 assert.match(await resume.getAttribute('title'),/100001/);
 await button(target,'details').click();
 assert.equal(await drawer.isVisible(),false);
 await resume.click();
 await button(drawer,'apply-drawer').click();
 assert.equal(await cpuName.inputValue(),'英特尔独享 CPU');
 await cpu.getByText('三店一致',{exact:true}).waitFor();
 const otherBeforeReset=await target.elementHandle();
 await button(cpu,'reset-row').click();
 assert.equal(await otherBeforeReset.evaluate(element=>element.isConnected),true);
 assert.equal(await button(cpu,'restore-all').isDisabled(),true);
 assert.equal(await button(cpu,'restore-store').isDisabled(),true);
 await cpuName.fill('三店 CPU 共用名称');
 assert.equal(await button(cpu,'restore-all').isEnabled(),true);
 assert.equal(await button(cpu,'restore-store').isEnabled(),true);
 assert.match(await cpu.locator('[data-sheet-name-protection]').innerText(),/独享名称继续生效/);
 await cpuName.press('Enter');
 await card(cpu,'intel').click();
 assert.equal(await drawer.locator('.ss-store-override:visible [data-sheet-action=drawer-restore-store]').isEnabled(),true);
 await drawer.locator('.ss-store-override:visible [data-sheet-action=drawer-restore-store]').click();
 assert.equal(await pane.locator('[data-sheet-drawer-name]').inputValue(),'三店 CPU 共用名称');
 assert.match(await drawer.locator('.ss-store-override:visible [data-restore-hint]').innerText(),/待恢复共用/);
 await button(drawer,'apply-drawer').click();
 await cpu.getByText('三店一致',{exact:true}).waitFor();
 await button(cpu,'reset-row').click();
 verified.push('空共用名保护独享名称，草稿共用名称可恢复，关闭抽屉后显式返回');

 const details=row(sheet,'9900012');
 assert.match(await card(details,'intel').innerText(),/配件颜色 白/);
 await card(details,'intel').click();
 await drawer.getByRole('heading',{name:'基础信息'}).waitFor();
 await drawer.getByRole('tab',{name:/英特尔/}).waitFor();
 assert.equal(await drawer.getByRole('tab',{name:/英特尔/}).getAttribute('aria-selected'),'true');
 assert.equal(await pane.locator('#source-hardware-color').inputValue(),'白');
 await button(pane,'drawer-restore-details').click();
 assert.equal(await pane.locator('#source-hardware-color').inputValue(),'黑');
 await button(drawer,'apply-drawer').click();
 await details.getByText('三店一致',{exact:true}).waitFor();
 await button(sheet,'save').click();
 await sheet.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 assert.equal(Object.hasOwn((await readSource('9900012')).stores.intel[0].fields,'hardwareOverrides.color'),false);
 verified.push('只有基础信息独享时打开该店的基础信息，恢复并回读');

 // 新增草稿行还原时只移除自己和空分类标题。
 assert.equal(await button(sheet,'special').count(),0);
 await button(sheet,'add-part').click();
 const specialForm=frame.locator('#dialog .ss-add-part');
 await specialForm.locator('[data-mode=special]').click();
 assert.equal(await specialForm.locator('#ss-part-id').isVisible(),false);
 assert.equal(await specialForm.locator('#ss-part-tax').isVisible(),false);
 assert.equal(await specialForm.locator('.ss-add-specs').isVisible(),false);
 await specialForm.locator('#ss-part-name').fill('无货号测试配件');
 await specialForm.locator('[data-mode=normal]').click();
 assert.equal(await specialForm.locator('#ss-part-name').inputValue(),'');
 await specialForm.locator('[data-mode=special]').click();
 assert.equal(await specialForm.locator('#ss-part-name').inputValue(),'无货号测试配件');
 await specialForm.locator('[data-add]').click();
 await sheet.locator('button[data-sheet-action="category"][data-category="全部配件"]').click();
 const newSpecial=sheet.locator('tr[data-sheet-row].is-marked.is-pending');
 const remaining=await target.elementHandle();
 await button(newSpecial,'reset-row').click();
 assert.equal(await remaining.evaluate(el=>el.isConnected),true);
 assert.equal(await newSpecial.count(),0);
 assert.equal(await sheet.locator('[data-sheet-group="特殊配件"]').count(),0);
 assert.equal(await count(sheet,'pending'),'0');

 await filter.fill('9900011');
 await title.fill('按 Escape 取消');await title.press('Escape');assert.equal(await title.inputValue(),original);
 await title.fill('合成工作表共用显卡');await title.press('Enter');
 await tax.fill('252.5');await tax.press('Enter');
 assert.match(await sheet.locator('[data-sheet-pending]').innerText(),/1 条待保存/);
 await button(sheet,'back').click();await sheet.waitFor({state:'visible'});
 assert.match(await sheet.locator('[data-sheet-message]').innerText(),/保存全部/);
 await sheet.locator('#source-sheet-shop').selectOption('gigabyte');
 assert.equal(await sheet.locator('#source-sheet-shop').inputValue(),'intel');
 const quit=await sheet.evaluate(()=>window.workbenchBeforeQuit().then(()=>null,error=>error.message));
 assert.match(quit,/工作表的未保存/);
 await frame.locator('#price-profit-open').evaluate(element=>element.click());
 assert.equal(await frame.locator('#price-profit-page').isVisible(),false);
 await button(sheet,'audit').click();
 await frame.locator('.addon-audit').waitFor();
 await frame.getByRole('button',{name:'返回输出源维护'}).click();
 assert.match(await sheet.locator('[data-sheet-pending]').innerText(),/1 条待保存/);
 await button(sheet,'differences').click();
 await frame.locator('#dialog [data-diff-tab="all"]').waitFor();
 await frame.locator('#dialog [data-close]').click();
 assert.equal(await title.inputValue(),'合成工作表共用显卡');
 verified.push('全屏、分类、行内编辑、未保存拦截、子弹窗保留草稿');

 await button(target,'addons').click();
 await drawer.getByRole('tab',{name:/技嘉/}).click();
 await pane.locator('[data-sheet-drawer-name]').fill('技嘉合成独享展示');
 await drawer.getByRole('tab',{name:'三店共用',exact:true}).click();
 await pane.locator('[data-choice-add]').click();
 const choice=pane.locator('[data-choice]').last(),lookup=choice.locator('[data-product-query]');
 await lookup.fill('100001');
 await lookup.press('Enter');
 await choice.locator('[data-product-picked]').getByText(/100001/).waitFor();
 await choice.locator('[data-product-reselect]').click();
 await lookup.fill('9900012');
 await lookup.press('Escape');
 await choice.locator('[data-product-picked]').getByText(/100001/).waitFor();
 await choice.locator('[data-choice-price]').fill('88');
 await choice.locator('[data-choice-label]').fill('合成升级文案 VeryLongUpgradeModelNumber1234567890VeryLongUpgradeModelNumber1234567890');
 await verifyAddonChoices({page,drawer,pane});
 await drawer.getByRole('tab',{name:/技嘉/}).click();
 assert.equal(await pane.locator('[data-sheet-drawer-name]').inputValue(),'技嘉合成独享展示');
 await button(drawer,'apply-drawer').click();await drawer.waitFor({state:'hidden'});
 await button(sheet,'stores').click();
 assert.equal(await sheet.locator('table:visible thead th').count(),6);
 assert.equal(await target.getByRole('textbox',{name:'技嘉展示名称'}).inputValue(),'技嘉合成独享展示');
 await button(sheet,'common').click();
 await button(sheet,'save').click();
 await sheet.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 const saved=await readSource('9900011');
 assert.equal(saved.common.tax,252.5);
 assert.equal(saved.stores.intel[0].fields.tax,1400);
 assert.equal(saved.stores.jonsbo[0].fields.tax,1398);
 assert.equal(saved.common.name,'合成工作表共用显卡');
 assert.equal(saved.stores.gigabyte[0].fields.name,'技嘉合成独享展示');
 assert.equal(saved.common.addon.addonChoices.at(-1).goodsId,'100001');
 // 用真实多行升级文案及连续型号检查按钮、文本行和单元格边界。
 for(const size of [{width:1180,height:760},{width:1280,height:720}]){
  await page.setViewportSize(size);
  for(const selector of ['.ss-upgrades','[data-sheet-action="details"]']){
   const bounds=await target.locator(selector).evaluate(button=>{
    const cell=button.closest('td'),box=cell.getBoundingClientRect();
    const range=document.createRange();range.selectNodeContents(button);
    const lines=[...range.getClientRects()].filter(rect=>rect.width);
    return {fits:button.scrollWidth<=button.clientWidth+1&&cell.scrollWidth<=cell.clientWidth+1,
     wrapped:new Set(lines.map(rect=>Math.round(rect.top))).size>1,
     inside:lines.every(rect=>rect.left>=box.left-1&&rect.right<=box.right+1)};
   });
   assert.deepEqual(bounds,{fits:true,wrapped:true,inside:true},selector+' @ '+size.width);
  }
  assert.equal(await sheet.locator('.ss-grid').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
 }
 await page.setViewportSize({width:1540,height:940});
 await filter.fill('');
 await sheet.locator('button[data-sheet-action="category"][data-category="全部配件"]').click();
 const otherRow=await row(sheet,'100001').elementHandle();
 await button(target,'restore-all').click();
 assert.equal(await otherRow.evaluate(element=>element.isConnected),true,'恢复一行时其余行应留在表格中');
 await sheet.locator('[data-sheet-message]').getByText(/已加入恢复共用草稿/).waitFor();
 assert.equal((await readSource('9900011')).stores.gigabyte[0].fields.name,'技嘉合成独享展示');
 await button(sheet,'save').click();
 await sheet.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 const unified=await readSource('9900011');
 assert.equal(Object.hasOwn(unified.stores.gigabyte[0].fields,'name'),false);
 assert.equal(unified.common.tax,252.5);
 for(const shop of ['intel','gigabyte','jonsbo'])assert.ok(unified.stores[shop].every(alias=>!Object.hasOwn(alias.fields,'tax')));
 verified.push('缺失共用价明确提示，有效恢复仅更新本行并在保存后生效');
 verified.push('抽屉各范围草稿、目标搜索、三店并排、实际共用保存');

// 新增普通配件在草稿中即可查重；只有明确保存才出现在隔离库。
 const form=frame.locator('#dialog .ss-add-part');
 const begin=async goodsId=>{await button(sheet,'add-part').click();await form.locator('#ss-part-id').fill(goodsId);};
 await begin('9900011');
 await form.getByText('该货号已存在输出源').waitFor();
 assert.equal(await form.locator('[data-add]').isDisabled(),true);
 await form.locator('[data-locate]').click();
 assert.equal(await target.evaluate(el=>el.classList.contains('is-marked')),true);
 // 同货号重查保留人工名称与核算价；换了货号必须使用新商品的资料。
 // 真实主题曾覆盖 hidden，必须在反馈条可见时核对按钮的计算样式。
 await begin(excluded.goodsId);
 await form.locator('[data-lookup]').click();
 await form.locator('.ss-part-feedback').waitFor();
 assert.equal(await form.locator('[data-locate]').isVisible(),false);
 await form.locator('#ss-part-id').fill(cpuPart.goodsId);
 await form.locator('[data-lookup]').click();await form.getByText('已查到 ERP 商品。').waitFor();
 await form.locator('#ss-part-name').fill('旧 CPU 专属名称');await form.locator('#ss-part-tax').fill('540');
 await form.locator('[data-lookup]').click();await form.getByText('已查到 ERP 商品。').waitFor();
 assert.equal(await form.locator('#ss-part-name').inputValue(),'旧 CPU 专属名称');
 assert.equal(await form.locator('#ss-part-tax').inputValue(),'540');
 assert.equal(await form.locator('[data-tax-mode]').innerText(),'手改价');
 await form.locator('[data-reset-tax]').click();
 assert.equal(await form.locator('#ss-part-tax').inputValue(),'1401.41');
 assert.equal(await form.locator('[data-tax-mode]').innerText(),'默认·取ERP');
 await form.locator('#ss-part-id').fill(formPart.goodsId);
 assert.equal(await form.locator('[data-add]').isDisabled(),true);
 await form.locator('[data-lookup]').click();await form.getByText('固态硬盘 → 归类：硬盘').waitFor();
 assert.equal(await form.locator('#ss-part-name').inputValue(),'表单测试 SSD');
 await form.getByText('已查到 ERP 商品。').waitFor();
 assert.equal(await form.locator('#ss-part-tax').inputValue(),'289.5');
 assert.equal(await form.locator('[data-tax-mode]').innerText(),'默认·成本表');
 assert.match(await form.locator('[data-delta]').innerText(),/低于ERP/);
 assert.match(await form.locator('.ss-part-preview').innerText(),/现货 0\s*待入 4/);
 await form.locator('#ss-part-name').fill('定制展示 SSD');
 await form.locator('[data-lookup]').click();await form.getByText('已查到 ERP 商品。').waitFor();
 assert.equal(await form.locator('#ss-part-name').inputValue(),'定制展示 SSD');
 await form.locator('[data-add]').click();
 await row(sheet,formPart.goodsId).getByText('新增 · 待保存').waitFor();
 await begin(formPart.goodsId);
 await form.getByText('该货号已存在输出源').waitFor();await form.locator('[data-locate]').click();
 // 真实联想入口带回货号、SKU 与行情；检查两栏对齐及建源后转到正确配件的抽屉。
 await begin('酷睿 i5');
 assert.equal(await form.getByText('快捷示例：').count(),0,'正式建源入口只接受实际查询或手填');
 await form.locator('#ss-add-results [role=option]').filter({hasText:cpuPart.goodsId}).click();
 await form.getByText('已查到 ERP 商品。').waitFor();
 assert.equal(await form.locator('#ss-part-id').inputValue(),cpuPart.goodsId);
 await form.locator('#source-hardware-cpu').fill('14600KF 自定');
 await form.locator('[data-open-addons]').check();
 await page.setViewportSize({width:1360,height:900});
 const [nameBox,taxBox]=await Promise.all(['#ss-part-name','#ss-part-tax'].map(sel=>form.locator(sel).boundingBox()));
 assert.equal(nameBox.y,taxBox.y);assert.equal(nameBox.height,taxBox.height);
 assert.ok(Math.abs(taxBox.width-220)<1);
 assert.equal(await form.locator('button[data-mode=normal]').evaluate(b=>getComputedStyle(b).backgroundColor),'rgb(255, 250, 0)');
 assert.ok(await form.evaluate(el=>Math.abs(el.closest('dialog').getBoundingClientRect().bottom-el.querySelector('footer').getBoundingClientRect().bottom)<3));
 if(process.env.SOURCE_SHEET_REDESIGN_CAPTURE)await page.screenshot({path:join(process.env.SOURCE_SHEET_REDESIGN_CAPTURE,'add.png')});
 await form.locator('[data-add]').click();
 await sheet.locator('.ss-drawer').getByText('#'+cpuPart.goodsId,{exact:true}).waitFor();
 await button(sheet.locator('.ss-drawer'),'discard-drawer').click();
 const gpuId='9900938',memoryId='9900939';
 for(const [goodsId,kind,display] of [[gpuId,'显卡','定制 RTX 5070 显卡'],[memoryId,'内存','定制 DDR5 内存']]){
  await begin(goodsId);await form.locator('[data-category]').selectOption(kind);
  await form.locator('#ss-part-name').fill(display);
  if(kind==='显卡'){await form.locator('#source-hardware-gpu').fill('5070 OC');await form.locator('[data-capacity=vramGb]').fill('12');}
  else await form.locator('[data-capacity=memoryGb]').fill('32');
  await form.locator('#source-hardware-color').selectOption('白');
  await form.locator('[data-add]').click();await row(sheet,goodsId).getByText('新增 · 待保存').waitFor();
 }
 // 手填名称和价格直接加入，必须按货号补查，手改价不被 ERP 价覆盖。
 await begin(direct.goodsId);
 await form.locator('#ss-part-name').fill('手工硬盘展示名');
 await form.locator('#ss-part-tax').fill('600');
 await form.locator('[data-add]').click();
 await row(sheet,direct.goodsId).getByText('新增 · 待保存').waitFor();
 assert.match(await row(sheet,direct.goodsId).innerText(),/ERP ¥630\.00.*550/);
 const manualId='9900935';
 await begin(manualId);
 await form.locator('[data-lookup]').click();await form.getByText(/未查到 ERP 商品/).waitFor();
 await form.locator('#ss-part-name').fill('手填风扇（白色）');await form.locator('#ss-part-tax').fill('-1');
 assert.equal(await form.locator('[data-add]').isDisabled(),true);
 await form.locator('#ss-part-tax').fill('18.15');
 assert.equal(await form.locator('[data-tax-mode]').innerText(),'手改价');
 await form.locator('[data-add]').click();
 await row(sheet,manualId).getByText('新增 · 待保存').waitFor();
 assert.equal((await api.db.query("SELECT count(*)::int n FROM workbench_sources.entries WHERE id=ANY($1)",[[manualId,formPart.goodsId]])).rows[0].n,0);
 await button(sheet,'save').click();await sheet.locator('[data-sheet-message]').getByText(/已保存 6 条/).waitFor();
 assert.equal((await readSource(cpuPart.goodsId)).common['hardwareOverrides.cpuName'],'14600KF 自定');
 const savedGpu=(await readSource(gpuId)).common;
 assert.equal(savedGpu['capacityOverrides.vramGb'],12);assert.equal(savedGpu['hardwareOverrides.gpuName'],'5070 OC');
 assert.equal((await readSource(memoryId)).common['capacityOverrides.memoryGb'],32);
 const savedSsd=(await readSource(formPart.goodsId)).common;
 assert.equal(savedSsd.name,'定制展示 SSD');assert.equal(savedSsd.tax,289.5);
 const initialCosts=new Map((await api.db.query('SELECT goodsid,document FROM intel_live.intel_cost_overrides WHERE goodsid=ANY($1)',[
  [formPart.goodsId,cpuPart.goodsId,manualId,gpuId,direct.goodsId],
 ])).rows.map(({goodsid,document})=>[goodsid,document]));
 // 表单查询和联想入口在保存重载后仍可直接读取 ERP 成本和两列库存。
 assert.equal(initialCosts.get(direct.goodsId).tax,600);
 assert.equal(initialCosts.get(direct.goodsId).nasManualTax,true);
 assert.equal((await readSource(direct.goodsId)).common.name,'手工硬盘展示名');
 for(const part of [formPart,cpuPart,direct]){
  const cost=initialCosts.get(part.goodsId);
  assert.deepEqual([cost.erp,cost.stockAvailable,cost.stockIncomingAvailable,cost.sku],[part.erp,part.stockAvailable,part.stockIncomingAvailable,part.sku]);
  const search=sheet.getByRole('combobox',{name:'ERP 搜索配件'});
  await search.fill(part.goodsId);await search.press('Enter');
  assert.match(await row(sheet,part.goodsId).innerText(),new RegExp('ERP ¥'+part.erp.toFixed(2)));
 }
 assert.deepEqual([initialCosts.get(formPart.goodsId).nasManualTax,initialCosts.get(formPart.goodsId).nasProvisionalTax],[false,undefined]);
 assert.deepEqual([initialCosts.get(cpuPart.goodsId).nasManualTax,initialCosts.get(cpuPart.goodsId).nasProvisionalTax],[false,true]);
 assert.deepEqual([initialCosts.get(manualId).tax,initialCosts.get(manualId).nasManualTax],[18.15,true]);
 assert.deepEqual([initialCosts.get(gpuId).tax,initialCosts.get(gpuId).nasManualTax],[null,false]);
 const manual=await readSource(manualId);assert.equal(manual.common.name,'手填风扇（白色）');assert.equal(manual.common.tax,18.15);
 verified.push('普通配件表单查重定位、ERP 回填并保留人工名称、未命中手填和三店草稿保存');

 const erp=sheet.getByRole('combobox',{name:'ERP 搜索配件'});
 await erp.fill('9900011');await erp.press('Enter');
 assert.equal(await target.evaluate(el=>el.classList.contains('is-marked')),true);
 await erp.fill('NVMe');
 const candidate=sheet.getByRole('option').filter({hasText:product.goodsId});
 await candidate.waitFor();
 assert.equal(await sheet.getByRole('option').filter({hasText:excluded.goodsId}).count(),0);
 await candidate.click();
 const added=row(sheet,product.goodsId);await added.waitFor();
 await added.getByText('新增 · 待保存').waitFor();
 const quickTax=added.getByRole('textbox',{name:'核算价'});
 assert.equal(await quickTax.inputValue(),'458');
 await quickTax.fill('462');await quickTax.press('Enter');
 assert.equal(await added.getByRole('textbox',{name:'三店共用展示名称'}).inputValue(),'WD 合成 NVMe SSD');
 assert.match(await added.innerText(),/ERP ¥458\.00.*缺货.*待入 4/);
 await button(sheet,'save').click();
 await sheet.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 const created=await readSource(product.goodsId);
 assert.deepEqual(Object.keys(created.stores).sort(),['gigabyte','intel','jonsbo']);
 assert.equal(created.common.tax,462);
 const {rows:[quickCost]}=await api.db.query('SELECT document FROM intel_live.intel_cost_overrides WHERE goodsid=$1',[product.goodsId]);
 assert.match(await added.innerText(),/ERP ¥458\.00.*缺货.*待入 4/);
 assert.deepEqual([quickCost.document.nasManualTax,quickCost.document.nasProvisionalTax],[true,undefined]);
 for(const shop of ['intel','gigabyte','jonsbo']){
  const source=await api.db.query(`SELECT attrs->>'erpCategory' AS category FROM ${shop}_live.sources WHERE goodsid=$1`,[product.goodsId]);
  assert.equal(source.rows[0].category,product.erpCategory);
 }
 await button(sheet,'details').first().click();
 await drawer.getByRole('heading',{name:'基础信息'}).waitFor();
 assert.equal(await drawer.evaluate(el=>el.scrollWidth<=el.clientWidth+2),true);
 await page.keyboard.press('Escape');
 await drawer.waitFor({state:'hidden'});
 await sheet.locator('[data-category="全部配件"]').click();
 const theme=frame.locator('#workbench-theme-toggle');
 await page.setViewportSize({width:1180,height:760});
 await checkAddonTags(sheet,false,1);
 await button(sheet,'stores').click();
 await checkAddonTags(sheet,false,3);
 await button(sheet,'common').click();
 await theme.click();
 await checkAddonTags(sheet,true,1);
 assert.equal(await sheet.evaluate(el=>getComputedStyle(el).colorScheme),'dark');
 assert.equal(await sheet.evaluate(el=>getComputedStyle(el).getPropertyValue('--ss-focus').trim()),'#fffa00');
 assert.equal(await sheet.locator('th[scope="col"]').first().evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(38, 38, 38)');
 const darkCard=card(cpu,'intel');
 assert.match(await darkCard.evaluate(el=>getComputedStyle(el).backgroundImage),/linear-gradient/);
 assert.equal(await darkCard.evaluate(el=>getComputedStyle(el).borderLeftWidth),'3px');
 assert.equal(await darkCard.locator('strong').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(255, 250, 0)');
 assert.equal(await darkCard.locator('span').evaluate(el=>getComputedStyle(el).webkitLineClamp),'2');
 await button(sheet,'stores').click();
 const storeCell=cpu.locator('.ss-store-cell.is-override');
 await checkAddonTags(sheet,true,3);
 assert.equal(await storeCell.evaluate(el=>getComputedStyle(el).borderLeftWidth),'3px');
 assert.equal(await storeCell.locator('.ss-override-tag').evaluate(el=>getComputedStyle(el).color),'rgb(22, 22, 22)');
 await button(sheet,'common').click();
 await page.setViewportSize({width:1540,height:940});
 assert.equal(await sheet.locator('#source-sheet-erp').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(42, 42, 42)');
 assert.equal(await sheet.locator('#source-sheet-title').evaluate(el=>getComputedStyle(el).color),'rgb(237, 237, 237)');
 assert.equal(await button(sheet,'common').evaluate(el=>getComputedStyle(el).color),'rgb(255, 250, 0)');
 if(process.env.SOURCE_SHEET_CAPTURE)await page.screenshot({path:join(process.env.SOURCE_SHEET_CAPTURE,'source-sheet-dark.png')});
 await theme.click();
 assert.notEqual(await sheet.evaluate(el=>getComputedStyle(el).colorScheme),'dark');
 if(process.env.SOURCE_SHEET_CAPTURE)await page.screenshot({path:join(process.env.SOURCE_SHEET_CAPTURE,'source-sheet-light.png')});
 verified.push('ERP 定位、星号筛除、三店新品、基础信息及深浅色');
 const newName=added.getByRole('textbox',{name:'三店共用展示名称'});
 await newName.fill('并发期间保留这条草稿');await newName.press('Enter');
 await api.db.exec("UPDATE workbench_sources.entries SET version=version+1 WHERE id='9900931'");
 await button(sheet,'save').click();
 await sheet.locator('[data-sheet-message]').getByText(/保存未完成，草稿已保留/).waitFor();
 assert.equal(await newName.inputValue(),'并发期间保留这条草稿');
 assert.equal((await readSource(product.goodsId)).common.name,'WD 合成 NVMe SSD');
 await button(sheet,'discard').click();
 await button(sheet,'back').click();
 assert.equal(await sheet.isVisible(),false);
 const configuration=frame.locator('[data-id="fixture-overlap"]');
 if(!await configuration.isVisible())await frame.locator('[data-product-toggle="fixture-link"] .link-arrow').click();
 await configuration.click();
 await frame.locator('#continuous-workbench .ov-edit-source').first().click();
 await frame.locator('#dialog.source-quick-dialog').waitFor();
 assert.equal(await frame.locator('#dialog-title').innerText(),'修改输出源');
 assert.equal(await sheet.isVisible(),false);
 await verifyQuickSource({page,frame,readSource});
 verified.push('冲突保留草稿，配置总表快捷修改、放弃与保存');
 await page.close();

 // 另开验证页，隔离检查共同更名、存量引用和本机配置草稿。
 await verifyNameAndDependencies();
 verified.push('三店并排独享名称直接保存，冗余同名随共用改名，依赖刷新与配置草稿冲突保护');

 for(const shop of ['intel','gigabyte','jonsbo'])await seedManualPrice(shop,'100001',47,true);
 await seedManualPrice('intel','9900012',510);
 const adminPage=await browser.newPage({viewport:{width:1300,height:820}});
 try{
  const adminFrame=await settings(adminPage);
  await checkManualPrice(adminFrame,await openSheet(adminFrame),true);
  for(const shop of ['intel','gigabyte','jonsbo']){
   const {rows:[{document}]}=await api.db.query('SELECT document FROM '+shop+'_live.intel_cost_overrides WHERE goodsid=$1',['100001']);
   assert.deepEqual([document.tax,document.nasManualTax,document.globalTax],[0,false,undefined]);
  }
 }finally{await adminPage.close();}
 verified.push('三店管理员可见人工价筛选，校验缺价、零价、三店确认和回读');
 await checkFollowPreview(true);
 verified.push('三店成本表同步预览分组，确认前不写，确认后持平自动跟随');
 await seedManualPrice('intel','100001',55);
 await seedManualPrice('gigabyte','100001',81);
 // 删除的只是合成库中另两店的测试授权。以 HTTP 与实际库回读核对单店建源。
 await api.db.exec("DELETE FROM nas_business.operation_group_shops WHERE group_code='dou-intel-operations' AND shop_id<>'intel'");
 const member=await (await fetch(api.url+'/api/v1/me',{headers})).json();
 assert.deepEqual(member.shops.map(role=>role.shop_id),['intel']);
 const onePage=await browser.newPage({viewport:{width:1300,height:820}});
 const oneFrame=await settings(onePage,{singleShop:true}),oneSheet=await openSheet(oneFrame);
 assert.equal(await oneSheet.locator('#source-sheet-shop option').count(),1);
 await button(oneSheet,'stores').click();
 assert.equal(await oneSheet.locator('table:visible thead th').count(),4);
 await button(oneSheet,'add-part').click();
 const oneForm=oneFrame.locator('#dialog .ss-add-part');
 assert.equal(await oneForm.locator('[data-mode=special]').isDisabled(),true);
 await oneForm.locator('#ss-part-id').fill('9900936');await oneForm.locator('#ss-part-name').fill('上一货号的名称');
 await oneForm.locator('[data-lookup]').click();await oneForm.getByText(/单店建源需要有效候选/).waitFor();
 assert.equal(await oneForm.locator('[data-add]').isDisabled(),true);
 await oneForm.locator('#ss-part-id').fill(single.goodsId);await oneForm.locator('[data-lookup]').click();
 await oneForm.getByText('已查到 ERP 商品。').waitFor();
 assert.equal(await oneForm.locator('#ss-part-name').inputValue(),single.name);
 await oneForm.locator('#ss-part-name').fill('仅此店展示');
 const stockPreview=oneForm.locator('.ss-part-preview .ss-add-market');
 assert.deepEqual(await stockPreview.locator('.badge').allTextContents(),['现货 6']);
 assert.match(await oneForm.locator('[role=status]').innerText(),/保留为未知/);
 await oneForm.locator('[data-capacity=storageGb]').fill('2048');
 await oneForm.locator('[data-add]').click();
 await row(oneSheet,single.goodsId).waitFor();
 await button(oneSheet,'save').click();
 await oneSheet.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 assert.equal((await readSource(single.goodsId)).stores.intel[0].fields['capacityOverrides.storageGb'],2048);
 const counts=await api.db.query("SELECT (SELECT count(*)::int FROM intel_live.sources WHERE goodsid='9900933') AS intel,(SELECT count(*)::int FROM gigabyte_live.sources WHERE goodsid='9900933') AS gigabyte,(SELECT count(*)::int FROM jonsbo_live.sources WHERE goodsid='9900933') AS jonsbo");
 assert.deepEqual(counts.rows[0],{intel:1,gigabyte:0,jonsbo:0});
 const adopted=await api.db.query("SELECT attrs->>'erpCategory' AS category FROM intel_live.sources WHERE goodsid=$1",[single.goodsId]);
 assert.equal(adopted.rows[0].category,single.erpCategory);
 const {rows:[singleCost]}=await api.db.query('SELECT document FROM intel_live.intel_cost_overrides WHERE goodsid=$1',[single.goodsId]);
 assert.deepEqual([singleCost.document.tax,singleCost.document.nasManualTax],[183.24,false]);
 const singleName=row(oneSheet,single.goodsId).locator('[data-sheet-field=name]').first();
 assert.equal(await singleName.inputValue(),'仅此店展示');
 const stored=await api.db.query("SELECT attrs->>'erpName' AS erp_name FROM intel_live.sources WHERE goodsid=$1",[single.goodsId]);
 assert.equal(stored.rows[0].erp_name,single.name);
 verified.push('单店权限只展本店，adopt_erp 仅建到当前店');
 await checkManualPrice(oneFrame,oneSheet,false);
 for(const [shop,tax,manual] of [['intel',0,false],['gigabyte',81,true]]){
  const {rows:[{document}]}=await api.db.query('SELECT document FROM '+shop+'_live.intel_cost_overrides WHERE goodsid=$1',['100001']);
  assert.deepEqual([document.tax,document.nasManualTax],[tax,manual]);
 }
 verified.push('单店账号可读三价、勾选并仅恢复本店，其他店成本保留');
 await checkFollowPreview(false);
 verified.push('单店成本表同步预览分组，确认后本店持平自动跟随');
// 不挂 NAS 或 ERP，在同一个工作表入口验证只读、已删除和离线批量保存。
 const local=await browser.newPage();
 local.on('pageerror',error=>errors.push(error.message));
 await local.route(origin+'/offline-sheet-fixture',route=>route.fulfill({contentType:'text/html',body:'<main class="workspace"><section id="source-sheet-page"></section></main><dialog id="dialog"></dialog>'}));
 await local.goto(origin+'/offline-sheet-fixture');
 await local.evaluate(async()=>{
  const {openSourceSheet}=await import('/workbench/source-sheet-ui.js');
  const {sourceBatch}=await import('/workbench/source-batch.js');
  let state={sourceCatalog:[{sourceId:'archived',goodsId:'99901',shopId:'intel',name:'已停用测试配件',deletedAt:'2026-01-01'}],costSource:[],configs:[]};
  const dialog=document.querySelector('#dialog');
  window.openOfflineSheet=canManage=>openSourceSheet(document.querySelector('#source-sheet-page'),{
   shopId:()=>'intel',shopIds:['intel'],canManage,getAllRows:()=>state.sourceCatalog,getConfigs:()=>[],getCosts:()=>state.costSource,
   openDialog:(title,html)=>{dialog.innerHTML=html;dialog.showModal();},closeDialog:()=>dialog.close(),
   applyBatch:async changes=>{const result=sourceBatch(state,changes);state=result.next;return result;},
  });
  window.openOfflineSheet(false);
 });
 assert.equal(await button(local,'add-part').isDisabled(),true);
 await local.evaluate(()=>{window.openOfflineSheet(true);});
 await button(local,'add-part').click();
 const localForm=local.locator('.ss-add-part');
 assert.equal(await localForm.locator('[data-lookup]').isVisible(),false);
 await localForm.locator('#ss-part-id').fill('99901');
 await localForm.getByText(/该货号在已删除列表中/).waitFor();
 assert.equal(await localForm.locator('[data-locate]').isVisible(),false);
 assert.equal(await localForm.locator('[data-add]').isDisabled(),true);
 await localForm.locator('#ss-part-id').fill('99902');
 await localForm.locator('#ss-part-name').fill('离线新增电源');
 await localForm.locator('[data-add]').click();await button(local,'save').click();
 await local.locator('[data-sheet-message]').getByText(/已保存 1 条/).waitFor();
 assert.equal(await row(local,'99902').locator('[data-sheet-field=name]').first().inputValue(),'离线新增电源');
 await local.close();verified.push('只读禁用、已删除提示、无 ERP 接口离线空核算价保存');

 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({status:'passed',verified,root}));
}finally{await browser.close();await api.close();}
