// 使用本机 Edge、真实任务条和合成双端回执，输出浅色、深色和完成态截图。
import assert from 'node:assert/strict';
import {readFile, mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {chromium} from 'playwright';

const output=process.argv[2];
assert.ok(output,'需要指定隔离证据目录');
await mkdir(output,{recursive:true});
const root=new URL('../public/workbench/',import.meta.url);
const server=createServer(async (req,res)=>{
 if(req.url==='/'){
  res.setHeader('content-type','text/html; charset=utf-8');
  res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/pending-image-bar.css"><section id="pending-image-bar" hidden></section>');
  return;
 }
 const path=req.url?.slice(1);
 if(!/^[\w-]+\.(js|css)$/.test(path)){res.writeHead(404).end();return;}
 try{
  const contents=await readFile(new URL(path,root));
  res.setHeader('content-type',path.endsWith('.js')?'application/javascript; charset=utf-8':'text/css; charset=utf-8');
  res.end(contents);
 }catch{res.writeHead(404).end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try{
 browser=await chromium.launch({channel:'msedge',headless:true,args:['--disable-gpu','--renderer-process-limit=1']});
 const context=await browser.newContext({viewport:{width:1150,height:650}});
 const page=await context.newPage();
 const errors=[];
 page.on('pageerror',err=>errors.push(err.message));
 await page.goto('http://127.0.0.1:'+server.address().port);
 await page.evaluate(async()=>{
  const {createPendingImageSync,mountPendingImageBar}=await import('/pending-image-bar.js');
  const uuid=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
  const rows=Array.from({length:24},(_,i)=>({productId:'test-'+i,productName:'合成链接 '+String(i+1).padStart(2,'0'),
   spu:String(900001+i),operationId:uuid(i),taskId:uuid(i),sourceDigest:'a'.repeat(32),settingsVersion:null,
   frozenAt:new Date().toISOString(),members:[{id:'config-'+i,spu:String(900001+i),skuId:String(910001+i),version:'2',name:'配置 1'}]}));
  const current=new Map(rows.map(row=>[row.productId,row])),drafts=new Map([['intel',{price:9999}]]);
  const bad='test-2',calls=[];
  let release;
  const hold=new Promise(resolve=>release=resolve);
  const mocked={
   refresh:async()=>({freezes:[...current.values()],salesBatchVersion:3}),
   salesRecovery:async()=>{throw Error('正常收尾无需进入恢复');},
   salesPublish:async body=>{
    calls.push(body);
    if(body.mode==='reserve')return {operation_id:body.operation_id,shop_id:'intel',outcome:'prepared'};
    const results=body.products.map(row=>{
     const product=current.get(row.product_id);
     if(row.product_id===bad)return {product_id:bad,status:'failed',code:'LINK_IDENTITY_CHANGED',
      message:'链接的配置成员、SPU 或 SKU 身份已变化，请核对。'};
     if(body.mode==='finish')current.delete(row.product_id);
     return {product_id:row.product_id,status:body.mode==='finish'?'complete':'staged',digest:'c'.repeat(64),
      members:product.members.map(member=>({id:member.id,version:member.version})),addons:[]};
    });
    return {operation_id:body.operation_id,shop_id:'intel',results};
   },
   publishSheet:async ({productIds})=>{await hold;return {products:productIds};},
   settleSheet:async()=>({installed:true}),
  };
  function create(shop,actor=['test-workspace','test-user']){
   return createPendingImageSync(mocked,{shop,deployment:'isolated',storage:localStorage,viewStorage:sessionStorage,actor});
  }
  const controller=create('intel');
  controller.update(rows);
  const view=mountPendingImageBar(document.querySelector('#pending-image-bar'),controller,{autoDismissMs:60000});
  window.batchFixture={controller,view,release,calls,drafts,create,rows};
 });
 const bar=page.locator('#pending-image-bar');
 await bar.getByRole('button',{name:'展开清单'}).click();
 await bar.locator('#pending-image-all').check();
 await bar.getByRole('button',{name:'同步至销售端 (24)',exact:true}).waitFor();
 await bar.getByRole('button',{name:'待同步 (24)',exact:true}).waitFor();
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>document.documentElement.dataset.workbenchTheme=theme,theme);
  await page.screenshot({path:resolve(join(output,'24-links-'+theme+'.png'))});
 }
 await bar.getByRole('button',{name:'同步至销售端 (24)',exact:true}).click();
 await bar.getByText(/正在写入并核验/).waitFor();
 assert.equal(await bar.locator('progress').getAttribute('value'),'0');
 await page.screenshot({path:resolve(join(output,'24-links-verifying.png'))});
 await page.evaluate(()=>window.batchFixture.release());
 await bar.getByText(/已同步 23 条链接和本机轻量维护表/).waitFor();
 await bar.getByRole('button',{name:'待同步 (1)',exact:true}).waitFor();
 await bar.getByRole('button',{name:'已同步 (23)',exact:true}).waitFor();
 assert.equal(await bar.locator('progress').getAttribute('value'),'96');
 await bar.getByText(/SPU 或 SKU 身份已变化/).waitFor();
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>document.documentElement.dataset.workbenchTheme=theme,theme);
  const contrast=await bar.locator('.pib-conflict small').evaluate(node=>{
   const rgb=x=>x.match(/\d+/g).slice(0,3).map(Number).map(v=>v/255)
    .map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
   const luminance=x=>rgb(x).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0)+0.05;
   const foreground=luminance(getComputedStyle(node).color),background=luminance(getComputedStyle(node.closest('tr')).backgroundColor);
   return Math.max(foreground,background)/Math.min(foreground,background);
  });
  assert.ok(contrast>=4.5,theme+' 冲突文案对比度 '+contrast);
  await page.screenshot({path:resolve(join(output,'24-links-result-'+theme+'.png'))});
 }
 const isolation=await page.evaluate(()=>{
  const {create,rows,calls,drafts}=window.batchFixture;
  const other=create('gigabyte'),actor=create('intel',['test-workspace','another-user']);
  other.update([{...rows[2],productName:'其他店同编号'}]);
  other.select([rows[2].productId],true);
  return {otherDone:other.state.done.size,intelDone:create('intel').state.done.size,
   otherChecked:other.state.checked.size,actorChecked:actor.state.checked.size,draft:drafts.get('intel').price,
   stage:calls.filter(row=>row.mode==='stage').length,finish:calls.filter(row=>row.mode==='finish').length};
 });
 assert.deepEqual(isolation,{otherDone:0,intelDone:23,otherChecked:1,actorChecked:0,draft:9999,stage:24,finish:1});
 // 同一浏览器上下文共享持久记录，两页各有自己的控制器和勾选。
 const firstFinish=Promise.withResolvers(),dropReply=Promise.withResolvers(),cancel=Promise.withResolvers();
 const requests=[],recoverySettlements=[];
 let original;
 await context.exposeFunction('syntheticSales',async(mode,payload)=>{
  requests.push({mode,payload});
  if(mode==='stage')return {operation_id:payload.operation_id,shop_id:'intel',results:payload.products.map(row=>({
   product_id:row.product_id,status:'staged',digest:'a'.repeat(64),members:row.members.map(member=>({id:member.id,version:'2'})),addons:[],
  }))};
  if(mode==='reserve'){
   original=payload.operation_id;
   return {operation_id:original,shop_id:'intel',outcome:'prepared'};
  }
  if(mode==='finish'){firstFinish.resolve();await dropReply.promise;throw Error('合成断线，收尾未送达');}
  if(mode==='read')return {operation_id:original,shop_id:'intel',outcome:'prepared'};
  if(mode==='cancel'){
   await cancel.promise;
   return {operation_id:original,shop_id:'intel',outcome:'canceled'};
  }
  if(mode==='settle'){recoverySettlements.push(payload);return {installed:true};}
 });
 await page.reload();
 const otherPage=await context.newPage();
 otherPage.on('pageerror',err=>errors.push(err.message));
 await otherPage.goto('http://127.0.0.1:'+server.address().port);
 for(const [window,index] of [[page,0],[otherPage,1]]){
  await window.evaluate(async index=>{
   const {createPendingImageSync,mountPendingImageBar}=await import('/pending-image-bar.js');
   const root=document.querySelector('#pending-image-bar');
   const rows=[0,1].map(i=>({productId:'resume-'+i,productName:'合成恢复 '+i,spu:'400'+i,operationId:crypto.randomUUID(),
    taskId:crypto.randomUUID(),sourceDigest:'ab'.repeat(16),settingsVersion:null,frozenAt:new Date().toISOString(),
    members:[{id:'c-'+i,spu:'400'+i,skuId:'500'+i,version:'2'}]}));
   const controller=createPendingImageSync({
    lock:run=>navigator.locks.request('diy-sales-sheet:recovery-isolated',run),
    refresh:async()=>({freezes:rows,salesBatchVersion:3}),
    salesPublish:body=>window.syntheticSales(body.mode,body),
    salesRecovery:(id,cancel)=>window.syntheticSales(cancel?'cancel':'read',id),
    publishSheet:async receipt=>({products:receipt.productIds}),
    settleSheet:(id,action)=>window.syntheticSales('settle',{id,action}),
   },{shop:'intel',deployment:'recovery-isolated',storage:localStorage,viewStorage:sessionStorage,actor:['fixture','same']});
   controller.update(rows);
   controller.select([rows[index].productId],true);
   const view=mountPendingImageBar(root,controller,{});
   window.recoveryStart=()=>{window.recoveryDone=controller.sync().finally(()=>view.render());};
   view.render();
  },index);
 }
 try{
  await page.evaluate(()=>window.recoveryStart());
  await firstFinish.promise;
  await otherPage.evaluate(()=>window.recoveryStart());
  await otherPage.waitForFunction(async()=> (await navigator.locks.query()).pending.some(lock=>lock.name==='diy-sales-sheet:recovery-isolated'));
  dropReply.resolve();
  await page.evaluate(()=>window.recoveryDone);
  await bar.getByText(/原销售操作状态尚未确认/).waitFor();
  await page.screenshot({path:resolve(join(output,'recovery-unknown.png'))});
  cancel.resolve();
  await otherPage.evaluate(()=>window.recoveryDone);
  await otherPage.locator('#pending-image-bar').getByText(/维护表已恢复/).waitFor();
  await otherPage.screenshot({path:resolve(join(output,'recovery-canceled-other-window.png'))});
  assert.deepEqual(requests.filter(row=>row.mode!=='settle').map(row=>row.mode),['stage','reserve','finish','read','cancel']);
  assert.deepEqual(recoverySettlements.map(row=>[row.id,row.action]),[[original,'inspect'],[original,'release'],[original,'rollback']]);
 }finally{dropReply.resolve();cancel.resolve();}
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({selected:24,verified:23,remaining:1,progress:96,contrast:'浅色和深色均至少 4.5:1',isolation,
  recovery:{sameAccountTwoWindows:true,finishRequests:1,originalOperationRestored:true}}));
}finally{
 await browser?.close();
 await new Promise(resolve=>server.close(resolve));
}
