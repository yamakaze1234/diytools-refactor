// 使用已构建的真实桌面宿主、iframe 与本地桥接。仅替换 Tauri IPC，不接触用户目录和 API。
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

async function openDesktop(t,indexReply){
 const browser=await chromium.launch({channel:'msedge',headless:true,args:['--proxy-server=http://127.0.0.1:1']});
 t.after(()=>browser.close());
 const page=await browser.newPage({serviceWorkers:'block'});
 const root=new URL('../dist/',import.meta.url),origin='https://desktop.invalid';
 const calls=[],cancelled=[],writes=[],errors=[];
 const pending=Promise.withResolvers(),started=Promise.withResolvers();
 const result=(body,status=200)=>({status,body:JSON.stringify(body)});
 const summaries=Array.from({length:2570},(_,i)=>({
  id:'cfg-'+i,shopId:'jonsbo',nasVersion:'1',name:'配置 '+i,workspaceOrder:i,
  productId:'link-'+Math.floor(i/10),product:'合成链接 '+Math.floor(i/10),spu:String(100000+Math.floor(i/10)),
  skuId:String(800000+i),parts:[],actualGoodsIds:[],price:2000+i
 }));
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',route=>{
  const url=new URL(route.request().url()),file=new URL(url.pathname==='/'?'index.html':url.pathname.slice(1),root);
  if(url.origin!==origin||!file.href.startsWith(root.href))return route.abort();
  return route.fulfill({path:fileURLToPath(file)});
 });
 let me=0,catalog=0;
 await page.exposeFunction('fixtureInvoke',async(command,args)=>{
  if(command==='nas_identity_request')return result({session:{configured:true,authenticated:true,member:{uid:'operator',workspaceId:'fixture'}}});
  if(command==='nas_cancel_startup'){cancelled.push(args.startupId);return;}
  if(command!=='nas_native_request')return 1;
  if(args.route==='/settings')return result({configured:true,main_editor:true,endpoint_id:'fixture',acceptance:true});
  if(args.method!=='GET')writes.push(args.route);
  calls.push(args);
  const path=args.route.split('?')[0];
  if(path.endsWith('/me')){
   if(!indexReply&&++me===1){started.resolve();return pending.promise;}
   if(!indexReply&&me===2)return result({ok:false,error:'REQUEST_TIMEOUT'},504);
   return result({ok:true,uid:'operator',workspace_id:'fixture',shops:[{shop_id:'jonsbo',role:'viewer'}],
    shop_capabilities:{jonsbo:{data_source:'jonsbo_live'}}});
  }
  if(path.endsWith('/workspace-index')){
   if(indexReply)return indexReply(args,result,summaries);
   return result({ok:true,data:{revision:'1',summaries}});
  }
  if(path.endsWith('/workspace-catalog')){
   if(!indexReply&&++catalog===1)return result({ok:false,error:'REQUEST_TIMEOUT'},504);
   return result({ok:true,data:{shopSettings:{jonsbo:{}},costSource:[],sourceCatalog:[]}});
  }
  return result({ok:true,data:[]});
 });
 await page.addInitScript(()=>{
  window.isTauri=true;
  window.events=[];
  // 观察登录页真实进度，不替换计时器或重试逻辑。
  window.progress=[];
  new MutationObserver(records=>{
   for(const record of records)if(record.target.id==='login-message'){
    const text=record.target.textContent;
    if(text.includes('配置索引')&&text!==window.progress.at(-1))window.progress.push(text);
   }
  }).observe(document,{subtree:true,childList:true});
  window.addEventListener('message',e=>window.events.push(e.data?.type));
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
   transformCallback:()=>1,unregisterCallback:()=>{},convertFileSrc:()=>location.origin,
   invoke:(command,args)=>window.fixtureInvoke(command,args)};
 });
 page.setDefaultTimeout(20000);
 await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
 const frame=page.frameLocator('.legacy-workbench-frame');
 return {page,frame,calls,cancelled,writes,errors,pending,started,result};
}

