/** 本地合成三店接口，真实工作台点击保存。禁止向非回环地址发送请求。 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {fileURLToPath} from 'node:url';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';

const root=new URL('../public/workbench/',import.meta.url);
const html=(await readFile(new URL('index.html',root),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`);
// 可选读取基线的相同模块，在同一浏览器与延迟条件下对照。
const baseline=process.env.NAS_SAVE_BASELINE;
const code=file=>baseline?execFileSync('git',['show',baseline+':apps/desktop/public/workbench/'+file],{encoding:'utf8',maxBuffer:4*1024*1024}):readFile(new URL(file,root),'utf8');
const app=(await code('app.js'))+`
 window.probe={
  switchShop:()=>switchNasShop('jonsbo'),
  blockConsume(){nasWorkspace.acceptBatchDrafts=async()=>{throw Object.assign(Error(),{code:'NAS_PLAN_CLEANUP_FAILED'});};},
  blockClear(){nasWorkspace.queue().clear=async()=>{throw Object.assign(Error(),{code:'NAS_PLAN_CLEANUP_FAILED'});};},
  complete:()=>!nasRefreshJob,
  settled:count=>!nasBusy&&nasWorkspace.drafts().length===count,
  conflict:()=>nasWorkspace.conflict('case-0'),
  async verify(ids){
   await loadNasScope(ids);
   return ids.filter(id=>nasWorkspace.configurationVersion(id)==='2'&&state.configs.find(c=>c.id===id)?.price===1001).length;
  },
  async changeCost(){
   const part=state.configs.find(c=>c.id==='case-0').actualParts[0];
   Object.assign(part,{tax:777,taxOverride:{goodsId:part.goodsId,base:555,value:777},qty:2});
   changed('模拟手工核算价',['case-0']);await flushConfigDrafts();
  },
  async stage(ids){await loadNasScope(ids);await activate(ids[0]);for(const id of ids)state.configs.find(c=>c.id===id).price+=1;
   changed('隔离改价',ids);await flushConfigDrafts();syncNasControls();},
  read:async()=>({busy:nasBusy,drafts:nasWorkspace.drafts(),plan:(await nasWorkspace.queue().read())?.batches.map(b=>b.status)??[],
   shop:activeShopId,version:nasWorkspace.serverVersion('case-0'),base:nasWorkspace.configurationVersion('case-0'),price:state.configs.find(c=>c.id==='case-0')?.price,
   status:document.querySelector('#save-status').textContent}),
 };
`;
const vite=await createServer({root:fileURLToPath(new URL('../',import.meta.url)),server:{host:'127.0.0.1',port:5267,strictPort:false,hmr:false},logLevel:'error'});
await vite.listen();
const base='http://127.0.0.1:'+vite.httpServer.address().port;
const browser=await chromium.launch({channel:'msedge',headless:true});
async function run(mode){
 const page=await browser.newPage({viewport:{width:1500,height:960},bypassCSP:true});
 page.setDefaultTimeout(12000);
 const writes=[],errors=[],reads=[],receipts=new Map(),before=[];
 const configs=Array.from({length:15},(_,i)=>({
  ...blankConfig(null,{id:'link',shopId:'intel',name:'模拟主机',spu:'123'},'配置'+(i+1)),
  footer:mode==='partial'?'x'.repeat(78000):'',id:'case-'+i,skuId:'101'+i,price:1000,workspaceOrder:i,parts:[],actualParts:[],addons:mode==='addon'&&!i?[{text:'模拟加购',followPolicy:'follow',sourceId:'fixture'}]:[],
 }));
 let reviewActive=false;
 if(['review','single'].includes(mode)){
  const part={lineId:'a',slot:'硬盘',name:'测试',goodsId:'',qty:1,tax:555};
  configs[0].actualParts=[part];configs[0].parts=[{...part}];
 }
 const versions=new Map(configs.map(c=>[c.id,'1']));
 page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',d=>d.accept());
 let after=0,failures=mode==='retry'?1:mode==='exhaust'?10:0;
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url());
  if(url.origin!==base)return route.abort();
  const path=url.pathname.replace(/^\/api\/native-nas/,'');
  if(path==='/workbench/test-save')return route.fulfill({contentType:'text/html',body:html});
  if(path==='/workbench/app.js')return route.fulfill({contentType:'text/javascript',body:app});
  if(baseline&&/^\/workbench\/(lazy-workspace|nas-draft-controller|nas-main-workspace|nas-operation-plan|nas-api-client)\.js$/.test(path))
   return route.fulfill({contentType:'text/javascript',body:await code(path.split('/').at(-1))});
  if(path.endsWith('/catalog.json'))return route.fulfill({json:[]});
  if(!url.pathname.startsWith('/api/'))return route.continue();
  const ok=data=>route.fulfill({json:{ok:true,data}});
  const fail=()=>route.fulfill({status:503,json:{ok:false,error:'SERVICE_UNAVAILABLE'}});
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'isolated-save'}});
  if(path==='/api/v1/me')return route.fulfill({json:{ok:true,uid:'test',workspace_id:'test',data_source:'intel_live',
   shop_capabilities:Object.fromEntries(['intel','jonsbo'].map(id=>[id,{data_source:id+'_live',configuration_writes:true,workspace_writes:true}])),shops:['intel','jonsbo'].map(shop_id=>({shop_id,role:'operations'}))}});
  if(mode==='single'&&path.endsWith('/configurations/case-0')&&req.method()==='PUT'){
   const body=req.postDataJSON();writes.push(body);
   return ok({shop_id:'intel',configuration_id:'case-0',version:'2',archived:false,operation_id:body.operation_id});
  }
  if(path.endsWith('/workspace/configurations')&&req.method()==='POST'){
   const body=req.postDataJSON();writes.push(body);
   const receipt={shop_id:'intel',kind:'configurations',operation_id:body.operation_id,changes:body.changes.map(change=>{
    assert.equal(change.expected_version,versions.get(change.id));
    const version=String(Number(change.expected_version)+1);
    versions.set(change.id,version);
    configs[configs.findIndex(c=>c.id===change.id)]=change.document;
    return {configuration_id:change.id,version,archived:false};
   })};
   receipts.set(body.operation_id,receipt);after=Date.now();
   if(mode==='invalid')return ok({...receipt,changes:receipt.changes.map(c=>({...c,version:'1'}))});
   if(mode==='unknown'||mode==='partial'&&writes.length===2)return fail();
   return ok(receipt);
  }
  if(path.includes('/workspace/receipts/'))return ok(receipts.get(path.split('/').at(-1)));
  if(path.endsWith('/workspace/source-usage'))return ok([]);
  if(req.method()!=='GET'&&path.startsWith('/api/v1/')){errors.push(path);return fail();}
  const shop=url.searchParams.get('shop_id')||'intel';
  const kind=path.split('/').at(-1);
  (after?reads:before).push(kind);
  if(after&&mode==='activity'&&kind==='activity'&&reads.filter(x=>x===kind).length===1)return fail();
  if(kind==='fixture')return ok({document:{sourceId:'fixture',name:'模拟配件'},version:'1'});
  if(kind==='activity'&&['own','addon'].includes(mode)){
   const rows=[{created_at:'2026-01-01T00:00:00Z',kind:'settings'}];
   if(after)rows.unshift(...configs.map(c=>({kind:'configurations',resource_id:c.id,next_version:'2',created_at:'2026-01-02T00:00:00Z'})));
   return ok(rows);
  }
  if(after&&['workspace-index','workspace-catalog'].includes(kind)){
   await delay(800);
   if(kind==='workspace-catalog'&&failures-->0)return fail();
  }
  if(after&&kind==='workspace-index'&&mode==='conflict')versions.set('case-0','3');
  if(kind==='workspace-index')return ok({revision:String(writes.length+1),updatedAt:null,summaries:configs.map(c=>({...summaryOf(c),shopId:shop,nasVersion:shop==='jonsbo'?'7':versions.get(c.id)}))});
  if(kind==='workspace-catalog')return ok({addonPacksSupported:mode==='single',sourceCatalog:[],sourceVersions:{fixture:'1'},costSource:[],shopSettings:{[shop]:{coupon:0}},costVersions:{},settingsVersion:'1'});
  const config=configs.find(c=>path.endsWith('/configurations/'+c.id));
  if(reviewActive&&config){
   const archived=url.searchParams.get('archived')==='true';
   if(config.id==='case-14')return fail();
   if(config.id==='case-12'||config.id==='case-11'&&!archived)return route.fulfill({status:404,json:{ok:false,error:'NOT_FOUND'}});
   if(config.id==='case-11'&&archived)return ok({document:config,version:'2',archived:true});
  }
  if(config)return ok({document:{...config,shopId:shop},version:shop==='jonsbo'?'7':versions.get(config.id),dependencies:{sources:config.addons.length?{fixture:'1'}:{},costs:{}},
   effective_addons:config.addons.map(addon=>({addon,available:true}))});
  return ok([]);
 });
 await page.goto(base+'/workbench/test-save?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady===true).catch(err=>{console.log(mode,errors);throw err;});
 await page.evaluate(ids=>probe.stage(ids),configs.map(c=>c.id));
 if(['review','single'].includes(mode)){
  await page.evaluate(()=>probe.changeCost());
  versions.set('case-13','2');reviewActive=true;
 }
 const read=()=>page.evaluate(()=>probe.read());
 if(mode==='checkpoint')await page.evaluate(()=>probe.blockConsume());
 if(mode==='restart')await page.evaluate(()=>probe.blockClear());
 before.length=0;
 if(mode==='single'){
  // 其余草稿中存在异常时，福利点入口只应处理正在查看的一套，不创建图片任务。
  await page.locator('[data-tab="benefits"]').click();
  await page.locator('#save-benefits').click();
  await page.waitForFunction(()=>probe.settled(14));
  assert.equal(writes.length,1);assert.equal(writes[0].document.id,'case-0');
  assert.equal(writes[0].document.actualParts[0].taxOverride.value,777);
  assert.equal(writes[0].document.skuId,'1010');
  assert.equal(before.some(id=>['case-11','case-12','case-13','case-14'].includes(id)),false);
  assert.ok((await read()).drafts.every(d=>d.id!=='case-0'));assert.deepEqual(errors,[]);
  console.log('通过：福利点单套保存保留核算价和 SKU，未提交其他 14 套');await page.close();return;
 }
 const start=Date.now();
 await page.evaluate(()=>{const b=document.querySelector('#save'),save=b.onclick;b.onclick=async()=>{try{await save();}finally{window.finished=true;}};});
 await page.locator('#save').click();
 await page.waitForFunction(()=>window.finished&&!document.querySelector('.workspace').inert);
 const elapsed=Date.now()-start,tail=Date.now()-after;
 const result=await read();
 // 只在草稿落盘后改变模拟 NAS，重现原端仍持有旧基线、同名配置已归档等情况。
 if(mode==='review'){
  const dialog=page.locator('.draft-review');
  assert.equal(writes.length,0);assert.equal(result.drafts.length,15);assert.deepEqual(result.plan,[]);
  const message=await dialog.innerText();
  for(const value of ['已归档','找不到','版本冲突','未能完成检查','异常 4 套','可选 11 套','SKU 10111'])assert.ok(message.includes(value),value);
  assert.equal(await dialog.locator('[data-review-item]:checked').count(),0);
  assert.equal(await dialog.locator('#nas-save-selected').isDisabled(),true);
  await dialog.locator('[data-review-diff="11"] summary').click();
  await dialog.locator('[data-review-diff="11"] table').waitFor();
  assert.match(await dialog.locator('[data-review-diff="11"]').innerText(),/1000[\s\S]*1001/);
  const download=page.waitForEvent('download');
  await dialog.locator('#nas-backup-drafts').click();
  const backup=JSON.parse(await readFile(await (await download).path(),'utf8'));
  assert.deepEqual(backup.drafts.map(d=>d.id).sort(),['case-11','case-12','case-13','case-14']);
  for(const {base,document,id,pending} of backup.drafts){
   assert.equal(base.id,id);assert.equal(document.id,id);assert.equal(base.price,1000);assert.equal(document.price,1001);assert.equal(pending,false);
  }
  // 勾选后服务端推进版本，本次仍须整组停止；不得偷偷提交另一套。
  await dialog.locator('[data-review-item="0"]').check();await dialog.locator('[data-review-item="1"]').check();
  versions.set('case-1','2');
  await dialog.locator('#nas-save-selected').click();
  await dialog.getByText(/异常 1 套，可选 1 套/).waitFor();
  assert.equal(writes.length,0);
  await dialog.locator('#nas-select-passed').check();
  await dialog.locator('#nas-save-selected').evaluate(button=>{button.click();button.click();});
  await page.waitForFunction(()=>probe.settled(14));
  assert.equal(writes.length,1);assert.deepEqual(writes[0].changes.map(c=>c.id),['case-0']);
  assert.equal(configs[0].price,1001);assert.equal(configs[0].skuId,'1010');
  assert.equal(configs[0].actualParts[0].taxOverride.value,777);
  assert.equal(configs[0].actualParts[0].qty,2);
  await page.waitForFunction(()=>probe.complete());
  reviewActive=false;
  await page.reload();await page.waitForFunction(()=>window.workbenchReady===true);
  assert.deepEqual((await read()).drafts.map(d=>d.id).sort(),configs.slice(1).map(c=>c.id).sort());
  assert.equal(writes.length,1);assert.deepEqual(errors,[]);
  console.log('通过：15 套混合预检、异常备份回读、重验冲突、重复点击防护、单项提交和重开保留其余草稿');
  await page.close();return;
 }
 assert.equal(writes.length,mode==='partial'?2:1);
 assert.equal(new Set(writes.flatMap(b=>b.changes.map(c=>c.id))).size,15);
 assert.equal(writes.flatMap(b=>b.changes).length,15);
 assert.ok(configs.every(c=>c.price===1001));
 const wait=async()=>page.waitForFunction(()=>probe.complete());
 const count=kind=>reads.filter(x=>x===kind).length;
 const reload=async()=>{await page.reload();await page.waitForFunction(()=>window.workbenchReady===true);};
 if(!baseline){
  if(['partial','unknown','invalid'].includes(mode)){
   assert.deepEqual(result.plan,mode==='partial'?['done','unknown']:['unknown']);
   assert.equal(result.drafts.length,writes.at(-1).changes.length);
   await reload();
   assert.deepEqual((await read()).plan,result.plan);
   await page.locator('#nas-workspace-plan').click();
   await page.locator('#nas-plan-receipt').click();
   await page.locator('#nas-plan-receipt').waitFor({state:'hidden'});
   assert.equal((await read()).drafts.length,0);
  }else if(['restart','checkpoint'].includes(mode)){
   assert.equal(result.drafts.length,mode==='checkpoint'?15:0);
   assert.deepEqual(result.plan,['done']);
   await reload();
   assert.deepEqual((await read()).plan,[]);
   assert.equal((await read()).drafts.length,0);
  }else{
   assert.deepEqual(result.plan,[]);assert.equal(result.drafts.length,0);
   assert.equal(result.base,'2');assert.equal(result.price,1001);
   assert.ok(tail<800,'不应等待后台读取');
   if(mode==='repeat'){
    await page.evaluate(async ids=>{await probe.stage(ids);await document.querySelector('#save').onclick();},configs.map(c=>c.id));
    assert.equal(writes.length,2);assert.ok(writes[1].changes.every(c=>c.expected_version==='2'));
    await wait();
    assert.equal((await read()).base,'3');
    assert.equal(count('workspace-index'),1);assert.equal(count('workspace-catalog'),1);
   }else if(mode==='switch'){
    await page.waitForResponse(r=>r.url().includes('/activity'));
    await delay(120);
    await page.evaluate(()=>probe.switchShop());
    await page.waitForFunction(()=>window.workbenchReady&&location.search.includes('nas_shop=jonsbo'));
    const other=await read();assert.equal(other.shop,'jonsbo');assert.equal(other.version,'7');
   }else{
    if(['edit','conflict'].includes(mode)){
     await page.waitForResponse(r=>r.url().includes('/activity'));await delay(100);
     await page.evaluate(()=>probe.stage(['case-0']));
    }
    if(['retry','exhaust','activity'].includes(mode))await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='保存成功，后台刷新重试中');
    await wait();
    const final=await read();
    if(['edit','conflict'].includes(mode)){
     assert.equal(final.drafts.length,1);assert.equal(final.drafts[0].version,'2');assert.equal(final.price,1002);
     assert.equal(await page.evaluate(()=>probe.conflict()),mode==='conflict');
    }
    if(mode==='exhaust')assert.match(final.status,/保存成功.*刷新工作台/);
    else assert.doesNotMatch(final.status,/重试中|未完成|不可用/);
    assert.equal(count('workspace-index'),['own','addon'].includes(mode)?0:1);
    assert.equal(count('workspace-catalog'),['own','addon'].includes(mode)?0:mode==='retry'?2:mode==='exhaust'?3:1);
    assert.equal(reads.filter(x=>x.startsWith('case-')).length,mode==='addon'?1:0);
    assert.equal(count('activity'),mode==='activity'?2:1);
   }
  }
 }
 console.log({mode,elapsed,tail,posts:writes.length,preflight:before.filter(x=>x.startsWith('case-')).length,
  index:count('workspace-index'),catalog:count('workspace-catalog'),activity:count('activity'),details:reads.filter(x=>x.startsWith('case-')).length,
  plan:(await read()).plan,errors});
 assert.equal(writes.length,['partial','repeat'].includes(mode)?2:1);
 if(mode==='delay'||mode==='retry'){
  // 计时与计数结束后重开页面，独立核对模拟服务端的全部正文与版本。
  await reload();
  const ids=configs.map(c=>c.id);
  const verified=await page.evaluate(async ids=>probe.verify(ids),ids);
  assert.equal(verified,15);
  assert.equal(writes.length,1);
 }
 assert.deepEqual(errors,[]);
 await page.close();
}
try{for(const mode of process.argv.slice(2).length?process.argv.slice(2):['review','single','delay','retry','exhaust','own','edit','conflict','unknown','partial','restart','checkpoint','switch','invalid','repeat','addon','activity'])await run(mode);}
finally{await browser.close();await vite.close();}
