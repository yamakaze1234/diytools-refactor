/** 库存和全店配件多任务验收：真实 React/业务页面，接口只使用合成数据。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {blankConfig} from '../public/workbench/core.js';
import {normalizeWorkspaceState} from '../public/workbench/shops.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5209';

const configs=Array.from({length:4},(_,i)=>{
 const product={id:`p${Math.floor(i/2)}`,name:`隔离链接${Math.floor(i/2)}`,shopId:'intel',spu:'',configs:[]};
 const c=blankConfig(null,product,`配置${i}`);c.id=`c${i}`;c.price=5000;return c;
});
let state=normalizeWorkspaceState({revision:1,updatedAt:new Date().toISOString(),configs,templates:[],sourceCatalog:[],costSource:[],caseGallery:[],shopSettings:{intel:{coupon:0}},logs:[]},[]);
state.configs.forEach((c,i)=>c.name='配置'+(i+1));
state.sourceCatalog=[{shopId:'intel',sourceId:'s-cpu',goodsId:'1001',name:'验收CPU',erp:800,tax:850},{shopId:'intel',sourceId:'s-memory',goodsId:'1002',name:'验收内存',erp:220,tax:240}];
state.sourceCatalog.push({shopId:'intel',sourceId:'new-cpu',goodsId:'2001',name:'替换CPU',erp:900,tax:950},{shopId:'intel',sourceId:'new-memory',goodsId:'2002',name:'替换内存',erp:330,tax:350});
state.costSource=state.sourceCatalog.map(p=>({...p,stockAvailable:p.goodsId.startsWith('2')?100:0}));
for(const c of state.configs){Object.assign(c.parts[0],state.sourceCatalog[0]);Object.assign(c.actualParts[0],state.sourceCatalog[0]);Object.assign(c.parts[3],state.sourceCatalog[1]);Object.assign(c.actualParts[3],state.sourceCatalog[1]);c.actualParts[3].qty=2;c.parts[0].upgrade='旧CPU文案';c.parts[3].upgrade='旧内存文案';}
// 同一链接的第一个编号不参与第一轮替换，用于核对只导变动配置时的真实文件名。
const otherCpu={...state.sourceCatalog[0],name:'配置零独立处理器',goodsId:'1003',sourceId:'zero-cpu'};
state.sourceCatalog.push(otherCpu);state.costSource.push({...otherCpu,stockAvailable:0});
const unchanged={...structuredClone(state.configs[0]),id:'c4',name:'配置0'};
for(const parts of [unchanged.parts,unchanged.actualParts]){Object.assign(parts[0],otherCpu);Object.assign(parts[3],state.sourceCatalog[3]);}
state.configs.push(unchanged);
async function exportedFiles(zip){
 const bytes=await fs.readFile(await zip.path()),files=[];
 for(let offset=0;bytes.readUInt32LE(offset)===0x04034b50;){
  const nameSize=bytes.readUInt16LE(offset+26),name=bytes.toString('utf8',offset+30,offset+30+nameSize);
  files.push(name);
  offset+=30+nameSize+bytes.readUInt16LE(offset+28)+bytes.readUInt32LE(offset+18);
 }
 return files;
}
let failStockSave=false;
const errors=[],requests=[],browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const topPage=await browser.newPage({viewport:{width:1500,height:1000},bypassCSP:true});let page=topPage;page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)});
 const html=(await fs.readFile(new URL('../public/workbench/index.html',import.meta.url),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;await import('/workbench/app.js');document.body.classList.remove('login-required');</script>`);
 await page.route('**/workbench/upgrade-tasks-fixture',r=>r.fulfill({contentType:'text/html',body:html}));
 const source=await fs.readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 await page.route('**/workbench/app.js',r=>r.fulfill({contentType:'text/javascript',body:source+`\nwindow.memoryProbe={snapshot:()=>structuredClone(state),selectForTest:ids=>{selected=new Set(ids);},close:()=>closeDialog()};`}));
 await page.route('**/catalog.json',r=>r.fulfill({json:[]}));
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname,payload=req.method()==='POST'?req.postDataJSON():null;requests.push({method:req.method(),path,ids:payload?.ids,operationId:payload?.operationId});let value={};
  if(failStockSave&&path==='/api/configs/batch'){failStockSave=false;await route.fulfill({status:503,json:{error:'合成保存失败'}});return;}
  if(path==='/api/workspace/index'){const {configs,...metadata}=state;value={revision:state.revision,updatedAt:state.updatedAt,metadata,summaries:configs.map(summaryOf)};}
  else if(path==='/api/configs/load')value={revision:state.revision,configs:state.configs.filter(c=>payload.ids.includes(c.id))};
  else if(path==='/api/state'&&req.method()==='GET')value=state;
  else if(path==='/api/state'&&req.method()==='POST'){state={...state,...Object.fromEntries(['caseGallery','configs','templates','sourceCatalog','costSource','shopSettings'].map(key=>[key,structuredClone(payload[key])])),revision:state.revision+1,updatedAt:new Date().toISOString()};value={...state,state:structuredClone(state)};}
  else if(['/api/configs/patch','/api/configs/batch'].includes(path)){const saved=payload.changes.map(c=>structuredClone(c.after));state.configs=state.configs.map(c=>saved.find(s=>s.id===c.id)||c);state.revision++;value={configs:saved,revision:state.revision,updatedAt:new Date().toISOString(),activityDelta:[]};}
  else if(path==='/api/cost-sync/settings')value=state.costSync||{mode:'cloud',path:'',sheet:'库存数据',goodsColumn:54,taxColumn:67};
  else if(path==='/api/price-changes/list')value={batches:[]};
  else if(path==='/api/session')value={defaultOperator:'内存隔离验收'};
  else if(path==='/api/native-cloud/status')value={configured:false,session:{configured:false,authenticated:false},checkpoint:{initialized:false}};
  else if(path==='/api/derived/status')value={images:[],running:false};
  await route.fulfill({json:value});
 });
 await page.goto(base+'/workbench/upgrade-tasks-fixture');await page.waitForFunction(()=>window.workbenchReady);
 await page.locator('[data-product-toggle="p0"] .link-arrow').click();await page.locator('[data-id="c0"]').click();



 const savedCount=()=>requests.filter(r=>r.method==='POST'&&['/api/configs/batch','/api/configs/patch'].includes(r.path)).length;
 const choose=async(prefix,oldName,newId)=>{
  if(prefix==='global'){await page.locator('#global-query').fill(oldName);await page.locator('[data-global-part]').click();}
  else {await page.locator('.stock-issue').filter({hasText:oldName}).locator('[data-stock-edit]').click();await page.locator('#stock-select-all').click();}
  await page.locator(`#${prefix}-new-query`).fill(newId);
  await page.locator(`#${prefix==='global'?'global-product-search':'stock-picker'} [data-product-id]`).click();
 };
 await page.locator('#global-batch-open').evaluate(button=>button.click());
 await choose('global','验收CPU','2001');await page.locator('#global-qty').fill('2');
 await page.locator('[data-global-link]').last().uncheck();
 await page.locator('#global-add-task').click();await choose('global','验收内存','2002');
 await page.locator('[data-global-link]').last().uncheck();
 await page.locator('[data-global-task="0"]').click();assert.equal(await page.locator('#global-qty').inputValue(),'2');assert.match(await page.locator('#global-product-search [data-product-picked]').innerText(),/替换CPU/);assert.equal(await page.locator('[data-global-link]').last().isChecked(),false);
 await page.locator('[data-global-task="1"]').click();assert.match(await page.locator('#global-product-search [data-product-picked]').innerText(),/替换内存/);
 await page.locator('#global-preview').click();assert.match(await page.locator('#global-status').innerText(),/2 条任务，将修改 2 套配置/);
 assert.match(await page.locator('#global-diff').innerText(),/实际配置 · CPU/);assert.match(await page.locator('#global-diff').innerText(),/展示配件 · 内存/);
 const baseline=structuredClone(state.configs),count=savedCount();
 await page.locator('#global-apply').click();await page.waitForFunction(()=>document.querySelector('#global-status').textContent.startsWith('已统一修改'));
 assert.equal(savedCount()-count,1);
 for(const c of state.configs.slice(0,2)){assert.equal(c.parts[0].goodsId,'2001');assert.equal(c.actualParts[0].goodsId,'2001');assert.equal(c.parts[3].goodsId,'2002');assert.equal(c.actualParts[3].goodsId,'2002');assert.equal(c.actualParts[3].qty,2);assert.equal(c.parts[3].qty,1);assert.equal(c.parts[0].qty,2);}
 assert.deepEqual(state.configs.slice(2),baseline.slice(2));
 await page.locator('#global-undo').click();await page.waitForFunction(()=>document.querySelector('#global-status').textContent.startsWith('已还原'));
 assert.deepEqual(state.configs.map(({shortName,...c})=>c),baseline.map(({shortName,...c})=>c));
 await choose('global','验收CPU','2001');await page.locator('#global-add-task').click();await choose('global','验收CPU','2002');await page.locator('#global-preview').click();assert.match(await page.locator('#global-status').innerText(),/冲突/);assert.equal(await page.locator('#global-apply').isDisabled(),true);
 await page.locator('[data-global-task-delete="1"]').click();await page.locator('#global-preview').click();assert.equal(await page.locator('#global-apply').isDisabled(),false);
 await page.locator('#global-qty').fill('3');assert.equal(await page.locator('#global-apply').isDisabled(),true);
 await page.evaluate(()=>window.memoryProbe.close());
 await page.locator('#product-stock-check').click();await page.waitForFunction(()=>document.querySelector('#stock-message')?.textContent.startsWith('检查完成'));
