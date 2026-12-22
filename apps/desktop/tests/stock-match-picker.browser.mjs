// 只装载真实清单和任务控制器，所有请求均由内存桩处理。
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage();
 const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5209';
 await page.route('**/selection-fixture',route=>route.fulfill({contentType:'text/html',body:'<body></body>'}));
 await page.goto(base+'/selection-fixture');
 await page.evaluate(async()=>{
  const {stockMatchPicker,stockMatchLinks}=await import('/workbench/stock-match-picker.js');
  const {createErpMatchingUi}=await import('/workbench/erp-matching-ui.js');
  const rows=Array.from({length:1059},(_,i)=>({shopId:'76',spu:String(3859714904525242602n+BigInt(i===0?0:1+Math.floor((i-1)*94/1058))),sku:String(i+1),configId:'c'+i,name:'配置'+i,product:'链接'}));
  const byId=new Map(rows.map(r=>[r.configId,r]));
  // 同名链接、相邻长 SPU、跨店重号和空 SPU 均不能改变任务范围。
  byId.set('outside',{...rows[1],configId:'outside',sku:'9000'});
  window.groups=stockMatchLinks([rows[0],rows[1],{...rows[0],shopId:'33'},{...rows[1],spu:''}]).map(group=>group.length);
  let job=null;
  window.calls=[];window.bound=501;
  const ui=createErpMatchingUi({
   snapshots:async ids=>ids.map(id=>byId.get(id)),
   request:async({action,payload})=>{
    calls.push({action,payload});
    if(action==='status')return {connected:true,supportsDirectUpdate:true,supportsShopMatching:true};
    if(action==='match_preview'){
     job={id:'read',recordId:payload.recordId,bindingOnly:true,total:payload.items.length,phase:'bindings',
      items:payload.items.map(r=>Number(r.sku)<=window.bound?{...r,action:'bound',state:'previewed',goodsId:r.sku}:{...r,action:'unbound',state:'skipped'})};
    }
    if(action==='match_clear')job=null;
    if(action==='match_direct'){
     if(window.lost){job=null;throw Error('模拟提交响应丢失');}
     job={id:payload.jobId,bindingJobId:payload.bindingJobId,recordId:payload.recordId,direct:true,updateOnly:true,
      phase:'done',verifiedCount:payload.items.length,unfinishedIds:[],total:payload.items.length,items:[]};
    }
    const offset=payload?.offset||0;
    return {supportsBindingScan:true,job:job&&{...job,offset,items:job.items.slice(offset,offset+50)}};
   }
  });
  window.openTest=(ids=[])=>{void stockMatchPicker({rows,excluded:new Set(ids),esc:String,remember:()=>{},
   run:selection=>ui.startBackgroundRematch({configIds:rows.map(r=>r.configId),shopId:'intel',recordId:'stock-test',save:()=>{},markSent:()=>{},selection})});};
  openTest();
 });
 const submit=page.locator('[data-submit]'),mode=page.locator('select');
 const writes=()=>page.evaluate(()=>calls.filter(c=>c.action==='match_direct').map(c=>c.payload.items.map(r=>r.configId)));
 assert.deepEqual(await page.evaluate(()=>groups),[1,1,1]);
 assert.equal(await page.locator('input:checked').count(),95);
 assert.match(await page.locator('[data-count]').innerText(),/95 \/ 95 个链接 · 1059 \/ 1059 套/);
 assert.match(await page.locator('label').nth(1).innerText(),/3859714904525242603[\s\S]*本次任务 12 套/);
 await page.locator('input').nth(1).uncheck();
 assert.match(await submit.innerText(),/94 个链接 · 1047 套/);
 await page.locator('input').nth(1).check();
 await submit.click();
 await page.getByText(/超过 500 套/).waitFor();
 assert.deepEqual(await writes(),[]);
 await mode.selectOption('bound');
 assert.match(await submit.innerText(),/501 套/);
 await page.locator('input').first().uncheck();
 await mode.selectOption('all');await mode.selectOption('bound');
 assert.match(await submit.innerText(),/500 套/);
 await submit.click();await submit.waitFor({state:'detached'});
 assert.deepEqual(await writes(),[Array.from({length:500},(_,i)=>'c'+(i+1))]);
 await page.evaluate(()=>{window.bound=30;openTest(['c2']);});
 assert.equal(await page.locator('input:indeterminate').count(),1);
 await page.locator('input').nth(2).uncheck();
 await submit.click();await submit.waitFor({state:'detached'});
 const expected=Array.from({length:30},(_,i)=>i).filter(i=>i!==2&&(i<13||i>=24)).map(i=>'c'+i);
 assert.deepEqual((await writes())[1],expected);
 const scanned=await page.evaluate(()=>calls.filter(c=>c.action==='match_preview').at(-1).payload.items.map(r=>r.configId));
 assert.equal(scanned.length,1047);
 assert.ok(!scanned.some(id=>['outside','c2','c13','c23'].includes(id)));
 await page.evaluate(()=>{window.bound=9;openTest();});
 await submit.click();await submit.waitFor({state:'detached'});
 assert.deepEqual((await writes())[2],Array.from({length:9},(_,i)=>'c'+i));
 await page.evaluate(()=>{window.bound=0;openTest();});
 await submit.click();await page.getByText(/没有可更新项/).waitFor();
 assert.equal((await writes()).length,3);
 await page.evaluate(()=>{window.bound=2;window.lost=true;});
 await submit.click();await page.getByText(/勿重复提交/).waitFor();
 assert.ok(await submit.isDisabled());
 assert.equal((await writes()).length,4);
 console.log('95 链接 1059 套、部分取消和同 SPU 范围、1059 → 501 拦截、跨筛选取消 → 500、1059 → 9、零绑定、丢回执锁定通过');
}finally{await browser.close();}
