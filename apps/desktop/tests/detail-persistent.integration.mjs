/** 只在 Rust 联动测试的临时目录使用真实环回协议，模拟商品编辑页和 GM API。 */
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {bridgeDecision,bridgeLookup} from '../public/workbench/detail-map-model.js';
const root=process.argv[2],shop='英特尔官方旗舰店';
const script=readFileSync(process.env.DETAIL_USER_SCRIPT||'D:/orca/抖店运营自动化/numbfish/详情图定位/抖店详情图定位.user.js','utf8');
const config=JSON.parse(readFileSync(join(root,'detail-lab','bridge-config.json')));
const rows=['111','222'].flatMap(id=>['11112222333344445555','11112222333344445556'].map(skuId=>({id:id+skuId,skuId,productId:'wb-'+id,shopId:'intel',product:'样本'+id,spu:id,productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id='+id,version:'一版',name:'款式'+skuId})));
rows.push({...rows[2],id:'extra',name:'颜值升级包',skuId:''});
const events=createInterface({input:process.stdin});
events.on('line',line=>{
 const event=JSON.parse(line);
 assert.equal(event.shopId,'intel');
 const d=(event.lookup?bridgeLookup:bridgeDecision)(event,rows);
 process.stdout.write(JSON.stringify(d)+'\n');
});
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage();
 page.setDefaultTimeout(5000);
 const statuses=[];
 let prompts=0,confirms=0;
 await page.exposeFunction('localRequest',async({url,method,data,headers})=>{
  assert.equal(new URL(url).origin,'http://127.0.0.1:'+config.port);
  const response=await fetch(url,{method,headers,body:data,redirect:'error'});
  const responseText=await response.text();
  if(url.includes('/ingest/'))statuses.push(JSON.parse(responseText).status);
  return {status:response.status,responseText};
 });
 page.on('dialog',async d=>{
  if(d.type()==='prompt'){prompts++;await d.accept(config.port+':'+config.token);}
  else{confirms++;await d.accept();}
 });
 await page.route('**/*',r=>r.request().resourceType()==='document'?r.fulfill({contentType:'text/html',body:'<meta charset=utf-8><header data-shop-name="'+shop+'">'+shop+'</header><div attr-field-id="上市时间"><input value="'+new URL(r.request().url()).searchParams.get('product_id')+'"></div><div id="skuValue-款式"><input value="白色"></div><section data-detail-images>'+[1,2,3,4].map(i=>'<img width=120 height=120 src="https://img.test/'+i+'">').join('')+'</section>'}):r.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"/>'}));
 for(const [id,start,count,expected] of [['111',1,2,'已保存'],['222',1,2,'已保存'],['111',2,2,'已保存'],['222',1,3,'待核对'],['999',1,2,'工作台未找到该抖店 ID']]){
  await page.goto('https://fxg.jinritemai.com/ffa/g/create?product_id='+id);
  await page.evaluate(id=>{
   const spec_detail=[{name:'款式',spec_values:[{id:'55',name:'白色',img_url:'https://img.test/1'}]}];
   const sku_detail=['11112222333344445555','11112222333344445556'].map(sku_id=>({sku_id,spec_detail_ids:['55']}));
   const editor={originData:{product_id:id,sku_detail},form:{nodeArray:k=>({state:{value:({spec_detail,sku_detail})[k]}})}};
   document.querySelector('[id^=skuValue]').__reactFiber$demo={memoizedState:{memoizedState:[null,[null,editor]]}};
   window.GM_getValue=(k,d)=>localStorage.getItem(k)??d;
   window.GM_setValue=(k,v)=>localStorage.setItem(k,v);
   window.GM_xmlhttpRequest=o=>window.localRequest({url:o.url,method:o.method,data:o.data,headers:o.headers}).then(o.onload,o.onerror);
  },id);
  await page.evaluate(script);
  await page.locator('#toggle').click();
  if(id!=='111'||prompts){
   await page.locator('#sync-info').filter({hasNotText:'查询中'}).waitFor();
   if(id!=='999')await page.locator('#sync-info.good').waitFor();
  }
  await page.locator('#total-count').fill(String(count));
  await page.locator('#grid button').nth(start-1).click();
  if(id==='222'&&count===2){
   await page.locator('#bind').click();
   for(const [index,value] of [[0,'protect'],[2,'config:22211112222333344445555']]){
    await page.locator('#grid button').nth(index).click();
    await page.locator('#choice').selectOption(value);
    // 0.3.8 切换选项立即生效。
   }
  }
  // 仅新版脚本检查四类状态。模拟回执不访问 NAS，真实环回请求次数保持不变。
  if(script.includes('工作台正式保存成功')&&id==='111'&&start===2){
   assert.match(await page.locator('#sync-info').innerText(),/已读取工作台配置/);
   await page.locator('#preview').click();
   await page.locator('#ok').check();
   await page.locator('#save').click();
   assert.match(await page.locator('#note').innerText(),/已保存到脚本本地/);
   assert.equal(statuses.length,2);
   await page.evaluate(()=>{
    const request=window.GM_xmlhttpRequest;
    window.GM_xmlhttpRequest=o=>{
     if(!o.url.includes('/ingest/')||!window.mockReceipt)return request(o);
     const {payload,confirmedWorkbenchVersion}=JSON.parse(o.data);
     o.onload({status:200,responseText:JSON.stringify({ok:true,status:'saved',storage:'nas',
      workbenchVersion:confirmedWorkbenchVersion,shopName:payload.shop,imageCount:payload.detail.length,
      productId:payload.productId,...window.mockReceipt})});
    };
   });
   for(const [mock,expected] of [[{productId:'999'},'未确认正式保存'],[{storage:null},'未确认正式保存'],
    [{status:'pending_review',reason:'定位版本已变化'},'退出工作台后暂存清空'],[{},'工作台正式保存成功']]){
    await page.evaluate(v=>{window.mockReceipt=v;},mock);
    await page.locator('#send').click();
    await page.locator('#note').filter({hasText:expected}).waitFor();
   }
   await page.evaluate(()=>{window.mockReceipt=null;});
  }
  await page.locator('#send').click();
  const message=script.includes('工作台正式保存成功')&&expected==='已保存'?'工作台本地已保存':expected;
  await page.locator('#note').filter({hasText:message}).waitFor({timeout:11000});
 }
 assert.equal(prompts,1);assert.equal(confirms,1);
 assert.deepEqual(statuses,['saved','saved','saved','pending_review','unmatched']);
 console.error('PASS direct=5 prompts=1 confirmations=1 saved=3 review=1 unmatched=1');
}finally{events.close();await browser.close()}
