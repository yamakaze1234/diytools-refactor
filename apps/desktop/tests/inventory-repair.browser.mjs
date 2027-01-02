// 浏览器只载入本地模块，使用一次性 IndexedDB 验证取消、图种确认和重开回读。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage(),errors=[],unexpected=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.setDefaultTimeout(4000);
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost'||route.request().method()!=='GET'){unexpected.push(pathname);return route.abort();}
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<main></main>'});
  if(!/^\/(tests|public\/workbench)\/[\w-]+\.m?js$/.test(pathname)){unexpected.push(pathname);return route.abort();}
  return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('..'+pathname,import.meta.url))});
 });
 await page.goto('http://localhost/');
 await page.evaluate(async()=>{
  const {sample}=await import('/tests/inventory-sample.mjs');
  const {openStockRepair}=await import('/public/workbench/inventory-repair.js');
  const {createReplaceStore}=await import('/public/workbench/detail-replace-store.js');
  const d=sample()[0],configs=d.rows.slice(2,4),store=createReplaceStore('intel');
  const row={configs,id:'r',shopId:'intel',stockOwner:'scope',nasPlanId:'original',operationIds:['op']};
  const api={owner:()=>'scope',receipt:async()=>({kind:'configurations',shop_id:'intel',operation_id:'op',
   changes:configs.map(c=>({configuration_id:c.id,version:c.nasVersion}))}),
   reader:()=>({store,allowed:()=>true,dirty:()=>[],shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),
    read:async()=>({product:d.p,full:d.rows,record:d.rec,load:async()=>{},verify:async()=>{}})})};
  window.preview=()=>openStockRepair({root:document.querySelector('main'),api,scope:'scope',shopId:'intel',id:'r',
   history:{get:async()=>row,getSnapshots:async()=>configs}});
  window.jobs=()=>store.listJobs('intel');
 });
 await page.evaluate(()=>preview());
 const button=page.getByText('仅生成待执行任务');
 assert.equal(await page.locator('select').inputValue(),'');
 assert.ok(await button.isDisabled());
 await page.getByText('取消').click();
 await page.locator('dialog').waitFor({state:'detached'});
 assert.deepEqual(await page.evaluate(()=>jobs()),[]);
 await page.evaluate(()=>preview());
 await page.locator('select').selectOption('sku');
 assert.ok(await button.isDisabled());
 await page.locator('input').check();await button.click();
 await page.getByText(/已生成 1 个链接/).waitFor();
 await page.reload();
 const job=await page.evaluate(async()=>{
  const {createReplaceStore}=await import('/public/workbench/detail-replace-store.js');
  return (await createReplaceStore('intel').listJobs('intel'))[0];
 });
 assert.deepEqual(job.targetConfigsByPid.link0,['link0-c3','link0-c4']);
 assert.ok(!job.wantDetail&&job.wantSku&&job.links[0].status==='queued');
 assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
 console.log('原选区补建预览取消、图种确认、重开回读及无外部请求通过');
}finally{await browser.close();}
