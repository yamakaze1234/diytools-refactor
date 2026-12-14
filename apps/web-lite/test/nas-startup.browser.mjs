// 构建 Web Lite 后执行。所有 URL 由 Playwright 拦截，静态资源只取本工作树的构建目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

test('Web Lite 工作台耗尽才报错，手动重载清除红条并通知宿主',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true,args:['--proxy-server=http://127.0.0.1:1']});
 t.after(()=>browser.close());
 const page=await browser.newPage({serviceWorkers:'block'});
 const root=new URL('../dist/web/',import.meta.url);
 const origin='https://workbench.invalid';
 const reads=[],writes=[];
 await page.addInitScript(()=>{
  window.events=[];
  window.addEventListener('message',e=>{if(e.data?.type?.startsWith('workbench-'))window.events.push(e.data.type);});
 });
 await page.route('**/*',route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;
  if(url.origin!==origin)return route.abort();
  if(!path.startsWith('/api/')){
   const file=new URL(path==='/'?'index.html':path.slice(1),root);
   if(!file.href.startsWith(root.href))return route.abort();
   return route.fulfill({path:fileURLToPath(file)});
  }
  if(request.method()!=='GET'){writes.push(path);return route.abort();}
  if(path==='/api/web-auth/session')return route.fulfill({json:{ok:true,authenticated:true}});
  if(path.endsWith('/settings'))return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'test'}});
  if(path.endsWith('/me'))return route.fulfill({json:{ok:true,uid:'operator',workspace_id:'test',
   shops:[{shop_id:'jonsbo',role:'viewer'}],shop_capabilities:{jonsbo:{data_source:'jonsbo_live'}}}});
  if(path.endsWith('/workspace-index'))return route.fulfill({json:{ok:true,data:{revision:'1',summaries:[]}}});
  if(path.endsWith('/workspace-catalog')){
   reads.push(Date.now());
   if(reads.length<=4)return route.fulfill({status:503,json:{ok:false,error:'SERVICE_UNAVAILABLE'}});
   return route.fulfill({json:{ok:true,data:{shopSettings:{jonsbo:{}},costSource:[],sourceCatalog:[]}}});
  }
  return route.fulfill({json:{ok:true,data:[]}});
 });
 page.setDefaultTimeout(15000);
 await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
 const frame=page.frameLocator('iframe'),alert=page.locator('.legacy-workbench-error');
 await frame.getByText(/1 秒后重试/).waitFor();
 assert.equal(await alert.count(),0);
 await alert.waitFor();
 assert.match(await alert.innerText(),/服务暂时不可用/);
 assert.equal(reads.length,3);
 assert.ok(reads[1]-reads[0]>=950&&reads[2]-reads[1]>=1950);
 await frame.getByRole('button',{name:'重新载入'}).click();
 await frame.getByText(/1 秒后重试/).waitFor();
 assert.equal(await alert.count(),0);
 await page.waitForFunction(()=>window.events.includes('workbench-ready'));
 assert.deepEqual(await page.evaluate(()=>window.events.filter(type=>type!=='workbench-dirty')),
  ['workbench-loading','workbench-error','workbench-loading','workbench-ready']);
 assert.equal(reads.length,5);
 assert.equal(await alert.count(),0);
 assert.deepEqual(writes,[]);
});