// 默认候选只显示有现货的同大类，关闭开关后才能搜索其他配件或缺货件。
 await page.locator('.stock-issue').filter({hasText:'验收CPU'}).locator('[data-stock-edit]').click();
 const choices=()=>page.locator('#stock-picker [data-product-id]').evaluateAll(nodes=>nodes.map(n=>n.dataset.productId));
 assert.deepEqual(await choices(),['new-cpu']);
 await page.locator('#stock-same').uncheck();
 assert.ok((await choices()).includes('new-memory'));
 await page.locator('#stock-available').uncheck();
 assert.ok((await choices()).includes('s-cpu'));
 await page.locator('#stock-same').check();await page.locator('#stock-available').check();

 await choose('stock','验收CPU','2001');await page.locator('#stock-display-name').fill('海报处理器');await choose('stock','验收内存','2002');
 await page.locator('[data-stock-task="0"]').click();assert.match(await page.locator('#stock-picker label.selected').innerText(),/替换CPU/);assert.equal(await page.locator('[data-stock-link]').isChecked(),true);assert.equal(await page.locator('#stock-display-name').inputValue(),'海报处理器');
 await page.locator('[data-stock-task="1"]').click();await page.locator('#stock-preview').click();assert.match(await page.locator('#stock-message').innerText(),/2 条任务，将修改 1 个链接、2 套配置/);
 assert.match(await page.locator('#stock-diff').innerText(),/展示配件 · CPU/);assert.match(await page.locator('#stock-diff').innerText(),/实际配置 · 内存/);
 assert.equal(await page.locator('#stock-export-scope').inputValue(),'changed');
 const preview=await page.locator('#stock-diff').innerText();
 await page.locator('#stock-export-scope').selectOption('all');
 await page.locator('#stock-sku-mode').selectOption('dedicated');
 await page.locator('[data-stock-layout="square"]').check();
 assert.equal(await page.locator('#stock-diff').innerText(),preview);
 assert.equal(await page.locator('#stock-apply').isEnabled(),true);
 await page.locator('#stock-export-scope').selectOption('changed');
 await page.locator('#stock-sku-mode').selectOption('padded');
 for(const width of [1300,760]){await page.setViewportSize({width,height:1000});for(const id of ['stock-task-tabs','stock-task-actions']){await page.locator('#'+id).scrollIntoViewIfNeeded();const box=await page.locator('#'+id).boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1);assert.equal(await page.locator('#'+id).evaluate(node=>node.scrollWidth-node.clientWidth),0);}}
 if(process.env.BATCH_TASK_SCREENSHOT){await page.setViewportSize({width:1300,height:1000});await page.locator('#stock-task-tabs').scrollIntoViewIfNeeded();await page.locator('#inventory-check-page').screenshot({path:process.env.BATCH_TASK_SCREENSHOT});}
 assert.match(await page.locator('#stock-diff').innerText(),/海报处理器（实际：替换CPU）/);