test('桌面乔思伯 2570 套：取消在途和退避，迟到响应不覆盖自动恢复后的首屏',async t=>{
 const {page,frame,calls,cancelled,writes,errors,pending,started,result}=await openDesktop(t);
 const retry=frame.getByRole('button',{name:'重新载入'});
 await retry.waitFor();
 // 确定第一个 HTTP 已发出，避免把取消导入模块误作取消读取。
 await started.promise;
 assert.equal(calls.filter(c=>c.route.endsWith('/me')).length,1);
 await retry.click();
 await frame.getByText(/账号信息读取超时/).waitFor();
 assert.deepEqual(cancelled,[calls[0].startupId]);
 await retry.click();
 await frame.getByText(/店铺目录读取超时/).waitFor();
 await page.waitForFunction(()=>window.events.includes('workbench-ready'));
 pending.resolve(result({ok:false,error:'UNAUTHENTICATED'},401));
 await frame.locator('#config-list [data-product-toggle="link-0"]').waitFor();
 assert.equal(calls.filter(c=>c.route.includes('workspace-catalog')).length,2);
 assert.equal(calls.filter(c=>c.startupId&&c.route.endsWith('/me')).length,3);
 assert.equal(calls.filter(c=>c.route.includes('workspace-index')).length,1);
 const ids=calls.map(c=>c.startupId).filter(Boolean);
 assert.equal(new Set(ids).size,ids.length);
 assert.equal(await page.locator('.legacy-workbench-error').count(),0);
 assert.equal(await page.evaluate(()=>window.events.includes('workbench-error')),false);
 assert.deepEqual(errors,[]);
 assert.deepEqual(writes,[]);
});

// 用真实桥接记录每个 GET 的协议和发出时刻，拒绝在回退后重新获得两次等待。
const indexPath='/api/v1/operations/workspace-index?shop_id=jonsbo';
const pagePath=indexPath+'&index_format=page-v1';
for(const statuses of [[504,504,400,504],[504,504,400,200],[400,504,504,200],[400,504,504,504],[504,400,504,200]]){
 test('桌面首页协议共用预算 '+statuses.join(','),async t=>{
  const requests=[],times=[];
  const {page,frame,writes,errors}=await openDesktop(t,(args,result,summaries)=>{
   times.push(Date.now());
   requests.push([args.method,args.route]);
   const status=statuses[requests.length-1]??504;
   return status===200?result({ok:true,data:{revision:'1',summaries}}):
    result({ok:false,error:status===400?'INVALID_REQUEST':'REQUEST_TIMEOUT'},status);
  });
  await page.waitForFunction(()=>window.events.some(e=>['workbench-ready','workbench-error'].includes(e)));
  const success=statuses.at(-1)===200;
  assert.deepEqual(await page.evaluate(()=>window.events.filter(e=>['workbench-ready','workbench-error'].includes(e))),
   [success?'workbench-ready':'workbench-error']);
  if(success){
   await frame.locator('#config-list [data-product-toggle="link-0"]').waitFor();
   assert.equal(await page.locator('.legacy-workbench-error').count(),0);
  }else{
   await page.locator('.legacy-workbench-error').waitFor();
   assert.match(await page.locator('.legacy-workbench-error').innerText(),/读取 NAS 数据超时/);
  }
  const fallback=statuses.indexOf(400);
  assert.deepEqual(requests,statuses.map((_,i)=>['GET',i<=fallback?pagePath:indexPath]));
  const progress=await frame.locator('body').evaluate(()=>window.progress);
  const gaps=times.slice(1).map((time,i)=>time-times[i]);
  t.diagnostic(JSON.stringify({gaps,progress}));
  assert.ok(gaps.splice(fallback,1)[0]<900,'协议协商应立即回读');
  assert.ok(gaps[0]>=950&&gaps[0]<1900&&gaps[1]>=1950&&gaps[1]<3000);
  assert.deepEqual(progress,[
   '配置索引读取超时，1 秒后重试（2/3）…','正在重新读取配置索引（2/3）…',
   '配置索引读取超时，2 秒后重试（3/3）…','正在重新读取配置索引（3/3）…'
  ]);
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
 });
}

test('桌面分页首屏已用一次重试，第二页仍有完整预算且不回读首页',async t=>{
 const paths=[],snapshot='a'.repeat(64);
 const {page,errors,writes}=await openDesktop(t,(args,result,summaries)=>{
  paths.push(args.route);
  if([1,3,4].includes(paths.length))return result({ok:false,error:'REQUEST_TIMEOUT'},504);
  const offset=paths.length===2?0:1500,next=offset===0?1500:null;
  return result({ok:true,data:{revision:'1',summaries:summaries.slice(offset,next??summaries.length),
   indexPage:{format:'page-v1',shop:'jonsbo',snapshot,total:summaries.length,offset,next}}});
 });
 await page.waitForFunction(()=>window.events.includes('workbench-ready'));
 const second=pagePath+'&index_offset=1500&index_snapshot='+snapshot;
 assert.deepEqual(paths,[pagePath,pagePath,second,second,second]);
 assert.deepEqual(errors,[]);
 assert.deepEqual(writes,[]);
});
