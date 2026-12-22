// 只挂载价格页，所有请求在本地拦截，粘贴事件不读写系统剪贴板。
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage();
 await page.route('**/*',route=>{
  const path=new URL(route.request().url()).pathname;
  if(path==='/')return route.fulfill({contentType:'text/html',body:'<main class="workspace"><section hidden></section></main>'});
  if(!path.endsWith('.js'))return route.abort();
  return route.fulfill({path:fileURLToPath(new URL('../public/workbench'+path,import.meta.url)),contentType:'text/javascript'});
 });
 await page.goto('https://offline.test/');
 await page.evaluate(async()=>{
  const {mountPriceProfit}=await import('/price-profit-ui.js');
  const {blankConfig}=await import('/core.js');
  // 同名双规格、待填第七档、无 SKU 升级页，后面另有足够多行可被误写。
  const rows=window.rows=Array.from({length:26},(_,i)=>{
   const link=i<=17?'p':'q';
   const c=blankConfig(null,{id:link,shopId:'intel',name:link,spu:link==='p'?'1':'2',installment:6},'配置'+Math.ceil(i/2));
   if(!i)c.modules=[{type:'custom',visible:true}];
   return {...c,id:String(i),skuId:i&&i!==7?String(i):'',price:5000+i};
  });
  mountPriceProfit(document.querySelector('section'),{
   activeShop:()=>'intel',shops:[{id:'intel',name:'测试'}],links:()=>rows,rows:()=>rows,settings:()=>({}),history:()=>[false,false],
   toast:message=>window.message=message,apply:async plan=>{
    for(const {id,fields} of plan([...rows].reverse()))Object.assign(rows[id],fields);
   }
  }).show();
 });
 const snapshot=()=>page.evaluate(()=>rows.map(c=>c.skuId));
 const paste=async(start,end,lines,expected)=>{
  const before=await snapshot();
  await page.evaluate(({start,end,text})=>{
   const cell=id=>document.querySelector('[data-row-id="'+id+'"][data-pp-cell="sku"]');
   cell(start).focus();
   if(end)cell(end).dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,isPrimary:true,shiftKey:true}));
   document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
   const clipboardData=new DataTransfer();clipboardData.setData('text/plain',text);
   window.message='';
   document.activeElement.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData}));
  },{start,end,text:lines.join('\r\n')+'\r\n'});
  await page.waitForFunction(()=>window.message,{},{timeout:2000});
  const message=await page.evaluate(()=>window.message);
  if(expected)before.splice(start,expected.length,...expected);
  assert.deepEqual(await snapshot(),before,message);
  assert.equal(message.startsWith('已粘贴'),Boolean(expected),message);
 };
 const ids=Array.from({length:17},(_,i)=>'000900719925474099312'+i);
 const sort=page.locator('[data-pp-sort="arrival"]');
 await sort.click();await sort.click();
 await paste(1,null,ids);
 await sort.click();
 const search=page.locator('#pp-search');
 await search.fill('配置1');
 await page.locator('[data-pp-row="7"]').waitFor({state:'detached',timeout:3000});
 await paste(1,2,ids.slice(0,2));
 await search.fill('');
 await page.locator('[data-pp-row="7"]').waitFor({state:'attached',timeout:3000});
 await paste(1,null,ids.filter((_,i)=>i!==6));
 await paste(7,null,ids);
 await paste(7,17,ids.slice(7));
 await paste(16,19,ids.slice(0,4));
 for(const bad of ['',ids[0],'1E+20','9\t8','18'])await paste(1,null,ids.with(6,bad));
 await paste(7,17,ids.slice(6),ids.slice(6));
 await paste(1,null,['SKU',...ids.map(id=>"'"+id)],ids);
 await paste(7,null,['999'],['999']);
 console.log('SKU 粘贴离线验证通过');
}finally{await browser.close();}