// 首次导图让 Canvas 编码失败，恢复真实编码后只重试 ZIP，确认配置只提交一次。
 await page.evaluate(()=>{
  window.originalStockEncoder=HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob=function(done){done(null);};
 });
 failStockSave=true;const stockCount=savedCount();await page.locator('#stock-apply').click();
 await page.getByRole('button',{name:'重试原保存并导出'}).waitFor();
 await page.locator('#stock-retry').click();
 await page.getByText(/修改已保存.*图片生成失败/).waitFor();
 await page.locator('#stock-retry:visible').waitFor();
 assert.match(await page.locator('#stock-message').innerText(),/修改已保存.*图片生成失败/);
 await page.locator('#stock-export-scope').selectOption('all');
 await page.evaluate(()=>{HTMLCanvasElement.prototype.toBlob=window.originalStockEncoder;});
 const [zip]=await Promise.all([page.waitForEvent('download'),page.locator('#stock-retry').click()]);
 assert.match(zip.suggestedFilename(),/^批量替换_\d{4}-\d{2}-\d{2}\.zip$/);
 assert.equal(await zip.failure(),null);
 // 库存替换导图沿用分层导出的两位文件编号；只导出变动项时保留原编号。
 const batch=zip.suggestedFilename().slice(0,-4);
 assert.deepEqual(await exportedFiles(zip),[
  batch+'/隔离链接0/sku图/02_配置1.png',batch+'/隔离链接0/sku图/03_配置2.png',batch+'/导出结果.json',
 ]);
 await page.waitForFunction(()=>document.querySelector('#stock-message').textContent.includes('导出 2/2'));

 assert.equal(savedCount()-stockCount,2);
 const attempts=requests.filter(r=>r.path==='/api/configs/batch').slice(-2);
 assert.ok(attempts[0].operationId);assert.equal(attempts[0].operationId,attempts[1].operationId);
 for(const id of ['c0','c1']){
  const c=state.configs.find(row=>row.id===id);
  assert.equal(c.parts[0].goodsId,'2001');assert.equal(c.actualParts[0].goodsId,'2001');assert.equal(c.parts[3].goodsId,'2002');assert.equal(c.actualParts[3].goodsId,'2002');assert.equal(c.actualParts[3].qty,2);assert.equal(c.parts[3].qty,1);
  assert.equal(c.parts[0].displayName,'海报处理器');assert.equal(c.actualParts[0].displayName,undefined);
 }
 for(const id of ['c2','c3','c4'])assert.deepEqual(state.configs.find(c=>c.id===id),baseline.find(c=>c.id===id));
 assert.equal(await page.locator('[data-stock-task]').count(),0);
 await choose('stock','配置零独立处理器','2001');
 await page.locator('#stock-preview').click();
 assert.match(await page.locator('#stock-message').innerText(),/1 个链接、1 套配置/);
 const [allZip]=await Promise.all([page.waitForEvent('download'),page.locator('#stock-apply').click()]);
 assert.equal(await allZip.failure(),null);
 const allBatch=allZip.suggestedFilename().slice(0,-4);
 assert.deepEqual(await exportedFiles(allZip),[
  allBatch+'/隔离链接0/sku图/01_配置0.png',allBatch+'/隔离链接0/sku图/02_配置1.png',
  allBatch+'/隔离链接0/sku图/03_配置2.png',allBatch+'/导出结果.json',
 ]);
 assert.deepEqual(errors,[]);console.log(JSON.stringify({status:'passed',checks:['global draft switch and independent link selection','global two replacements in one save','global undo','global conflicting tasks and delete','preview invalidation','stock draft switch','stock replaces display and actual in one save','stock current link scope','candidate filters and display alias','ZIP retry without a second save','1300/760px layout','completed queue reset','no page errors']}));
}finally{await browser.close();}
