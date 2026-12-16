// 用拦截路由提供本地静态模块，浏览器只接触本次构造的配置和回执。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
try{
 const page=await browser.newPage({viewport:{width:480,height:560}});
 page.setDefaultTimeout(3000);
 page.on('pageerror',e=>console.error(e));
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='https://batch.test')return route.abort();
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><html data-workbench-design="reui"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="endfield-workbench.css"><link rel="stylesheet" href="reui-layout.css"><link rel="stylesheet" href="global-batch.css"><link rel="stylesheet" href="inventory-check.css"><body><div id="host"></div></body></html>'});
  if(!/^\/[\w.-]+\.(js|css)$/.test(pathname))return route.abort();
  await route.fulfill({contentType:pathname.endsWith('.js')?'text/javascript':'text/css',body:await fs.readFile(new URL('../public/workbench'+pathname,import.meta.url))});
 });
 async function open(shopId,create=false){
  await page.goto('https://batch.test/');
  await page.evaluate(async({shopId,create})=>{
   const {mountRecords}=await import('./batch-records.js');
   const {replacementDiff}=await import('./global-batch.js');
   const {startImageExportTask}=await import('./image-export-tasks.js');
   const configs=Array.from({length:24},(_,i)=>({shopId,id:String(i),productId:'p',name:'配置'+i,product:'链接',skuId:String(i),spu:'9',parts:[{slot:'CPU',goodsId:'1',name:'新品',qty:1}]}));
   const changes=configs.map(c=>({id:c.id,after:c,before:{...c,parts:[]}}));
   let job;
   const history={snapshots:async ids=>ids.map(id=>({configId:id,sku:id,spu:'9',localShopId:shopId,actualParts:[{goodsId:'1',qty:1}]})),
    request:async({action,payload})=>{
     if(action==='status')return {connected:true,supportsShopMatching:true,supportsRecordBindingHold:true};
     if(action==='match_preview'){
      const items=payload.items.map(item=>({configId:item.configId,state:'previewed',action:'update'}));
      job={id:'test',matchingProtocol:2,supportsShopMatching:true,supportsRecordBindingHold:true,recordId:payload.recordId,bindingBlocks:{goodsIds:[],skus:[]},phase:'preview',items,total:items.length,actionCounts:{update:items.length},previewDigest:'test',conflictIds:[],hasConflicts:false};
     }
     if(action==='match_execute'){
      window.writes=(window.writes||0)+1;
      job.phase='done';job.items.forEach(item=>item.state='verified');
     }
     return {job:structuredClone(job)};
    },export:async(_,msg,o)=>{
    if(o.snapshots.length!==24)throw Error('快照不完整');
    const entries=o.snapshots.map(config=>({key:config.id,name:config.id+'.png',config})),name='合成导图';
    const task=startImageExportTask({entries,name,renderImage:async()=>({canvas:{toBlob:callback=>callback(new Blob(['png']))}}),
     saveFolder:async files=>({ok:true,directory:'合成目录',files:files.map(file=>file.name)}),
     ...o.prepareImageTask({entries,name})});
    return task.done;
   }};
   const ui=mountRecords({history,esc:String,toast:message=>{throw Error(message);},shopId,shopName:shopId},document.querySelector('#host'),row=>replacementDiff({changes:[row]}));
   if(create)await ui.save({changes},configs,{skuMode:'saved',imageKind:'both',configIds:configs.map(c=>c.id)});
  },{shopId,create});
  await page.click('#host button');
 }
 await open('intel',true);await page.waitForSelector('[data-rows] article');
 await page.click('[data-clear]');assert.ok(await page.isDisabled('[data-match]'));
 await page.click('[data-all]');await page.click('[data-rows] input');
 assert.match(await page.textContent('[data-match]'),/匹配所选（23）/);
 await page.click('[data-match]');
 await page.click('.batch-confirm button[value=ok]');
 await page.getByText('③ ERP 已核验 23/24',{exact:false}).waitFor();
 assert.equal(await page.locator('[data-rows] input:disabled').count(),23);
 await page.click('[data-export]');await page.getByText('② 已导出',{exact:false}).waitFor();
 assert.equal(await page.evaluate(()=>window.writes),1);
 await open('intel');await page.getByText('② 已导出',{exact:false}).waitFor();
 assert.equal(await page.locator('[data-rows] input:disabled').count(),23);
 const last=page.locator('[data-rows] article').last();
 await last.locator('summary').click();await page.locator('main').evaluate(el=>el.scrollTop=el.scrollHeight);
 const box=await last.boundingBox(),footer=await page.locator('.batch-records footer').boundingBox();
 assert.ok(box.y+box.height<=footer.y+1&&footer.y+footer.height<=560);
 await open('jonsbo');await page.getByText('暂无记录').waitFor();
 // 从正式规则编辑器发起删除，模拟 NAS 确认并重新打开历史。
 await page.goto('https://batch.test/');
 await page.evaluate(async()=>{
  const {openLinkParts}=await import('./link-parts.js');
  const configs=['a','b'].map(id=>({id,name:'套餐'+id,productId:id,product:'商品'+id,shopId:'intel',spu:'9',skuId:id,parts:[{slot:'CPU',name:'原件',goodsId:'10',qty:1}]}));
  const dialog=document.createElement('dialog');dialog.id='dialog';document.body.append(dialog);
  openLinkParts({allLinks:true,shopId:'intel',shopName:'Intel',product:{name:'商品a',id:'a'},draftFirst:true,
   openDialog:(_,html)=>{dialog.innerHTML='<form method="dialog"><div class="dialog-title"><h2>换件</h2></div></form><div id="dialog-body">'+html+'</div>';dialog.showModal();},getConfigs:()=>configs,getCatalog:()=>[],getCosts:()=>[],
   saveBatch:async plan=>{window.saved=plan.changes.length;return {configs:plan.changes.map(c=>c.after)};},
   history:{},esc:String,toast:()=>{}});
 });
 await page.click('.batch-scope button');
 await page.fill('#link-part-query','原件');
 await page.selectOption('#link-part-match','id:10');
 await page.click('#link-part-preview');
 await page.click('#link-part-save');
 await page.waitForFunction(()=>window.saved===2);
 await page.getByText('任务记录',{exact:true}).click();
 await page.getByText('① 已保存 · 2 链 2 套').waitFor();
 console.log('全店勾选、跨链接移除、确认保存与记录通过');
 console.log('合成记录重开、店铺隔离、单按钮、补图、窄屏滚动通过');
}finally{await browser.close();}
