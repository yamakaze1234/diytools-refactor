/** 隔离工作表走真实添加配件表单。只返回合成库存，拦截全部网络，不保存配件。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';

const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage();
 await page.route('**/*',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(path==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><main class="workspace"><section id="sheet"></section></main><dialog></dialog>'});
  if(!/^\/[\w.-]+\.js$/.test(path))return route.abort();
  const body=await readFile(new URL('../public/workbench'+path,import.meta.url));
  return route.fulfill({contentType:'text/javascript',body});
 });
 await page.goto('https://source-sheet.invalid/');
 await page.evaluate(async()=>{
  const {openSourceSheet}=await import('/source-sheet-ui.js');
  const {createCompanyInventory}=await import('/cq360-inventory.js');
  const now=Date.parse('2026-12-23T14:00:00+08:00');
  const dialog=document.querySelector('dialog'),$=s=>dialog.querySelector(s);
  const pending=new Map(),jobs=new Map(),requests=[],taxReads=[];
  let searches=0;
  const client=createCompanyInventory(args=>{
   requests.push(args);
   return new Promise(resolve=>pending.set(args.goodsId,resolve));
  },()=>now,{preferFull:()=>true});
  openSourceSheet(document.querySelector('#sheet'),{
   nas:true,exactCompanyLookup:true,canManage:true,sharedSources:{canCreate:true},
   shopId:()=>'intel',shopIds:['intel','gigabyte','jonsbo'],
   getCosts:()=>[],getAllRows:()=>[],getConfigs:()=>[],
   openDialog:(_,html)=>{dialog.innerHTML=html;dialog.showModal();},
   erpSearch:async()=>{searches++;return [];},
   readTaxCurrent:async id=>{taxReads.push(id);},
   lookupProduct:async id=>client.sourceProduct(await client.query('intel',undefined,id,{erpPreview:true}),id),
  });
  document.querySelector('[data-sheet-action=add-part]').click();
  const input=(key,value)=>{
   const el=$('#ss-part-'+key);el.value=value;el.dispatchEvent(new Event('input'));
  };
  function start(id){
   if(id)input('id',id);
   jobs.set($('#ss-part-id').value,$('[data-lookup]').onclick());
  }
  async function finish(id,mode){
   const t=mode==='stale'?'2026-12-22T13:10:52':'2026-12-23T13:00:00';
   const rows=mode==='empty'?[]:[{i:id,n:'合成配件'+id,s:'SKU'+id,c:37,a:0,q:2,t}];
   const body={companyLive:true,projection:'erp-preview',range:rows.length?'0-0/1':'*/0',rows};
   const reply=mode==='timeout'?{status:504,body:'{}'}:mode==='invalid'?{status:200,body:'!'}:{status:200,body:JSON.stringify(body)};
   pending.get(id)(reply);await jobs.get(id);
  }
  function view(){
   return {status:$('[role=status]').textContent,warning:$('[data-feedback]').textContent,
    preview:$('.ss-part-preview').hidden?'':$('.ss-part-preview').textContent,
    id:$('#ss-part-id').value,name:$('#ss-part-name').value,tax:$('#ss-part-tax').value,
    retry:!$('[data-lookup]').disabled,blocked:$('[data-add]').disabled,searches,requests,taxReads};
  }
  Object.assign(window,{input,start,finish,view});
 });
 const view=()=>page.evaluate(()=>window.view());
 const finish=mode=>page.evaluate(mode=>window.finish('438496',mode),mode);
 // 等过联想防抖，再点击。单个货号只应该有一个精确请求。
 await page.evaluate(()=>window.input('id','438496'));
 await page.waitForTimeout(220);
 await page.evaluate(()=>{window.start();window.input('name','手写名称');window.input('tax','0');});
 const loading=await view();
 assert.equal(loading.searches,0);
 assert.match(loading.status,/正在查询/);
 assert.equal(loading.retry,false);
 assert.deepEqual(loading.requests,[{shop:'intel',after:null,goodsId:'438496',group:undefined,erpPreview:true}]);
 await finish('stale');
 const stale=await view();
 assert.match(stale.warning,/已查到.*438496.*已过期/);
 assert.match(stale.preview,/合成配件438496.*现货 未知/s);
 assert.doesNotMatch(stale.preview,/待入 2/);
 assert.equal(stale.blocked,true);
 assert.deepEqual(stale.taxReads,[]);
 for(const [mode,pattern] of [['empty',/当前店铺.*未查到/],['timeout',/查询失败.*超时/],['invalid',/查询失败/]]){
  await page.evaluate(()=>window.start());
  await finish(mode);
  const row=await view();
  assert.match(row.warning,pattern);
  assert.equal(row.preview,'');
  assert.equal(row.retry,true);
  assert.equal(row.name,'手写名称');
  assert.equal(row.tax,'0');
  if(mode!=='empty')assert.equal(row.blocked,true);
 }
 await page.evaluate(()=>window.start());
 await finish('fresh');
 const fresh=await view();
 assert.match(fresh.status,/已查到/);
 assert.match(fresh.preview,/现货 0.*待入 2/);
 assert.equal(fresh.name,'手写名称');
 assert.equal(fresh.tax,'0');
 assert.equal(fresh.blocked,false);
 // 先完成新货号，再让旧请求返回，旧结果不能改写展示、价格或触发读价。
 await page.evaluate(async()=>{
  window.start();window.start('123');
  await window.finish('123','fresh');
  await window.finish('438496','stale');
 });
 const switched=await view();
 assert.equal(switched.id,'123');
 assert.equal(switched.name,'合成配件123');
 assert.equal(switched.tax,'37');
 assert.doesNotMatch(switched.preview,/438496/);
 assert.equal(switched.warning,'');
 assert.deepEqual(switched.taxReads,['438496','123']);
 assert.equal(switched.requests.length,7);
 console.log('ERP 定位通过：精确请求、等待、过期、空结果、超时、无效响应、重试、真实零、手填保护、乱序切换。');
}finally{await browser.close();}
