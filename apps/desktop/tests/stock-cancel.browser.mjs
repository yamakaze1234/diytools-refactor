/** 真实库存历史、ERP 弹窗和勾选清单，仅使用内存回执与合成配置。 */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage();
 page.setDefaultTimeout(3500);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost')return route.abort();
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<main></main><dialog></dialog>'});
  if(!/^\/[\w-]+\.js$/.test(pathname))return route.abort();
  return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../public/workbench'+pathname,import.meta.url))});
 });
 async function mount(){
  await page.goto('http://localhost/');
  await page.evaluate(async()=>{
   const {openInventoryCheck}=await import('/inventory-check-ui.js');
   const {stockHistory}=await import('/inventory-check-history.js');
   const {createErpMatchingUi}=await import('/erp-matching-ui.js');
   const history=stockHistory('intel'),dialog=document.querySelector('dialog');
   const configs=Array.from({length:23},(_,i)=>({id:'c'+i,name:'配置'+i,shopId:'intel',product:'整机',productId:'p',spu:'100',skuId:String(300+i)}));
   const ids=configs.map(c=>c.id),live=configs.slice(0,22);
   if(!history.read().length)history.save({id:'test',shopId:'intel',savedAt:new Date().toISOString(),tasks:[],configs,matching:{jobId:'old',unknown:true,remaining:23,ids,queued:[]}});
   const old={id:'old',recordId:'stock-test',phase:'stopped',direct:true,mode:'rematch',active:false,updateOnly:true,total:23,verifiedCount:0,reviewCount:0,finished:0,remainingCount:23,unfinishedIds:ids,resumeShop:'76',resumeIds:ids,resumeReady:true,resumeRevision:'v1',items:ids.map(configId=>({configId,state:'pending'}))};
   let job=null,view;
   window.fixture={history,old,running(){job={...old,phase:'running',active:true,resumeIds:[]};}};
   window.calls=[];
   const ui=createErpMatchingUi({
    openDialog(_,html){dialog.innerHTML=html;dialog.showModal();},closeDialog:()=>dialog.close(),
    errorText:e=>e.message,selectedIds:()=>[],resumeScope:()=>({shop:'76',ids:new Set(live.map(c=>c.id)),history}),
    onStockChange:()=>view.drawHistory(),
    async request({action,payload}){
     calls.push(action+':'+(payload?.reviewCommand||''));
     if(action==='status')return {connected:true,supportsShopMatching:true,supportsDirectUpdate:true};
     if(action==='match_recover'&&payload.reviewCommand==='list')return {reviews:[{jobId:'old',recordId:'stock-test',revision:'v1',shopId:'76',remaining:23,count:0,createdAt:1700000000}]};
     if(action==='match_recover'&&payload.reviewCommand==='open')job=old;
     else if(action==='match_stop')job=old;
     else if(action==='match_clear')job=null;
     else if(action!=='match_status')throw Error('意外请求 '+action);
     return {job:structuredClone(job),supportsReviewQueue:true,supportsBindingScan:true};
    }
   });
   view=openInventoryCheck({root:document.querySelector('main'),esc:String,shop:{id:'intel',name:'英特尔'},getConfigs:()=>[],getCosts:()=>[],getCatalog:()=>[],load:async()=>{},getShopLinkCount:()=>1,
    matchingConfigs:()=>live,erpShopId:'76',openMatching:()=>ui.open(false),rematch:p=>ui.startBackgroundRematch(p),toast:t=>{throw Error(t);}});
  });
  await page.click('#stock-history-tab');
 }
 await mount();
 const button=page.locator('#stock-history [data-stock-rematch]');
 assert.match(await button.innerText(),/未处理 23/);
 await button.click();
 await page.getByText(/当前店铺配置列表缺少 1 套/).waitFor();
 // 关闭窗口只收起任务，不能把停止或仅查看当作明确取消。
 await page.click('#erp-match-close');
 assert.match(await button.innerText(),/未处理 23/);
 await button.click();
 await page.click('#erp-match-cancel');
 await page.click('#erp-match-close');
 for(let i=0;i<2;i++){
  if(i)await mount();
  assert.match(await button.innerText(),/勾选匹配.*22 套.*跳过 1 套/);
  await button.click();
  await page.waitForSelector('.stock-match-picker[open]');
  await page.click('.stock-match-picker [data-close]');
  assert.ok(!(await page.evaluate(()=>calls)).some(a=>/^match_(preview|direct|execute)/.test(a)));
 }
 // 旧回执仍可查询，但不允许通过历史列表再提交。
 await page.click('#stock-erp-tasks');
 await page.click('#erp-review-list');
 await page.click('#erp-review-open');
 await page.getByText(/原任务已取消，仅供查看/).waitFor();
 assert.ok(await page.isDisabled('#erp-match-resume'));
 assert.match(await button.innerText(),/勾选匹配/);
 assert.ok(!(await page.evaluate(()=>calls)).some(a=>/^match_(preview|direct|execute)/.test(a)));
 // 验证进行中、未决和换批保护，以及部分完成时只放回未执行和未勾选项。
 const checks=await page.evaluate(async()=>{
  const {releaseStockMatch}=await import('/inventory-check-history.js');
  const {history,old}=fixture,scope={history,shop:'76'};
  const task={...old,id:'second',total:2,verifiedCount:1,unfinishedIds:['c1'],resumeIds:['c1'],remainingCount:1};
  history.update('test',{matching:{jobId:'second',unknown:true,ids:['c0','c1'],queued:['c2']}});
  const rejected=[{active:true},{reviewCount:1},{phase:'needs_review'},{id:'old'},{resumeIds:['c0']}]
   .every(change=>!releaseStockMatch({...task,...change},scope)&&history.read()[0].matching.unknown);
  return [rejected,releaseStockMatch(task,scope),history.read()[0].matching.ids];
 });
 assert.deepEqual(checks,[true,true,['c1','c2']]);
 // 运行中必须确认取消，收到停止终态后才能清空会话并重新勾选。
 await page.evaluate(()=>localStorage.removeItem('diy-stock-replace-history-v1:intel'));
 await mount();
 await page.evaluate(()=>fixture.running());
 await button.click();
 await page.click('#erp-match-cancel');
 assert.equal(await page.evaluate(()=>fixture.history.read()[0].matching.unknown),true);
 await page.click('#erp-match-confirm-stop');
 await page.click('#erp-match-close');
 assert.match(await button.innerText(),/勾选匹配.*22 套/);
 assert.deepEqual(await page.evaluate(()=>calls.filter(a=>!['status:','match_status:'].includes(a))),['match_stop:','match_clear:']);
 assert.deepEqual(errors,[]);
 console.log('库存旧回执取消、重开及刷新后仅展示有效勾选项通过');
}finally{await browser.close();}
