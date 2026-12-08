import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
let settings={mode:'cloud',path:'',sheet:'库存数据',goodsColumn:54,taxColumn:67},calls=[],fail=false,cancelPick=false;
const server=createServer(async(req,res)=>{try{
 if(req.url==='/'||req.url.startsWith('/?')){res.setHeader('content-type','text/html');res.end(`<meta charset="UTF-8"><button id="erp-sync">ERP 同步</button><span id="erp-last"></span><dialog id="dialog"></dialog><script type="module">import {bindErpSync} from '/workbench/erp-ui.js';window.messages=[];window.received=[];window.paused=0;window.workbenchPauseCloud=async()=>paused++;let component=new URLSearchParams(location.search).get('runtime');const rejectApply=component==='apply-outdated';if(rejectApply)component='ready';window.runtimeCalls=[];
 if(component)window.workbenchErpRuntime=async action=>{
  runtimeCalls.push(action);if(action==='install')component='ready';
  return {status:component,hasLocal:component!=='missing'};
 };
 const fixtureRuntime=component?{nas:true,sharedCosts:true,erpStatus:async()=>({}),
  sqlRequest:async route=>{
   if(route==='credentials'){
    if(component==='missing')throw Error('当前缺组件');
    return {saved:true,settings:{server:'fixture',port:1433,database:'fixture',user:'reader',encrypt:true,trustServerCertificate:false}};
   }
   if(component!=='ready'||rejectApply&&route==='apply')throw Object.assign(Error('旧组件'),{code:'ERP_WORKER_OUTDATED'});
   return {id:'fixture-erp',total:1,matched:1,unmatched:0,unknown:0,changes:rejectApply?[{goodsId:'1',name:'fixture',before:1,after:2}]:[]};
  },
  costRequest:async()=>({mode:'nas',path:'fixture.xlsx',sheet:'fixture',goodsColumn:1,taxColumn:2})}:{};
 const ui=bindErpSync({...fixtureRuntime,context:()=>received.length,operator:()=>"fixture",flush:async()=>{},hasPending:()=>false,receive:async v=>received.push(v),toast:m=>messages.push(m),openDialog:(title,html)=>{const d=document.querySelector('dialog');d.innerHTML='<div class="dialog-title"><h2>'+title+'</h2></div><div id="dialog-body">'+html+'</div>';if(!d.open)d.showModal();}},()=>{document.querySelector('dialog').close();window.sqlOpened=true;});window.ready=true;</script>`);return;}
 if(req.url.startsWith('/api/')){let body='';for await(const b of req)body+=b;const input=body?JSON.parse(body):null;calls.push({path:req.url,input});res.setHeader('content-type','application/json');if(req.url==='/api/erp-sync/status'){res.end('{}');return;}if(req.url.endsWith('/credentials')){res.end(JSON.stringify({saved:true,settings:{server:'fixture',port:1433,database:'fixture',user:'reader',encrypt:true,trustServerCertificate:false},password:'fixture-only'}));return;}if(req.url==='/api/sql-sync/preview'){res.end(JSON.stringify({id:'erp-1',source:{server:'fixture',port:1433,database:'fixture'},total:1,matched:1,unmatched:0,unknown:0,changes:[{goodsId:'1',name:'fixture',before:1,after:2}]}));return;}if(req.url.endsWith('/cost-file')){res.end(JSON.stringify(cancelPick?{cancelled:true}:{path:'D:/ExampleWorkbooks/样例成本表.xlsb'}));return;}if(req.url.endsWith('/settings')){if(input)settings=input;res.end(JSON.stringify(settings));return;}if(fail){res.statusCode=400;res.end(JSON.stringify({error:'云端成本已变化，请重新读取'}));return;}res.end(JSON.stringify(req.url.endsWith('/apply')?{ok:true,revision:9}:{id:'preview-1',total:12800,matched:2,changed:1,elapsedMs:900,examples:[{goodsId:'123',before:100,after:200,overridePreserved:true}],invalidCount:1,invalid:[{goods_id:'96480',reason:'含税成本无有效缓存值'}]}));return;}
 res.setHeader('content-type','text/javascript');res.end(await readFile(new URL('../public'+req.url,import.meta.url)));
 }catch(e){res.statusCode=500;res.end(String(e));}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage({viewport:{width:1160,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(`http://127.0.0.1:${server.address().port}/`);await page.waitForFunction(()=>window.ready);
 for(const file of ['style.css','workbench-ui.css','workbench-simple.css','desktop-layout.css','ui-polish.css'])await page.addStyleTag({content:await readFile(new URL('../public/workbench/'+file,import.meta.url),'utf8')});
 await page.click('#erp-sync');await page.locator('#cost-read').waitFor();await page.waitForFunction(()=>!document.querySelector('#sql-read').disabled);
 assert.deepEqual(await page.locator('.erp-sync-heading h3').allTextContents(),['ERP 库存同步','核算成本更新']);assert.equal(await page.locator('#cost-open-sql').count(),0);
 await page.locator('[value="nas"]').check();await page.click('#cost-choose-file');await page.waitForFunction(()=>document.querySelector('#cost-file-path').value.includes('.xlsb'));
 await page.click('#sql-read');await page.locator('#sql-apply').waitFor({state:'visible'});assert.equal(await page.locator('#cost-read').isVisible(),true);assert.equal(await page.locator('#cost-file-path').inputValue(),'D:/ExampleWorkbooks/样例成本表.xlsb');
 await page.click('#sql-apply');await page.waitForFunction(()=>document.querySelector('#sql-apply-message').textContent.includes('ERP 库存与成本已更新'));assert.equal(await page.locator('#dialog').isVisible(),true);
 await page.click('#cost-read');await page.locator('#cost-apply').waitFor({state:'visible'});await page.click('#cost-apply');await page.waitForFunction(()=>document.querySelector('#cost-sync-message').textContent.includes('已保存到本机'));assert.equal(await page.locator('#sql-preview-refresh').isVisible(),true);
 await page.click('#sql-preview-refresh');await page.waitForFunction(()=>!document.querySelector('#sql-read').disabled);assert.equal(await page.locator('#cost-file-path').inputValue(),'D:/ExampleWorkbooks/样例成本表.xlsb');
 if(process.env.UI_CAPTURE)await page.locator('#dialog').screenshot({path:process.env.UI_CAPTURE+'-desktop.png'});
 await page.setViewportSize({width:480,height:950});assert.equal(await page.evaluate(()=>document.querySelector('#dialog').scrollWidth<=document.querySelector('#dialog').clientWidth),true);assert.deepEqual(errors,[]);
 if(process.env.UI_CAPTURE)await page.locator('#dialog').screenshot({path:process.env.UI_CAPTURE+'-inline.png'});
 for(const mode of ['outdated','missing','unavailable']){
  const runtime=await browser.newPage();
  try{
   await runtime.goto(`http://127.0.0.1:${server.address().port}/?runtime=${mode}`);
   await runtime.click('#erp-sync');
   await runtime.locator('#cost-read').waitFor();
   assert.equal(await runtime.getByRole('button',{name:/选用原工作台保存的连接/}).count(),0);
   assert.equal(await runtime.locator('#cost-read').isEnabled(),true);
   const banner=runtime.locator('#erp-stock-content [data-runtime-banner]'),read=runtime.locator('#sql-read');
   const oldWorker=/当前本机 ERP 组件版本过旧/;
   if(mode==='unavailable'){
    await runtime.waitForFunction(()=>!document.querySelector('#sql-read').disabled);
    assert.equal(await banner.isVisible(),false);
    await read.click();
    await banner.getByRole('button',{name:'重新检查并一键更新'}).waitFor();
    assert.match(await runtime.locator('#sql-message').textContent(),oldWorker);
   }else await banner.getByRole('button',{name:mode==='missing'?'一键安装组件':'一键更新组件'}).waitFor();
   assert.equal(await read.isDisabled(),true);
   assert.equal(await runtime.locator('#cost-read').isEnabled(),true);
   await banner.getByRole('button').click();
   await runtime.waitForFunction(()=>!document.querySelector('#sql-read').disabled&&document.querySelector('#sql-server').value==='fixture');
   assert.match(await banner.textContent(),/组件已更新/);
   assert.equal(await banner.getAttribute('data-status'),'ready');
   assert.doesNotMatch(await runtime.locator('#sql-message').textContent(),oldWorker);
   if(mode==='unavailable')assert.match(await runtime.locator('#sql-message').textContent(),/已保存本机加密连接/);
   assert.deepEqual(await runtime.evaluate(()=>runtimeCalls),['check','install','check']);
   await read.click();
   await runtime.locator('#sql-apply').waitFor();
  }finally{await runtime.close();}
 }
 await page.goto(`http://127.0.0.1:${server.address().port}/?runtime=apply-outdated`);
 await page.click('#erp-sync');
 await page.click('#sql-read');await page.click('#sql-apply');
 await page.getByRole('button',{name:'重新检查并一键更新'}).click();
 await page.getByText('ERP 组件已更新。请点「重新读取」生成新预览，再确认应用。',{exact:true}).waitFor();
 assert.equal(await page.locator('#sql-apply').isDisabled(),true);
 assert.equal(await page.locator('#sql-preview-refresh').isEnabled(),true);
 console.log(JSON.stringify({status:'passed',inlineErpAndCost:true,runtimeGuard:true,oldWarningCleared:true,rejectedPreviewRequiresReread:true,settingsPreservedAcrossErpPreview:true,applyWithoutNavigation:true,narrowLayout:true,pageErrors:errors}));
}finally{await browser.close();await new Promise(r=>server.close(r));}
