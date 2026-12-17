// 真实 React 工作台的合成业务回归：矩阵、服务端基线、根生命周期及 Excel 编辑交互。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import fs from 'node:fs/promises';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5236';
const sources=[
 {sourceId:'cpu',shopId:'intel',slot:'CPU',goodsId:'1001',name:'合成 CPU',erp:500,tax:600,stockAvailable:20},
 {sourceId:'memory',shopId:'intel',slot:'内存',goodsId:'1002',name:'合成内存',erp:100,tax:120,stockAvailable:40},
 {sourceId:'new-cpu',shopId:'intel',slot:'CPU',goodsId:'1003',name:'新款 CPU',erp:700,tax:800,stockAvailable:15},
];
const configs=[0,6,12,24].map((term,i)=>{
 const product={id:'p'+i,shopId:'intel',name:'合成链接'+i,spu:'900'+i,installment:term};
 const c=blankConfig(null,product,'配置'+(i+1));
 return {...c,id:'c'+i,skuId:'800'+i,shortName:'简称'+i,shortNameAuto:false,price:2999,overviewFeeRate:5.125,
  parts:[...sources.slice(0,2).map(p=>({...p,qty:1})),{slot:'显卡',name:'特殊核显',specialComponent:true,qty:1}],
  actualParts:[...sources.slice(0,2).map(p=>({...p,qty:1})),{slot:'显卡',name:'特殊核显',specialComponent:true,qty:1}]};
});
configs[0].actualParts.push({slot:'配件1',name:'',goodsId:'',qty:1});
let saved=normalizeWorkspaceState({revision:1,dataVersion:3,configs,sourceCatalog:sources,costSource:sources,shopSettings:{intel:{coupon:400,pricingRule:{fee6:3.25,fee12:6.75}}},templates:[],caseGallery:[],logs:[]},[]);
const queueRoot=await fs.mkdtemp(join(tmpdir(),'diy-erp-match-browser-'));
const python=process.env.WORKBENCH_TEST_PYTHON||fileURLToPath(new URL('../../../services/erp-worker/.venv/Scripts/python.exe',import.meta.url));
const worker=spawn(python,['-B','-u',fileURLToPath(new URL('./fixtures/matching-worker.py',import.meta.url))],{windowsHide:true,env:{...process.env,DIYTOOLS_ERP_OPERATIONS:queueRoot,PYTHONIOENCODING:'utf-8'}});
const pending=new Map();let seq=0,stderr='';worker.stderr.on('data',data=>stderr+=data);
createInterface({input:worker.stdout}).on('line',line=>{const result=JSON.parse(line);const entry=pending.get(result.id);if(entry){pending.delete(result.id);entry.resolve(result);}});
worker.on('exit',()=>{for(const entry of pending.values())entry.reject(Error('mock worker exited '+stderr));});
const native=input=>new Promise((resolve,reject)=>{const id='browser-'+(++seq);pending.set(id,{resolve,reject});worker.stdin.write(JSON.stringify({id,...input})+'\n');});
const browser=await chromium.launch({channel:'msedge',headless:true}),errors=[];
try{
 const page=await browser.newPage({viewport:{width:1920,height:1080},bypassCSP:true,permissions:['clipboard-read','clipboard-write']});
 page.on('pageerror',e=>errors.push(e.stack));
 // 人工保存验收期间延长原有自动保存等待，避免测试操作间隔改变待保存状态。
 await page.addInitScript(()=>{const timeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>timeout(fn,ms===950?60000:ms,...args);});
 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.cardRoots=new Set();window.cardReleases=0;
 window.createWorkbenchReactRenderer=()=>{const renderer=createWorkbenchReactRenderer();return {...renderer,
 configCard:(container,model)=>{cardRoots.add(container);renderer.configCard(container,model);},
 release:container=>{if(cardRoots.delete(container))cardReleases++;renderer.release(container);}};};
 await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 const app=await fs.readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 await page.route('**/workbench/p2-fixture',r=>r.fulfill({contentType:'text/html',body:html}));
 await page.route('**/workbench/app.js',r=>r.fulfill({contentType:'text/javascript',body:app+`\nwindow.p2Probe={
  snapshot:()=>structuredClone(state),history:()=>history.length,pending:()=>[...pendingImages],standard:()=>fullAction(openLocalStandardProduct)(),
  // 模拟预览后已保存配件发生变化，覆盖确认执行时的二次校验。
  acceptedParts:(id,parts)=>{const c=acceptedState.configs.find(c=>c.id===id);if(c)c.actualParts=parts;}
 };`}));
 await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname,payload=request.method()==='POST'?request.postDataJSON():null;
  let value={};
  if(path==='/api/workspace/index'){const {configs,...metadata}=saved;value={revision:saved.revision,updatedAt:saved.updatedAt,metadata,summaries:configs.map(summaryOf)};}
  else if(path==='/api/configs/load')value={revision:saved.revision,configs:saved.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'&&request.method()==='GET')value=saved;
  else if(path==='/api/state'&&request.method()==='POST'){saved={...saved,...payload,revision:saved.revision+1};value={...saved,state:structuredClone(saved)};}
  else if(['/api/configs/patch','/api/configs/batch'].includes(path)){
   const configs=payload.changes.map(c=>structuredClone(c.after));saved.configs=saved.configs.map(c=>configs.find(s=>s.id===c.id)||c);saved.revision++;
   value={configs,revision:saved.revision,updatedAt:new Date().toISOString(),activityDelta:[]};
  }else if(path==='/api/session')value={defaultOperator:'合成验收'};
  else if(path==='/api/derived/status')value={images:[],running:false};
  await route.fulfill({json:value});
 });
 let rejectNextPreview=false,rejectNextPoll=false,legacyClear=false,inFlight=0,maxInFlight=0;
 const matchingActions=[],previewRequests=[],executionRequests=[];
 await page.route('**/api/erp-matching',async route=>{
  const input=route.request().postDataJSON();
  matchingActions.push(input.action);
  if(input.action==='match_preview')previewRequests.push(input.payload.items);
  if(input.action==='match_execute')executionRequests.push(input.payload);
  inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
  try{
   // 延迟会话请求，保证打开时并发发送的状态查询一定能被观测到。
   if(input.action==='status')await new Promise(resolve=>setTimeout(resolve,60));
   if(rejectNextPoll&&input.action==='match_status'){
    rejectNextPoll=false;return await route.fulfill({json:{ok:false,error:{message:'模拟轮询瞬态失败'}}});
   }
   if(legacyClear&&input.action==='match_clear')return await route.fulfill({json:{ok:false,error:{code:'UNKNOWN_ACTION',message:'不支持的操作：match_clear'}}});
   if(rejectNextPreview&&input.action==='match_preview'){
    rejectNextPreview=false;return await route.fulfill({json:{ok:false,error:{message:'模拟预览请求失败'}}});
   }
   await route.fulfill({json:await native(input)});
  }finally{inFlight--;}
 });
 const open=async()=>{await page.goto(base+'/workbench/p2-fixture');await page.waitForFunction(()=>window.workbenchReady);await page.getByRole('button',{name:'价格',exact:true}).click();await page.locator('#price-profit-title').waitFor();};
 await page.addInitScript(()=>{
  // 只模拟组件通道，登录和匹配仍走真实 JSONL 测试 worker。
  window.fixtureRuntimeStatus=sessionStorage.getItem('fixture-runtime')||'missing';window.fixtureInstalls=0;
  window.workbenchErpRuntime=async action=>{
   if(action==='install'){window.fixtureInstalls++;window.fixtureRuntimeStatus='ready';sessionStorage.setItem('fixture-runtime','ready');}
   return {status:window.fixtureRuntimeStatus,hasLocal:window.fixtureRuntimeStatus!=='missing'};
  };
 });
 await open();
 const cell=(id,key)=>page.locator(`[data-row-id="${id}"][data-pp-cell="${key}"]`),row=id=>page.locator(`[data-pp-row="${id}"]`);
 const card=id=>page.locator(`[data-pp-card="${id}"]`);
 const snapshot=()=>page.evaluate(()=>window.p2Probe.snapshot());
 const edit=async(locator,value)=>{await locator.fill(value);await locator.press('Enter');};
 const paste=async(id,key,text)=>{await cell(id,key).click();await page.evaluate(t=>navigator.clipboard.writeText(t),text);await page.keyboard.press('Control+v');};
 const find=(state,id)=>state.configs.find(c=>c.id===id);
 page.setDefaultTimeout(20000);
 const control=payload=>native({action:'fixture_control',payload});
 assert.equal((await control({})).result.reads.length,0);
 assert.equal(await page.locator('.pp-fields th').filter({hasText:'ERP 匹配状态'}).count(),0);
 // 未选择时禁用匹配入口；本机尚未登录时主动展开连接区。
 const toolbar=page.locator('#pp-erp-match');
 const floating=page.locator('.erp-match-floating');
 const dismiss=floating.getByRole('button',{name:'关闭匹配提示',exact:true});
 const dismissal=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('diy-erp-matching-dismissed-v1')));
 // 将原生异步 close 通知留到回执到达后派发，稳定覆盖任务结束与关闭同时发生的情况。
 async function delayCloseNotice(){
  await page.locator('#dialog').evaluate(dialog=>dialog.addEventListener('close',event=>event.stopImmediatePropagation(),{capture:true,once:true}));
 }
 async function deliverCloseNotice(){
  await page.locator('#dialog').evaluate(dialog=>dialog.dispatchEvent(new Event('close')));
 }
 assert.equal(await toolbar.isDisabled(),true);
 await page.locator('[data-pp-pick="c0"]').check();await toolbar.click();
 await page.getByRole('button',{name:'一键安装组件'}).click();
 await page.locator('[data-runtime-banner]').waitFor({state:'hidden'});
 assert.equal(await page.evaluate(()=>fixtureInstalls),1);
 await page.locator('#erp-match-session[data-connected="false"]').waitFor();
 assert.equal(await page.locator('#erp-match-login').evaluate(el=>el.open),true);
 assert.equal(await page.locator('#erp-match-connect.primary').isVisible(),true);
 assert.equal(await page.locator('#erp-match-background').isVisible(),false);
 await page.locator('#erp-match-close').click();await page.locator('[data-pp-pick="c0"]').uncheck();
 await page.evaluate(()=>window.fixtureRuntimeStatus='outdated');
 // 店铺设置三标签：默认不展开新增区，同货号合并，沿用正式保存路径。
 if(await page.locator('.pp-menu').getAttribute('open')===null)await page.locator('.pp-menu > summary').click();await page.locator('#pp-shop-settings').click();
 assert.equal(await page.getByRole('tab').count(),3);assert.equal(await page.locator('#shop-extra-add').isVisible(),false);
 for(const id of ['shop-erp-save','coupon-save','service-save','shop-price-save','shop-extra-signin','shop-extra-add-button']){
  assert.equal(await page.locator('#'+id+'.primary').count(),1);
 }
 await page.getByRole('button',{name:'一键更新组件'}).click();await page.locator('[data-runtime-banner]').waitFor({state:'hidden'});
 assert.equal(await page.evaluate(()=>fixtureInstalls),2);
 assert.equal(await page.locator('[data-extra-qty]').count(),5);
 await page.locator('[data-extra-remove]').first().click();await page.locator('#shop-extra-restore').click();
 assert.equal(await page.locator('[data-extra-qty]').count(),5);assert.match(await page.locator('#shop-extras-table').innerText(),/29369/);
 while(await page.locator('[data-extra-remove]').count())await page.locator('[data-extra-remove]').first().click();
 await page.locator('#shop-extra-toggle').click();assert.equal(await page.locator('#shop-extra-add-button').isDisabled(),true);
 await page.locator('#shop-extra-connect').click();
 await page.locator('#shop-extra-user').fill('offline-mock');await page.locator('#shop-extra-password').fill('fixture-only');await page.locator('#shop-extra-password').press('Enter');
 await page.waitForFunction(()=>document.querySelector('#shop-extra-status').textContent.includes('已连接'));
 assert.equal(await page.locator('#shop-extra-password').inputValue(),'');
 for(const qty of [2,3]){
  if(!await page.locator('#shop-extra-add').isVisible())await page.locator('#shop-extra-toggle').click();
  await page.locator('#shop-extra-query').fill('9001');await page.locator('#shop-extra-query').press('Enter');await page.locator('[data-extra-pick]').click();assert.equal(await page.locator('[data-extra-pick]').getAttribute('aria-pressed'),'true');
  await page.locator('#shop-extra-qty').fill(String(qty));await page.locator('#shop-extra-add-button').click();
 }
 assert.equal(await page.locator('#shop-extra-add').isVisible(),true);
 assert.match(await page.locator('#shop-extra-status').innerText(),/固定电源线.*5 件/);
 assert.equal(await page.locator('#shop-extra-connect').isVisible(),false);await page.locator('#shop-extra-toggle').click();
 assert.equal(await page.locator('#shop-extra-add').isVisible(),false);
 assert.equal(await page.locator('[data-extra-qty]').inputValue(),'5');await page.locator('#shop-erp-save').click();await page.locator('#dialog').waitFor({state:'hidden'});
 assert.deepEqual(saved.shopSettings.intel.erpDefaultExtras,[{goodsId:'9001',name:'固定电源线',qty:5}]);
 if(await page.locator('.pp-menu').getAttribute('open')===null)await page.locator('.pp-menu > summary').click();await page.locator('#pp-shop-settings').click();
 await page.getByRole('tab',{name:'店铺券与服务承诺'}).click();assert.equal(await page.locator('#shop-coupon').inputValue(),'400');
 await page.getByRole('tab',{name:'分期息点'}).click();assert.equal(await page.locator('#shop-price-erpRate').isVisible(),false);assert.match(await page.locator('[data-shop-panel=rule]').innerText(),/24.*10%/);
 await page.locator('#dialog').press('Escape');
 const checks=id=>page.locator(`[data-pp-pick="${id}"]`);await checks('c0').check();await checks('c1').check();
 assert.match(await page.locator('#pp-erp-match').innerText(),/\(2\)/);
 assert.equal((await control({})).result.reads.filter(row=>row[0]==='platform_goods').length,0);
 await toolbar.click();await page.locator('#erp-match-session[data-connected="true"]').waitFor();
 assert.match(await page.locator('#erp-match-session').innerText(),/offline-mock/);
 assert.match(await page.locator('#erp-match-summary').innerText(),/已勾选 2 套/);
 assert.equal(await page.locator('#erp-match-login').evaluate(el=>el.open),false);
 assert.equal(await page.locator('#erp-match-summary').innerText(),'当前表格已勾选 2 套配置');
 assert.equal(await page.locator('#erp-match-execute').isHidden(),true);
 assert.equal(await page.locator('#erp-match-cancel').isHidden(),true);
 await page.getByText('暂无进行中的匹配任务',{exact:true}).waitFor();
 rejectNextPoll=true;
 await page.locator('#erp-match-message').getByText('模拟轮询瞬态失败').waitFor();
 await page.waitForFunction(()=>!document.querySelector('#erp-match-message').textContent.includes('模拟轮询瞬态失败'));
 await page.locator('#erp-match-close').click();await toolbar.click();
 // 即使 ERP 组件支持订单修复，普通新建也只建立套餐和网店 SKU 的关联。
 await control({orderRepair:true});
 await page.locator('#erp-match-preview').click();
 await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').hidden&&!document.querySelector('#erp-match-execute').disabled);
 assert.equal(previewRequests[0].find(item=>item.configId==='c0').actualParts.some(part=>!part.name&&!part.goodsId&&!part.special),false);
 assert.equal(await page.locator('#erp-match-execute.primary').isVisible(),true);assert.equal(await page.locator('#erp-match-background').isVisible(),false);
 assert.equal((await control({})).result.writes.length,0);await page.locator('[data-erp-filter="update"]').click();
 await page.locator('.erp-empty').waitFor();await page.locator('[data-erp-filter="create"]').click();
 await page.waitForFunction(()=>document.querySelectorAll('.erp-badge.create').length===2);
 assert.equal(await page.locator('#erp-match-pager').isVisible(),false);
 const geom=await page.locator('.erp-action-cell').first().evaluate(el=>({width:el.getBoundingClientRect().width,wrap:getComputedStyle(el).whiteSpace,dialog:el.closest('dialog').getBoundingClientRect().width}));
 assert.equal(geom.width,145);assert.equal(geom.wrap,'nowrap');assert.equal(geom.dialog,980);
 assert.equal(await page.locator('.erp-bom[open]').count(),0);
 await page.locator('.erp-bom summary').first().click();assert.match(await page.locator('.erp-bom[open]').innerText(),/#9001\s*×5/);
 assert.match(await page.locator('.erp-diff').first().innerText(),/0 → 1/);
 // 普通关闭保留预览提示；点击 × 后，重新加载同一个 worker 任务也保持隐藏。
 const previewId=(await native({action:'match_status'})).result.job.id;
 await page.locator('#erp-match-close').click();
 assert.match(await floating.innerText(),/请核对预览/);
 assert.equal(await dismiss.innerText(),'×');
 await dismiss.click();await floating.waitFor({state:'hidden'});
 assert.deepEqual(await dismissal(),{id:previewId});
 // 相同勾选也要重新核对已保存的版本，旧快照不能触发执行或解开浮条。
 await edit(cell('c1','price'),'3100');await page.locator('#pp-save').click();
 await page.waitForFunction(()=>document.querySelectorAll('[data-pp-dirty]').length===0);
 await toolbar.click();await page.locator('#erp-match-execute').click();
 await page.getByText('配置、草稿或店铺附加已变化，请重新预览。',{exact:true}).waitFor();
 assert.deepEqual(await dismissal(),{id:previewId});assert.equal((await control({})).result.writes.length,0);
 await page.locator('#erp-match-close').click();
 await checks('c1').uncheck();await checks('c2').check();await toolbar.click();
 await page.locator('#erp-match-session[data-connected="true"]').waitFor();
 assert.equal(await page.locator('#erp-match-execute').isDisabled(),true,'同样的勾选数量不能复用另一组配置的预览');
 await open();
 await page.waitForFunction(()=>document.querySelector('.erp-match-floating strong')?.textContent.includes('请核对预览'));
 assert.equal(await floating.isHidden(),true);
 await checks('c0').check();await checks('c1').check();await toolbar.click();
 // 第二次预览未获 worker 确认时，上一份回执不能充当本次的执行许可。
 rejectNextPreview=true;await page.locator('#erp-match-preview').click();
 await page.getByText('模拟预览请求失败',{exact:true}).waitFor();
 assert.equal(await page.locator('#erp-match-execute').isDisabled(),true);
 assert.equal(await floating.isHidden(),true);assert.deepEqual(await dismissal(),{id:previewId});
 await page.locator('#erp-match-preview').click();await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').hidden&&!document.querySelector('#erp-match-execute').disabled);
 assert.notEqual((await native({action:'match_status'})).result.job.id,previewId);
 assert.equal(await floating.isVisible(),true);assert.equal(await dismissal(),null);
 const executeId=(await native({action:'match_status'})).result.job.id;
 await delayCloseNotice();
 await page.locator('#erp-match-close').click();await dismiss.click();await toolbar.click();
 await page.locator('#erp-match-session[data-connected="true"]').waitFor();
 await deliverCloseNotice();
 assert.equal(await page.locator('#erp-match-execute').isEnabled(),true,'相同勾选应可继续原任务');
 page.once('dialog',dialog=>dialog.dismiss());await page.locator('#erp-match-execute').click();
 assert.deepEqual(await dismissal(),{id:executeId});assert.equal((await control({})).result.writes.length,0);
 await delayCloseNotice();
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-execute').click();await page.locator('#erp-match-background').click();
 assert.equal(await dismiss.isVisible(),true);assert.equal(await dismissal(),null);
 // 后台执行过程中继续改价，卡片和输入焦点不被状态轮询冲掉。
 await cell('c0','price').click();await cell('c0','price').fill('4500');await cell('c0','price').press('Enter');
 assert.equal(find(await snapshot(),'c0').price,4500);assert.match(await page.locator('#pp-erp-match').innerText(),/ERP 匹配中/);
 const busy=await native({action:'sql_cost_file',settings:{path:'invalid'}});assert.equal(busy.error.code,'ERP_OPERATION_BUSY');
 page.once('dialog',dialog=>dialog.dismiss());const closed=await page.evaluate(()=>workbenchBeforeQuit().then(()=>'',error=>error.message));assert.match(closed,/取消关闭/);
 await page.waitForFunction(()=>document.querySelector('.erp-match-floating').textContent.includes('已完成'));
 await deliverCloseNotice();
 assert.equal(await floating.locator('button').count(),0);
 assert.match(await toolbar.innerText(),/ERP 勾选匹配 \(2\)/);
 assert.equal(find(await snapshot(),'c0').price,4500);
 assert.equal((await native({action:'match_status'})).result.job,null);
 // 清空只影响内存界面，历史终态由 Rust 在七天后筛选回收。
 const receiptFiles=async()=>Promise.all((await fs.readdir(queueRoot)).filter(name=>/^job-.*[.]json$/.test(name)).map(async name=>JSON.parse(await fs.readFile(join(queueRoot,name),'utf8'))));
 const completed=(await receiptFiles()).find(job=>job.phase==='done');assert.ok(completed);
 await floating.waitFor({state:'hidden',timeout:6000});
 await toolbar.click();await page.getByText('暂无进行中的匹配任务',{exact:true}).waitFor();
 assert.equal(await page.locator('#erp-match-summary').innerText(),'当前表格已勾选 2 套配置');
 await page.locator('#erp-match-close').click();await checks('c1').uncheck();
 assert.equal((await control({})).result.writes.length,12);
 await page.locator('#pp-save').click();await page.waitForFunction(()=>document.querySelectorAll('[data-pp-dirty]').length===0);
 // 已有关联套餐时读取差异，以全批计数二次确认；取消确认不执行写入。
 await checks('c0').check();await control({adjustMatchedBom:'8000'});await toolbar.click();await page.locator('#erp-match-preview').click();
 await page.waitForFunction(()=>document.querySelectorAll('.erp-badge.update').length===1&&!document.querySelector('#erp-match-execute').disabled);
 assert.match(await page.locator('#erp-match-hint').innerText(),/仅更新 1 套原套餐的配件和数量，不修复订单/);
 const colors=await page.locator('.erp-badge.update').evaluate(el=>{
  const root=document.documentElement,old=root.dataset.workbenchTheme;
  const light=getComputedStyle(el).backgroundColor;root.dataset.workbenchTheme='dark';
  const dark=getComputedStyle(el).backgroundColor;
  if(old===undefined)delete root.dataset.workbenchTheme;else root.dataset.workbenchTheme=old;
  return {light,dark};
 });
 assert.notEqual(colors.light,colors.dark);
 if(process.env.ERP_MATCH_SCREENSHOT)await page.locator('#dialog').screenshot({path:process.env.ERP_MATCH_SCREENSHOT});
 const acknowledgment=page.waitForEvent('dialog');
 const tapped=page.locator('#erp-match-execute').click();const confirmation=await acknowledgment;
 assert.match(confirmation.message(),/仅更新 1 套原套餐的配件和数量，不修复订单/);await confirmation.dismiss();await tapped;
 assert.equal((await control({})).result.writes.length,12);
 await page.locator('#erp-match-close').click();await checks('c0').uncheck();
 await checks('c2').check();
 // 明确只读失败后重新预览，仍需再次人工确认；没有自动重试写入。
 await control({failReads:1});await page.locator('#pp-erp-match').click();await page.locator('#erp-match-preview').click();
 await page.waitForFunction(()=>!document.querySelector('#erp-match-retry').hidden);
 await page.locator('#erp-match-retry').click();await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').hidden&&!document.querySelector('#erp-match-execute').disabled);
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-execute').click();
 const notice=page.locator('#erp-match-notice');
 await notice.getByText(/本次 ERP 匹配已全部完成/).waitFor();
 assert.equal(await notice.locator('button').count(),0);
 assert.deepEqual(await notice.locator('.erp-notice-bar').evaluate(el=>{
  const style=getComputedStyle(el);return [style.height,style.animationDuration];
 }),['2px','4s']);
 assert.equal(await page.locator('#erp-match-cancel').isHidden(),true);
 await page.getByText('暂无进行中的匹配任务',{exact:true}).waitFor();
 await notice.waitFor({state:'hidden',timeout:6000});
 assert.equal((await control({})).result.writes.length,18);
 await page.locator('#erp-match-close').click();await open();
 // 重建页面时 worker 已清空；写入失败仍能由用户决定是否发起只读核验。
 await checks('c2').uncheck();await checks('c3').check();await control({failWrite:'save_bom'});
 await page.locator('#pp-erp-match').click();await page.locator('#erp-match-preview').click();
 await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').hidden&&!document.querySelector('#erp-match-execute').disabled);
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-execute').click();
 await page.locator('#erp-match-background').click();assert.equal(await dismissal(),null);
 assert.match(await floating.innerText(),/正在匹配/);
 await dismiss.click();await floating.waitFor({state:'hidden'});
 // 轮询推进到待核验也不弹回；仍可从价格表打开弹窗查看原因。
 await page.waitForFunction(()=>document.querySelector('.erp-match-floating strong')?.textContent.includes('需要只读核验'));
 assert.equal(await floating.isHidden(),true);await checks('c3').uncheck();await toolbar.click();
 await page.waitForFunction(()=>document.querySelector('#erp-match-message').textContent.includes('未确认'));
 const count=(await control({})).result.writes.length;
 const reviewId=(await native({action:'match_status'})).result.job.id;
 for(let i=0;i<2;i++){
  assert.deepEqual(await dismissal(),{id:reviewId});
  await page.locator('#erp-match-recover').click();await page.waitForFunction(()=>!document.querySelector('#erp-match-recover').hidden&&document.querySelector('#erp-match-message').textContent.includes('需要只读核验'));
  assert.equal(await floating.isVisible(),true);assert.equal(await dismissal(),null);
  if(i===0){
   // 待核验阶段手动收起，再通过同任务的主动核验恢复浮条。
   await page.locator('#erp-match-close').click();await dismiss.click();await floating.waitFor({state:'hidden'});await toolbar.click();
  }
 }
 assert.equal((await control({})).result.writes.length,count);assert.equal(await page.locator('#erp-match-preview').isDisabled(),true);assert.equal(await page.locator('#erp-match-retry').isVisible(),false);
 // 重新勾选后无需先核验就可开始新预览。
 await page.locator('#erp-match-close').click();await checks('c0').check();await checks('c1').check();await toolbar.click();
 await page.locator('#erp-match-preview').click();await page.locator('#erp-match-execute').waitFor();
 // 老组件拒绝清理时，在页面重建和状态轮询后仍保持空态。
 legacyClear=true;await page.locator('#erp-match-cancel').click();
 await notice.getByText(/已取消/).waitFor();assert.equal(await notice.locator('button').count(),0);
 assert.ok((await native({action:'match_status'})).result.job);
 await open();await checks('c0').check();await checks('c1').check();await toolbar.click();
 await page.getByText('暂无进行中的匹配任务',{exact:true}).waitFor();
 assert.equal(await page.locator('#erp-match-cancel').isHidden(),true);
 legacyClear=false;
 // 两套更新均需实际写 BOM；停止后当前套核验成功，并且第二套不会开始。
 await control({adjustMatchedBom:'8000'});await control({adjustMatchedBom:'8001'});await control({failWrite:null});
 await page.locator('#erp-match-preview').click();await page.getByRole('button',{name:'仅更新原套餐（2 套）'}).waitFor();
 const before=(await control({holdWrite:'save_bom'})).result.writes.length;
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-execute').click();
 const cancel=page.locator('#erp-match-cancel'),confirmBar=page.locator('#erp-match-cancel-confirm');
 await cancel.click();await confirmBar.getByRole('button',{name:'继续执行'}).click();await confirmBar.waitFor({state:'hidden'});
 await cancel.click();
 const stopped=page.waitForResponse(response=>response.url().endsWith('/api/erp-matching')&&response.request().postDataJSON()?.action==='match_stop');
 await confirmBar.getByRole('button',{name:'确认取消'}).click();await stopped;
 await page.getByRole('button',{name:'正在完成当前套…',disabled:true}).waitFor();
 await control({releaseWrite:true});
 await notice.getByText(/已取消.*1 套/).waitFor();
 assert.equal(await page.locator('#erp-match-execute').isHidden(),true);
 assert.equal((await native({action:'match_status'})).result.job,null);
 const writes=(await control({})).result.writes.slice(before);
 assert.equal(writes.filter(([op])=>op==='save_bom').length,1);
 const kept=await receiptFiles();
 assert.ok(kept.some(job=>job.id===completed.id));assert.ok(kept.some(job=>job.phase==='stopped'));
 await notice.waitFor({state:'hidden',timeout:6000});
 assert.equal(maxInFlight,1,'打开面板、轮询、登录及主动操作共用同一请求队列');
 assert.ok(matchingActions.includes('match_clear'));
 if(process.env.P2_SCREENSHOT)await page.screenshot({path:process.env.P2_SCREENSHOT,fullPage:true});

 // 执行前与只读预览均汇总阻断项，关闭重开后可重新校验并从两种入口定位。
 await open();await checks('c0').check();await checks('c1').check();await toolbar.click();
 const previewButton=page.locator('#erp-match-preview'),executeButton=page.locator('#erp-match-execute');
 const blockedRows=page.locator('#erp-match-results tbody .erp-validation-row');
 await previewButton.click();
 await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').disabled);
 const replaceParts=async(id,parts)=>{
  // 从价格页返回时工作区会重新读存储，夹具和已加载基线都要反映本次变更。
  const config=saved.configs.find(c=>c.id===id),previous=config.actualParts;
  config.actualParts=parts;
  await page.evaluate(([id,parts])=>window.p2Probe.acceptedParts(id,parts),[id,parts]);
  return previous;
 };
 const originalC0=await replaceParts('c0',[{slot:'显卡',name:'合成显卡',goodsId:'',qty:1},{slot:'配件2',name:'合成线材',goodsId:'1001',qty:0}]);
 const originalC1=await replaceParts('c1',[{slot:'内存',name:'合成坏内存 <tag>',goodsId:'invalid-id',qty:0}]);
 const executions=matchingActions.filter(action=>action==='match_execute').length,previews=previewRequests.length;
 await executeButton.click();
 await blockedRows.nth(1).waitFor();
 assert.equal(await blockedRows.count(),2);
 assert.match(await blockedRows.first().innerText(),/配置1[\s\S]*合成链接0[\s\S]*SPU 9000[\s\S]*SKU 8000[\s\S]*校验未通过[\s\S]*显卡 · 合成显卡[\s\S]*缺少有效 GoodID[\s\S]*配件2 · 合成线材[\s\S]*数量「0」无效/);
 assert.match(await blockedRows.nth(1).innerText(),/合成坏内存 <tag>[\s\S]*GoodID「invalid-id」无效.*数量「0」无效/);
 assert.match(await page.locator('#erp-match-message').innerText(),/2 套配置、共 3 处/);
 for(const [theme,background] of [['light','rgb(253, 236, 236)'],['dark','rgb(68, 38, 41)']]){
  await page.evaluate(theme=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:theme})),theme);
  assert.equal(await blockedRows.first().locator('.erp-reason').first().evaluate(el=>getComputedStyle(el).backgroundColor),background);
 }
 assert.equal(await executeButton.isDisabled(),true);
 assert.equal(matchingActions.filter(action=>action==='match_execute').length,executions);
 await page.locator('#erp-match-close').click();await toolbar.click();
 await blockedRows.first().waitFor({state:'detached'});
 await previewButton.click();await blockedRows.nth(1).waitFor();
 assert.equal(previewRequests.length,previews,'校验阻断时不发送预览请求');
 const dialog=page.locator('#dialog'),pricePage=page.locator('#price-profit-page');
 const activeCard=id=>page.locator(`#continuous-workbench [data-continuous-config="${id}"][data-active]`);
 await blockedRows.nth(1).getByRole('button',{name:'定位配置'}).click();
 await dialog.waitFor({state:'hidden'});await pricePage.waitFor({state:'hidden'});await activeCard('c1').waitFor();
 await floating.getByRole('button',{name:'查看任务'}).click();await previewButton.click();await blockedRows.nth(1).waitFor();
 await blockedRows.first().getByRole('button',{name:'定位配置'}).click();
 await dialog.waitFor({state:'hidden'});await activeCard('c0').waitFor();
 await floating.getByRole('button',{name:'查看任务'}).click();await previewButton.click();await blockedRows.nth(1).waitFor();
 await replaceParts('c0',originalC0);await replaceParts('c1',originalC1);
 await previewButton.click();await blockedRows.first().waitFor({state:'detached'});
 await page.waitForFunction(()=>!document.querySelector('#erp-match-execute').disabled);
 assert.equal(previewRequests.length,previews+1);
 // 已下架、需更新、本地缺货号三种配置同批预览。只看异常时确认仍执行全批中的正常项。
 await page.locator('#erp-match-close').click();await open();
 for(const id of ['c0','c1','c2'])await checks(id).check();
 const originalC2=await replaceParts('c2',[{slot:'显卡',name:'待修正',goodsId:'',qty:1}]);
 const baseline=(await control({availability:{8000:false},adjustMatchedBom:'8001'})).result;
 await toolbar.click();await previewButton.click();
 const skip=page.getByRole('button',{name:'仅更新原套餐（1 套）'});
 await skip.waitFor();
 await page.locator('[data-erp-filter="conflict"]').click();
 await page.waitForFunction(()=>document.querySelectorAll('#erp-match-results .erp-badge.conflict').length===2);
 assert.match(await page.locator('#erp-match-results').innerText(),/未上架[\s\S]*缺少有效 GoodID/);
 const mixed=(await native({action:'match_status'})).result.job;
 assert.deepEqual(mixed.conflictIds,['c0','c2']);
 const scanned=previewRequests.length,reads=(await control({})).result.reads.length;
 const decline=page.waitForEvent('dialog'),attempt=skip.click(),prompt=await decline;
 assert.match(prompt.message(),/跳过 2 套.*\n仅更新 1 套原套餐的配件和数量，不修复订单/);
 await prompt.dismiss();await attempt;
 assert.equal((await control({})).result.writes.length,baseline.writes.length);
 page.once('dialog',dialog=>dialog.accept());await skip.click();
 await page.getByText(/已核验 1 套，已跳过 2 套异常配置/).waitFor();
 const receipt=(await native({action:'match_status'})).result.job,after=(await control({})).result;
 assert.equal(receipt.id,mixed.id);assert.equal(receipt.phase,'partial');
 assert.deepEqual(receipt.unfinishedIds,['c0','c2']);assert.equal(previewRequests.length,scanned);
 assert.deepEqual(after.writes.slice(baseline.writes.length).map(([op])=>op),['save_bom']);
 assert.equal(after.reads.slice(reads).some(([op])=>op==='refresh_product'),false);
 await replaceParts('c2',originalC2);
 await control({orderRepair:true});
 await page.locator('#erp-match-retry').click();
 await page.locator('#erp-match-orders').waitFor();
 assert.deepEqual(previewRequests.at(-1).map(item=>item.configId),['c0','c2']);
 // 新组件只对预览已一致的 SKU 发修复，未上架行不参与。
 const orderStart=(await control({})).result.writes.length;
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-orders').click();
 await page.getByText(/ERP 已受理 1 个 SKU/).waitFor();
 assert.deepEqual((await control({})).result.writes.slice(orderStart).map(([op,p])=>[op,p.sku]),[['repair_orders','8002']]);
 await control({orderRepair:false});
 await control({availability:{8000:true}});await page.locator('#erp-match-retry').click();
 await page.waitForFunction(()=>document.querySelector('#erp-match-execute:not([hidden])'));
 assert.deepEqual(previewRequests.at(-1).map(item=>item.configId),['c0']);
 assert.equal((await control({})).result.writes.length,baseline.writes.length+2);
 // 混合批次即使筛选到复用行，默认仍只更新原套餐。未绑定项须单独确认。
 const start=(await control({orderRepair:true,adjustMatchedBom:'8000',unlinkSku:'8002'})).result.writes.length;
 await previewButton.click();
 const allPackages=page.locator('#erp-match-all');
 await allPackages.waitFor();await page.locator('[data-erp-filter="reuse"]').click();
 await page.locator('.erp-badge.reuse').waitFor();
 const confirmUpdate=page.waitForEvent('dialog'),applyUpdate=skip.click(),updatePrompt=await confirmUpdate;
 assert.match(updatePrompt.message(),/不修复订单。跳过 1 套待新建或复用的配置/);
 await updatePrompt.accept();await applyUpdate;
 await page.getByText(/已跳过 1 套待新建或复用的配置/).waitFor();
 assert.equal(executionRequests.at(-1).updateOnly,true);
 assert.deepEqual((await control({})).result.writes.slice(start).map(([op])=>op),['save_bom']);
 assert.deepEqual((await native({action:'match_status'})).result.job.unfinishedIds,['c2']);
 await control({adjustMatchedBom:'8000'});await previewButton.click();await allPackages.waitFor();
 page.once('dialog',d=>d.accept());await allPackages.click();
 await notice.getByText(/本次 ERP 匹配已全部完成/).waitFor();
 assert.deepEqual((await control({})).result.writes.slice(start).map(([op])=>op),['save_bom','save_bom','link_sku']);
 assert.equal(executionRequests.some(payload=>payload.repairOrders),false);
 assert.equal(executionRequests.filter(payload=>payload.repairOnly).length,1);
 // 所有套餐已一致时，不引导点击订单修复，重新预览也不能触发写入。
 const completeWrites=(await control({})).result.writes.length;
 await previewButton.click();await page.getByText(/原套餐均已一致，无需操作/).waitFor();
 assert.equal(await executeButton.isVisible(),false);
 assert.equal((await control({})).result.writes.length,completeWrites);
 // 完全一致时的单独订单修复走终态清屏路径，必须显示已受理 SKU 数和后续核对位置。
 page.once('dialog',dialog=>dialog.accept());await page.locator('#erp-match-orders').click();
 await notice.getByText(/ERP 已受理 3 个 SKU 的订单修复.*ERP 订单页/).waitFor();
 assert.deepEqual((await control({})).result.writes.slice(completeWrites).map(([op,p])=>[op,p.sku]),[['repair_orders','8000'],['repair_orders','8001'],['repair_orders','8002']]);
 assert.equal(executionRequests.at(-1).repairOnly,true);
 // 真实勾选界面接入离线 JSONL 组件。直接点击必须只发直接指令，不得弹窗确认或暗跑预览。
 await control({adjustMatchedBom:'8000',resetSku:'8002'});
 const beforeDirect=(await control({})).result,actionStart=matchingActions.length;
 const confirmations=[];
 page.on('dialog',async dialog=>{confirmations.push(dialog.message());await dialog.dismiss();});
 const direct=page.getByRole('button',{name:'直接匹配（更新和新建）',exact:true});
 await direct.waitFor();
 const shot=async name=>{
  if(process.env.ERP_SHOTS)await page.locator('dialog[open]:has(#erp-match-direct)').screenshot({path:join(process.env.ERP_SHOTS,name+'.png')});
 };
 if(process.env.ERP_SHOTS)await notice.waitFor({state:'hidden'});
 await shot('entry');
 // 在同一事件循环重复触发，只能提交一次。
 await direct.evaluate(button=>{button.click();button.click();});
 await notice.getByText(/新建 1 套 · 更新 1 套 · 已一致 1 套/).waitFor();
 await shot('mixed');
 const afterDirect=(await control({})).result;
 assert.deepEqual(afterDirect.writes.slice(beforeDirect.writes.length).map(([op])=>op),
  ['save_bom','get_code','create_package','save_bom','set_bom_type','link_sku','repair_link']);
 assert.deepEqual(matchingActions.slice(actionStart).filter(op=>['match_preview','match_execute','match_direct'].includes(op)),['match_direct']);
 // 保留同名套餐时禁止自动复用，重试仅包含未完成项。
 await control({unlinkSku:'8002'});await direct.click();
 await page.getByText(/已核验 2 套，异常 1 套/).waitFor();
 await page.locator('#erp-match-retry').click();
 await page.getByText(/已核验 0 套，异常 1 套/).waitFor();
 assert.deepEqual((await native({action:'match_status'})).result.job.items.map(row=>row.configId),['c2']);
 assert.equal((await control({})).result.writes.length,afterDirect.writes.length);
 assert.deepEqual(confirmations,[]);
 assert.deepEqual(errors,[]);assert.equal(stderr,'');console.log(JSON.stringify({ok:true,settingsTabs:true,extrasMergedSaved:true,noAutomaticSkuReads:true,backgroundEditing:true,closeConfirmation:true,costLock:true,readRetry:true,unknownWriteReviewed:true,serialRequests:true,inlineCancel:true,autoCleared:true,legacyClearFallback:true,validationRowsAndLocate:true,skipConflicts:true,retryOnlyUnfinished:true,queueRoot}));
}finally{await browser.close();worker.stdin.end();worker.kill();}
