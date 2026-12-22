/** 真实勾选匹配弹窗，拦截所有页面请求，只提供本地静态模块与合成回执。 */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage({viewport:{width:1164,height:943}});
 page.setDefaultTimeout(4000);
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost')return route.abort();
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><link rel="stylesheet" href="/erp-matching.css"><dialog id="dialog"><div id="dialog-body"></div></dialog>'});
  if(!/^\/[a-zA-Z0-9_.-]+\.(js|css)$/.test(pathname))return route.abort();
  await route.fulfill({contentType:pathname.endsWith('.js')?'text/javascript':'text/css',body:await readFile(new URL('../public/workbench'+pathname,import.meta.url))});
 });
 await page.goto('http://localhost/');
 await page.evaluate(async()=>{
  const {createErpMatchingUi}=await import('/erp-matching-ui.js');
  const dialog=document.querySelector('dialog');
  const reviews=['100','101'].map((sku,i)=>({jobId:'job'+i,sku,shopId:'33',goodsId:'90'+i,count:1,createdAt:1700000000+i,revision:'v1'}));
  let job=null;
  window.calls=[];
  const ui=createErpMatchingUi({
   openDialog(_,html){dialog.querySelector('div').innerHTML=html;dialog.showModal();},
   selectedIds:()=>['c1'],closeDialog:()=>dialog.close(),errorText:e=>e.message,
   // 最后一页的缺项也必须挡住整批，不能只检查当前页。
   resumeScope:()=>({shop:'32',ids:new Set(Array.from({length:window.restored?343:342},(_,i)=>'c'+(99+i)))}),
   async snapshots(ids,{verifyFresh}){
    if(!verifyFresh)throw Error('未复核保存版本');
    return ids.map(configId=>({configId,shopId:'32',savedVersion:8}));
   },
   async request({action,payload}){
    window.calls.push(action+':'+(payload?.reviewCommand||''));
    if(action==='status')return {connected:true,supportsShopMatching:true,supportsDirectUpdate:true,supportsDirectCreate:true};
    if(action==='match_status'){
     if(job?.phase==='recovering')Object.assign(job,{phase:'partial',active:false,finished:98,reviewCount:0,
      recoveryProgress:{total:1,finished:1,verified:1,unconfirmed:0,errors:0},resumeReady:true,resumeShop:'32',
      items:[{configId:'c99',sku:'100',state:'pending'}],reviewTargets:null,
      resumeRevision:'fresh',resumeIds:Array.from({length:343},(_,i)=>'c'+(99+i))});
     const view=structuredClone(job);
     if(window.newReceipt&&view?.resumeIds)view.resumeRevision='new';
     if(view?.reviewTargets){
      const rows=view.items.filter(r=>payload.filter==='all'||r.action===payload.filter);
      view.filteredTotal=rows.length;
      view.items=rows.slice(payload.offset,payload.offset+payload.limit);
     }
     return {job:view,supportsReviewQueue:true};
    }
    if(action==='match_direct'){
     if(window.rejectSnapshot)throw Error('原批配置版本、身份或明细变化，请重新核对，未续跑。');
     window.sent=payload;
     return {job:{...job,active:true,phase:'running',resumeIds:[]}};
    }
    if(action!=='match_recover')throw Error('意外写入');
    if(payload.reviewCommand==='list')return {reviews};
    if(payload.reviewCommand==='open'){
     const entry=reviews.find(r=>r.jobId===payload.jobId);
     job={id:entry.jobId,direct:true,total:1,phase:'needs_review',items:[{...entry,name:'模拟配置',configId:'c1',state:'needs_review',action:'update',firstStep:'save_bom',firstFailure:'连接超时或中断',reviewResult:'远端 BOM 与目标不同',reviewDiff:[{goodsId:'1',before:2,after:1}]}]};
     if(!window.legacy){
      if(window.multi){
       job.items=Array.from({length:53},(_,i)=>({...job.items[0],configId:'id'+i,sku:String(300+i),action:i<51?'update':'create'}));
       job.total=53;job.allowCreate=true;job.actionCounts={update:51,create:2};
      }
      job.reviewRevision='v1';job.reviewCount=job.items.length;job.reviewTargets=structuredClone(job.items);
     }
    }else if(payload.reviewCommand==='close_selected'&&payload.confirmed){
     window.sentClose=payload;
     for(const row of job.items)if(payload.selectedIds.includes(row.configId))row.state='manual_closed';
     job.reviewTargets=job.reviewTargets.filter(r=>!payload.selectedIds.includes(r.configId));
     job.reviewCount=job.reviewTargets.length;job.reviewRevision='v2';
     if(!job.reviewCount)job.phase='manual_closed';
     job.message='已人工结束';
    }else if(window.case441){
     Object.assign(job,{recordId:'stock-gigabyte',mode:'rematch',updateOnly:true,total:441,finished:97,phase:'recovering',
      active:true,remainingCount:343,skippedCount:61,reviewCount:1,
      recoveryProgress:{total:1,finished:0,verified:0,unconfirmed:0,errors:0}});

    }else job.items[0].reviewResult='核验异常：套餐明细查询失败';
    const view=structuredClone(job);
    view.items=view.items.slice(0,50);
    return {job:view};
   }
  });
  ui.selected(1);await ui.open();
 });
 await page.click('#erp-review-list');
 // 旧端不支持逐项结束。跨页选择绑定当前筛选，未选项继续可处理。
 await page.evaluate(()=>{window.legacy=true;});
 await page.click('#erp-review-open');
 assert.ok(await page.isHidden('#erp-review-close'));
 await page.evaluate(()=>{window.legacy=false;window.multi=true;});
 await page.click('#erp-review-open');
 assert.ok(await page.isDisabled('#erp-review-close'));
 await page.check('[data-review-id=id0]');
 assert.ok(await page.locator('#erp-review-all').evaluate(el=>el.indeterminate));
 await page.click('[data-erp-page=next]');
 await page.check('[data-review-id=id52]');
 assert.match(await page.innerText('#erp-review-count'),/已选 2 \/ 53/);
 await page.click('[data-erp-filter=update]');
 assert.ok(await page.isDisabled('#erp-review-close'));
 await page.check('#erp-review-all');
 assert.match(await page.innerText('#erp-review-count'),/已选 51 \/ 51/);
 await page.click('#erp-review-clear');
 assert.ok(await page.isDisabled('#erp-review-close'));
 await page.check('#erp-review-all');
 page.once('dialog',d=>d.accept());
 await page.click('#erp-review-close');
 const partial=await page.evaluate(()=>window.sentClose);
 assert.equal(partial.filter,'update');
 assert.deepEqual(partial.selectedIds,Array.from({length:51},(_,i)=>'id'+i));
 assert.match(await page.innerText('#erp-review-count'),/已选 0 \/ 2/);
 await page.check('#erp-review-all');
 await page.evaluate(()=>{window.multi=false;});
 await page.selectOption('#erp-review-select','job1');
 await page.click('#erp-review-open');
 const body=page.locator('#erp-match-results');
 await body.getByText(/连接超时/).waitFor();
 assert.match(await body.innerText(),/远端 2 .*目标 1/);
 assert.match(await body.innerText(),/SKU 101/);
 assert.ok(await page.isEnabled('#erp-match-direct'));
 assert.ok(await page.isDisabled('#erp-review-close'));
 await page.check('#erp-review-all');
 page.once('dialog',d=>d.dismiss());
 await page.click('#erp-review-close');
 assert.equal((await page.evaluate(()=>window.calls)).filter(x=>x==='match_recover:close_selected').length,1);
 page.once('dialog',d=>d.accept());
 await page.click('#erp-review-close');
 await body.getByText(/人工结束（未核验）/).waitFor();
 await page.click('#erp-review-list');
 await page.click('#erp-review-open');
 await page.click('#erp-match-recover');
 await body.getByText(/核验异常/).waitFor();
 assert.deepEqual(errors,[]);
 assert.ok((await page.evaluate(()=>window.calls)).every(x=>/^(match_status|status|match_recover):/.test(x)));
 await page.evaluate(()=>{window.case441=true;});
 await page.click('#erp-match-recover');
 const progress=page.locator('#erp-match-progress');
 assert.match(await progress.innerText(),/本轮只读核验 0 \/ 1/);
 assert.match(await progress.innerText(),/原批累计 97 \/ 441/);
 await page.getByText(/最近只读核验 1 \/ 1/).waitFor();
 assert.match(await progress.innerText(),/未处理 343/);
 assert.ok(await page.isDisabled('#erp-match-resume'));
 assert.match(await page.innerText('#erp-match-message'),/缺少 1 套/);
 assert.match(await page.innerText('#erp-match-results tbody'),/未处理/);
 assert.doesNotMatch(await page.innerText('#erp-match-results tbody'),/读取中/);
 await page.evaluate(()=>{window.restored=true;});
 await page.click('[data-erp-filter="remaining"]');
 await page.waitForSelector('#erp-match-resume:enabled');
 // 即使索引完整，组件拒绝旧快照后也不能反复提交同一回执。
 await page.evaluate(()=>{window.rejectSnapshot=true;});
 page.once('dialog',d=>d.accept());
 await page.click('#erp-match-resume');
 assert.ok(await page.isDisabled('#erp-match-resume'));
 await page.evaluate(()=>{window.rejectSnapshot=false;window.newReceipt=true;});
 await page.click('[data-erp-filter="all"]');
 await page.waitForSelector('#erp-match-resume:enabled');
 assert.equal(await page.evaluate(()=>window.sent),undefined);
 page.once('dialog',d=>d.dismiss());
 await page.click('#erp-match-resume');
 assert.equal(await page.evaluate(()=>window.sent),undefined);
 page.once('dialog',d=>d.accept());
 await page.click('#erp-match-resume');
 const sent=await page.evaluate(()=>window.sent);
 assert.equal(sent.items.length,343);
 assert.equal(sent.updateOnly,true);
 assert.equal(sent.allowCreate,undefined);
 assert.equal(sent.resumeRevision,'new');
 assert.deepEqual(errors,[]);
 console.log('待核验队列、差异、取消及确认人工结束、只读核验异常通过');
}finally{await browser.close();}
