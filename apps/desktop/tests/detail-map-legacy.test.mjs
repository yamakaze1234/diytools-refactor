// 真实弹窗 + 内存版 NAS。仅允许读取本地静态文件，所有图片、配置、抖店和 NAS 回执均为合成数据。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {applyManualBindings,bridgeDecision,plan,products} from '../public/workbench/detail-map-model.js';
import {buildFrozenLinkPlan,restoreSlotOwners} from '../public/workbench/detail-replace-model.js';

const shop={id:'gigabyte',name:'技嘉旗舰店'};
const spu=process.env.DETAIL_MAP_TEST_SPU||'3000000000000000001';
const output=process.env.DETAIL_MAP_EVIDENCE;
const key='offline-test-product';
const rows=Array.from({length:13},(_,i)=>({
 id:'c'+(i+1),name:'配置'+(i+1),version:'背插版',shortName:'配置'+(i+1)+' · 离线样例',
 productId:key,shopId:shop.id,product:'217 背插 · 隔离模拟 '+spu,spu,workspaceOrder:i,
 skuId:'70000000000'+String(i+1).padStart(2,'0'),nasVersion:'3'
}));
function fixture(){
 const images=Array.from({length:34},(_,i)=>({position:i+1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/old-'+(i+1)+'.png'}));
 const raw={schema:'doudian.detail-map.v1',shop:shop.name,productId:spu,spu,detected:{productId:spu,spu,shop:shop.name},
  specs:[],shared:[],warnings:[],loaded:34,source:'表单',pending:false,
  skus:rows.map(c=>({skuId:c.skuId,images:[],names:[c.name]})),detail:images};
 const record={...raw,shopId:shop.id,workbenchProductId:key,doudianProductId:spu,start:6,counts:[13,0],
  layoutBands:[{count:13,gapAfter:0}],version:'1',nasVersion:'1',updatedAt:'2026-12-28T06:30:00Z',
  updatedByName:'离线样例',confirmedAt:'2026-12-28T06:30:00Z',
  detail:plan(images,6,[13,0]).map(x=>({...x,configId:rows[x.number-1]?.id??null}))};
 const fresh=structuredClone(raw);
 fresh.skus.reverse(); // 采集清单反序，禁止把第一个采集 SKU 绑定给配置 1。
 fresh.detail[5].url=fresh.detail[5].url.replace('old','new');
 return {shop,rows,record,fresh,key};
}

async function open(browser,setup=()=>{}){
 const data=fixture();
 setup(data);
 const page=await browser.newPage({viewport:{width:1450,height:920}});
 page.setDefaultTimeout(6000);
 await page.route('**/*',r=>{
  const url=new URL(r.request().url());
  if(url.origin==='https://fixture.invalid'){
    if(url.pathname==='/')return r.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div class="product-heading"><button id="edit-product"></button></div><div id="workspace-tools"><nav class="nav"><button id="global-batch-open"></button></nav></div>'});
   if(/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(url.pathname))return r.fulfill({path:fileURLToPath(new URL('../public'+url.pathname,import.meta.url))});
  }
  if(url.hostname==='p3-aio.ecombdimg.com'){
   const [,type,n]=url.pathname.match(/(old|new)-(\d+).png$/)||[];
   const color=type==='new'?'#177051':n>=6&&n<=18?'#1c4a93':'#6a5540';
   return r.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="140" height="100"><rect width="140" height="100" fill="${color}"/><text x="70" y="40" text-anchor="middle" fill="white" font-size="16">隔离样图</text><text x="70" y="70" text-anchor="middle" fill="white" font-size="21">${type==='new'?'新图':'图'} ${n}</text></svg>`});
  }
  return r.abort();
 });
 await page.goto('https://fixture.invalid');
 await page.evaluate(async data=>{
  const {install}=await import('/workbench/detail-map-ui.js');
  const {replaceImageKey}=await import('/workbench/detail-replace-model.js');
  const x=window.fixture={...data,calls:[],allowed:true,actor:'test'};
  install({product:()=>x.key,shop:()=>x.shop,account:()=>x.actor,allowed:()=>x.allowed,
   // 渲染、接管和发布后重新读页均在内存模拟，只有实际页面与存储代码参与执行。
   readFullConfigs:()=>structuredClone(x.rows),
   readDirtyDraftIds:()=>x.dirtyIds||[],
    exportHistoryImages:data.external?async(_,entries)=>{
     x.historyExports=entries.map(entry=>[entry.target.configId,entry.kind]);
     return {message:'隔离补导完成'};
    }:undefined,
   renderReplaceAssets:async({targets})=>{
    const assets=new Map();
    for(const t of targets)for(const kind of ['detail','sku']){
     const detail=kind==='detail';
     if(detail?!t.wantDetail:!t.wantSku)continue;
     assets.set(kind+':'+t.configId,{kind,width:detail?1000:1400,height:detail?1396:1400,
      bytes:1024,mime:'image/png',sha256:'a'.repeat(64),base64:'YWJj',fileName:kind+t.position+'.png'});
    }
    return assets;
   },
   readIndex:async(_,options)=>{
    // 模拟另一端在任务窗口打开后提交，只有强制读新索引能看见，不污染本地旧队列。
    if(options?.forceFresh&&x.remote){
     x.forceReads++;
     if(x.forceReads===1&&x.delay)await x.delay;
     if(x.indexFailure)throw Error('模拟索引读取失败');
     return {summaries:structuredClone(x.remote)};
    }
    return {summaries:structuredClone(x.rows)};
   },toast:s=>{x.toast=s;},cooldownMs:0,
   invoke:async req=>{
    x.calls.push(structuredClone(req));
     const pid=req.workbenchProductId,rec=x.extraRecords?.[pid]||x.record;
    switch(req.action){
     case 'runtime-info':return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.98'};
     case 'relations':
      if(x.relationFailure)throw Error('模拟关联读取失败');
      return [];
     case 'read-preset':return null;
     case 'replace-read-intents':return {intents:x.intents||[]};
     case 'read-many':return {records:{[x.key]:structuredClone(x.record),...x.extraRecords}};
      case 'read':return structuredClone(x.returnOld??rec);
      case 'replace-stage-asset':return {ok:true,fileName:req.fileName,sha256:req.sha256};
       case 'replace-pick-external-folder':return structuredClone(x.scan);
       case 'replace-stage-external-asset':
        if(x.calls.filter(call=>call.action==='replace-stage-external-asset').length===2){
         if(x.lateRemote)x.remote=x.lateRemote;
         if(x.lateReadFailure)x.indexFailure=true;
        }
        return {ok:true,fileName:req.fileName,sha256:req.expectedSha256};
      case 'replace-cleanup-staging':case 'replace-clear-intent':return {ok:true};
      case 'replace-takeover':{
       if(x.preflight){
        const n=x.calls.filter(c=>c.action==='replace-takeover').length;
        if(n===1||x.repeat){
         if(x.sequence)return {stage:'preflight',status:'blocked',blockers:['详情图第 2 张与本地定位不一致（图序已变动），请先重新定位'],driftCandidate:{liveDetailItems:x.fresh.detail}};
         if(x.lock)x.intents=[{workbenchProductId:pid,jobId:'other'}];
         const blockers=['详情图总数已变更（原 42 张，现 49 张），请去「详情图定位」重新定位'];
         if(x.other)blockers.push('规格异常');
         if(x.evidence)return {stage:'preflight',status:'blocked',blockers,receipt:{partial:true}};
         return {stage:'preflight',status:'blocked',blockers};
        }
       }
       if(x.blocks?.[pid])return {status:'blocked',blockers:[x.blocks[pid]]};
       const urls=rec.detail.map(r=>r.url),beforeDetailKeys=urls.map(replaceImageKey);
       const detailReplaced=req.detailOps.map(op=>{
        const newUrl=urls[op.position-1].replace('old-','new-');
        urls[op.position-1]=newUrl;
        return {position:op.position,oldKey:beforeDetailKeys[op.position-1],newUrl,newKey:replaceImageKey(newUrl)};
       });
       const expectedSkus=rec.skus.map(({skuId},i)=>({skuId,specDetailIds:['v'+i]}));
       const skuReplaced=req.skuOps.map(op=>({skuId:expectedSkus[op.specIndex].skuId,specValueId:'v'+op.specIndex,
        oldImgKey:'old'+op.specIndex,newImgKey:replaceImageKey('https://p3-aio.ecombdimg.com/ecom-shop-material/spec-'+op.specIndex+'.png')}));
       x.online={urls,expectedSkus,skuReplaced};
       return {status:x.unknown===pid?'unknown_outcome':'submitted_by_user',exposedToUser:true,
        beforeDetailKeys,afterDetailKeys:urls.map(replaceImageKey),detailReplaced,skuReplaced,expectedSkus,expectedSkuIds:expectedSkus.map(s=>s.skuId)};
      }
      case 'replace-reconcile':{
       const {urls,expectedSkus,skuReplaced}=x.online;
       const groups=[{name:'配置',values:expectedSkus.map(({specDetailIds:[id]})=>({id,imgKey:skuReplaced.find(r=>r.specValueId===id)?.newImgKey||''}))}];
       return {ready:true,shop:x.shop.name,routeId:rec.productId,originProductId:rec.productId,auditStatus:'normal',
        formCleanliness:{readable:true,modifiedFields:[],errorFields:[]},liveDescEqualsOrigin:true,
        detailItems:urls.map(url=>({url})),originSpecGroups:groups,formSpecGroups:groups,originSkus:expectedSkus,formSkus:expectedSkus};
      }
     case 'probe-login':return {logged:true,shop:x.shop.name,hasProfile:true};
     case 'open-reader-batch':return {batchId:'offline'};
     case 'close-reader-batch':return {closed:true};
     case 'background':
      if(x.hold)await new Promise(resolve=>{x.release=resolve;});
      return structuredClone(x.captures?.[pid]||x.fresh);
     case 'save':{
      if(x.fail)throw Error(x.fail);
      if(x.staleRead)x.returnOld=structuredClone(x.record);
       if(req.expectedVersion!==rec.nasVersion||x.failWrite===pid)throw Error('{"code":"VERSION_CONFLICT","status":409}');
      const version=String(Number(req.expectedVersion)+1);
       const stored={...structuredClone(req.map),version,nasVersion:version,updatedByName:'离线样例',updatedAt:'2026-12-30T03:10:00Z'};
       if(x.taskConflict&&req.sourceKind==='auto_realign'){
        const changed=await x.store.getJob(x.before.id);
        changed.links[0].receipt={protected:true};
        await x.store.saveJob(changed);
       }
       if(pid===x.key)x.record=stored;
       else x.extraRecords[pid]=stored;
       return {stored:structuredClone(stored),backfill:{urlUpdated:false,spuUpdated:false,urlSkipped:'local-only',spuSkipped:'local-only'}};
     }
     default: throw Error('未授权的模拟请求 '+req.action);
    }
   }});
  x.el=id=>[...document.querySelectorAll('div')].find(d=>d.shadowRoot).shadowRoot.getElementById(id);
  await document.getElementById('doudian-detail-map-open').onclick();
 },data);
 return page;
}
const act=(page,id)=>page.evaluate(id=>window.fixture.el(id).onclick(),id);
const pick=(page,n)=>page.locator('.dd-thumb[data-position="'+n+'"]').click();
const state=page=>page.evaluate(()=>{
 const {el,record,calls}=window.fixture;
 return {alert:el('dd-alerts').textContent,pill:el('dd-foot-pill').textContent,footer:el('dd-foot-msg').textContent,
  grid:el('dd-grid-origin').textContent,risk:el('risk').textContent,confirmDisabled:el('dd-confirm-ok').disabled,
  saveDisabled:el('btn-save-db').disabled,version:record.nasVersion,bindings:record.bindingConfigs?.length,
  image:el('dd-grid').querySelector('[data-position="6"] img')?.src,
  actions:calls.map(c=>c.action)};
});

// 20 套同链接只导出配置 16 的两张图，另覆盖全量目录和晚到的真实变动。
test('CR680 外部目录以最新快照冻结，开关可见且只向接管传入核准图种',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const scenario of ['旧任务开','旧任务关','旧任务防重','旧任务二次漂移','位移续换','局部双图','全量缩单套','重关联','过期图只隔离','真正修改','准备前另一个配置变化','首写前另一个配置变化',
  '准备前读取失败','首写前读取失败','有未保存草稿']){
  await t.test(scenario,async()=>{
   const page=await open(browser,x=>{
    x.external=true;
    x.rows=Array.from({length:20},(_,i)=>({...x.rows[0],id:'c'+(i+1),name:'配置'+(i+1),
     shortName:'',skuId:String(7000000000001+i),workspaceOrder:i,product:'CR680 '+x.record.spu}));
    const skus=x.rows.map(c=>({skuId:c.skuId,names:[c.name],images:[]}));
    const detail=plan(x.record.detail,6,[20,0]).map(slot=>({...slot,configId:x.rows[slot.number-1]?.id??null}));
    Object.assign(x.record,{counts:[20,0],layoutBands:[{count:20,gapAfter:0}],skus,detail});
    if(scenario==='位移续换'){
     x.preflight=true;
     const before=detail.slice(0,7).map(r=>({url:r.url.replace('old','new')}));
     Object.assign(x.fresh,{skuImagesEnabled:true,loaded:41,detail:[...before,...detail].map(({url},i)=>({position:i+1,url})),
      skus:skus.map(r=>({...r,images:[detail[0].url]})),specs:skus.map(r=>({group:'配置',name:r.names[0]}))});
    }
   });
   try{
    await page.locator('#dd-close-foot').click();
    await page.evaluate(()=>document.getElementById('doudian-detail-replace-sidebar-open').onclick());
    await page.locator('#ddr-new-task').click();
    await page.evaluate(async scenario=>{
     const x=window.fixture;
     const {buildExportManifest,buildExportManifestMeta}=await import('/workbench/image-export-manifest.js');
     const latest=x.rows.map(row=>row.id==='c16'?{...row,nasVersion:'4',price:2400}:row);
     // 模拟传输反序，工作台有效顺序仍按 workspaceOrder，配置 16 的槽位保持不变。
     x.remote=[...latest].reverse();
     x.forceReads=0;
     const selected=scenario==='全量缩单套'?latest:scenario==='过期图只隔离'
      ? [latest[15],{...latest[16],nasVersion:'2',price:100}]
      : [latest[15]];
     const deliveredItems=selected.flatMap(row=>['long','square'].map((layout,i)=>{
      const num=row.name.replace('配置','');
      const name='CR680_'+(i?'sku图/':'配置图/')+num+'_'+row.name+'.png';
      const sha256=(Number(num)*2+i).toString(16).padStart(64,'0');
      return {name,manifestMeta:buildExportManifestMeta({name,config:{...row,layout,skuMode:'dedicated'}},{sha256})};
     }));
     x.scan={folderName:'CR680',folderToken:'fixture',manifests:[{relPath:'导出清单.json',
      data:buildExportManifest({report:{shopId:x.shop.id},deliveredItems})}],
      images:deliveredItems.map(({name,manifestMeta},i)=>({relPath:name,assetId:'asset-'+i,
       sha256:manifestMeta.sha256,width:i%2?1400:1000,height:i%2?1400:1396,bytes:240000,mime:'image/png'}))};
    },scenario);
    await page.locator('#ddr-pick-folder').click();
    await page.locator('#ddr-external-bar').getByText(/匹配 1 条已定位商品/).waitFor();
    const all=scenario==='全量缩单套';
    const toggle=page.locator('#ddr-auto-publish'),badge=page.locator('#ddr-mode-badge');
    assert.ok(await toggle.isVisible());
    assert.ok(!(await page.locator('#ddr-auto-refresh-label').isVisible()));
    if(all){
     assert.ok(await toggle.isChecked());
     await page.locator('.dd-replace-expand-btn').click();
     await page.locator('.dd-replace-picker button',{hasText:'清空'}).click();
     await page.locator('.dd-replace-picker label',{hasText:'配置16（第21张）'}).click();
    }else{
     assert.ok(await toggle.isDisabled());
     assert.match(await page.locator('#ddr-external-bar').textContent(),/配置图 1\/20.*SKU 图 1\/20/);
     await page.locator('.dd-replace-ext-confirm input').check();
     assert.ok(!(await toggle.isChecked()));
    }
    const auto=!all&&scenario!=='过期图只隔离'&&scenario!=='旧任务关';
    if(scenario==='过期图只隔离')assert.ok(await toggle.isDisabled());
    else{
     assert.ok(await toggle.isEnabled());
     await toggle.setChecked(auto);
    }
    assert.equal(await badge.textContent(),auto?'自动发布':'手动发布');

    const initial=await page.evaluate(()=>detailReplaceTasks.getCurrentJob());
    assert.deepEqual(initial.links[0].targets.map(row=>[row.configId,row.position,row.wantDetail,row.wantSku]),
     [['c16',21,true,true]]);
    assert.equal(initial.links[0].frozenBasis.configOrder.find(row=>row.id==='c16').nasVersion,'4');
    // 强刷只返回摘要，现用编辑缓存仍停留在版本 3。
    assert.equal(await page.evaluate(()=>fixture.rows.find(row=>row.id==='c16').nasVersion),'3');
    await page.evaluate(scenario=>{
     const x=window.fixture;
     if(scenario.startsWith('旧任务')){
      x.blocks={[x.key]:'详情图总数已变更（原 34 张，现 41 张），请去「详情图定位」重新定位'};
      const cb=x.el('ddr-auto-refresh-drift');
      cb.checked=scenario==='旧任务开';cb.dispatchEvent(new Event('change'));
     }
     if(scenario==='重关联')x.blocks={[x.key]:'模拟首次预检拦截'};
     if(scenario==='真正修改'){
      const change=rows=>rows.map(row=>row.id==='c16'?{...row,nasVersion:'5',price:2500}:row);
      x.remote=change(x.remote);
     }
     if(scenario==='准备前另一个配置变化'){
      x.remote=x.remote.map(row=>row.id==='c2'?{...row,nasVersion:'4'}:row);
     }
     if(scenario==='首写前另一个配置变化'){
      x.lateRemote=x.remote.map(row=>row.id==='c2'?{...row,nasVersion:'4'}:row);
     }
     if(scenario==='准备前读取失败')x.indexFailure=true;
     if(scenario==='首写前读取失败')x.lateReadFailure=true;
     if(scenario==='有未保存草稿'){
      x.dirtyIds=['c16'];
      x.rows.find(row=>row.id==='c16').price=9900;
     }
    },scenario);
    const run=async()=>{
     await page.locator('#ddr-run').click();
     await page.waitForFunction(()=>!detailReplaceTasks.isRunning());
    };
    const result=()=>page.evaluate(()=>({job:detailReplaceTasks.getCurrentJob(),calls:fixture.calls,
     historyExports:fixture.historyExports}));
    await run();
    let observed=await result();
    if(scenario.startsWith('旧任务')){
     // 进入旧版预检阻断行后，模拟另一窗口在定位页保存，外部目录选择和图种保持不变。
     await page.evaluate(async scenario=>{
      const x=fixture;
      x.blocks=null;
      if(scenario==='旧任务二次漂移')x.preflight=x.repeat=true;
      if(scenario==='旧任务防重')x.intents=[{jobId:'other',workbenchProductId:x.key}];
      x.rows=[...x.remote].reverse();
      const {plan}=await import('/workbench/detail-map-model.js');
      const images=x.record.detail.map(({url})=>({url}));
      images.unshift(...images.slice(0,7).map(r=>({url:r.url.replace('old','new')})));
      Object.assign(x.record,{version:'2',nasVersion:'2',start:13,loaded:41,reviewedDifferences:scenario==='旧任务关',
       detail:plan(images,13,[20,0]).map(slot=>({...slot,configId:x.rows[slot.number-1]?.id??null}))});
     },scenario);
     await page.locator('.dd-replace-act-btn').filter({hasText:/^重试$/}).first().evaluate(button=>button.onclick());
     await page.waitForFunction(()=>!detailReplaceTasks.isRunning());
     observed=await result();
     const calls=observed.calls.filter(c=>c.action==='replace-takeover');
     if(scenario==='旧任务防重'){
      assert.equal(calls.length,1);
      assert.equal(observed.job.links[0].status,'blocked');
      assert.ok(observed.job.paused);
      return;
     }
     assert.deepEqual(calls.map(c=>c.detailOps.map(o=>o.position)),[[21],[28]],JSON.stringify(observed.job.links[0].blockers));
     assert.deepEqual(calls.map(c=>c.autoPublish),[auto,auto]);
     assert.deepEqual(calls.map(c=>c.skuOps.map(o=>o.specIndex)),[[15],[15]]);
     assert.ok(!observed.calls.some(c=>c.action==='replace-stage-asset'||c.action==='background'));
     assert.equal(observed.job.links[0].status,scenario==='旧任务二次漂移'?'blocked':'committed');
     return;
    }
    if(scenario==='重关联'){
     const guide=page.locator('#ddr-history-export [data-external-export-help]');
     assert.ok(await guide.isVisible());
     assert.match(await guide.textContent(),/重新选择含对应图片和导出清单/);
     assert.ok(!(await page.locator('#ddr-history-export button').isVisible()));
     assert.equal(observed.historyExports,undefined);
     await page.evaluate(()=>{fixture.blocks=null;fixture.indexFailure=true;});
     await page.locator('#ddr-pick-folder').click();
     await page.waitForFunction(()=>fixture.toast?.includes('模拟索引读取失败'));
     const failedReattach=await result();
     assert.equal(failedReattach.job.jobId,initial.jobId);
     assert.ok(!failedReattach.job.links[0].externalRetry);
     assert.equal(failedReattach.calls.filter(call=>call.action==='replace-takeover').length,1);
     await page.evaluate(()=>{fixture.indexFailure=false;});
     await page.locator('#ddr-pick-folder').click();
     await page.waitForFunction(()=>detailReplaceTasks.getCurrentJob().links[0].externalRetry);
     await page.locator('.dd-replace-ext-confirm input').check();
     await toggle.check();
     assert.equal((await result()).job.jobId,initial.jobId);
     await run();
     observed=await result();
    }
    const takeovers=observed.calls.filter(call=>call.action==='replace-takeover');
    const stages=observed.calls.filter(call=>call.action==='replace-stage-external-asset');
    if(scenario==='位移续换'){
     assert.deepEqual(takeovers.map(c=>c.detailOps.map(o=>o.position)),[[21],[28]],JSON.stringify(observed.job.links[0].blockers));
     assert.deepEqual(takeovers.map(c=>c.skuOps.map(o=>o.specIndex)),[[15],[15]]);
     assert.deepEqual(stages.map(c=>c.assetId),['asset-0','asset-1','asset-0','asset-1']);
     assert.ok(!observed.calls.some(c=>c.action==='replace-stage-asset'));
     return;
    }
    if(scenario.includes('读取失败')||scenario==='有未保存草稿'){
     assert.equal(takeovers.length,0);
     assert.equal(stages.length,scenario.startsWith('首写前')?2:0);
     assert.equal(observed.calls.filter(call=>call.action==='save').length,0);
     assert.match(observed.job.links[0].blockers.join('；'),scenario==='有未保存草稿'
      ? /检测到未保存本机草稿/
      : scenario.startsWith('首写前')? /\[before-first-write\].*缺少实时状态快照/ : /\[before-render\].*缺少实时状态快照/);
     if(scenario==='有未保存草稿'){
      assert.equal(await page.evaluate(()=>fixture.rows.find(row=>row.id==='c16').price),9900);
     }
     return;
    }
    if(scenario.includes('变化')||scenario==='真正修改'){
     assert.equal(takeovers.length,0);
     assert.equal(stages.length,scenario.startsWith('首写前')?2:0);
     assert.match(observed.job.links[0].blockers.join('；'),scenario==='真正修改'
      ? /在导出后已被修改/ : scenario.startsWith('首写前')? /\[before-first-write\].*配置版本/ : /\[before-render\].*配置版本/);
     if(scenario.includes('变化'))assert.equal(await page.locator('.dd-replace-cat-tag').textContent(),'工作台数据待处理');
     return;
    }
    assert.equal(takeovers.length,scenario==='重关联'?2:1);
    const takeover=takeovers.at(-1);
    assert.equal(takeover.autoPublish,auto);
    assert.deepEqual(takeover.detailOps.map(op=>[op.configId,op.position]),[['c16',21]]);
    assert.deepEqual(takeover.skuOps.map(op=>[op.configId,op.position]),[['c16',21]]);
    assert.equal(observed.job.links[0].status,'committed');
    assert.equal(observed.calls.filter(call=>call.action==='save').length,1);
    await page.locator('#ddr-close').click();
    await page.evaluate(()=>document.getElementById('doudian-detail-replace-sidebar-open').onclick());
    assert.ok(await page.locator('#ddr-run').isDisabled());
    assert.equal((await result()).calls.filter(call=>call.action==='replace-takeover').length,takeovers.length);
   }finally{await page.close();}
  });
 }
});

test('补导保留纯内置目标，内置历史任务重新关联外部图片后显示重选指引',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await open(browser,x=>{x.external=true;});
 try{
  await page.locator('#dd-close-foot').click();
  await page.evaluate(async()=>{
   const x=fixture;
   const {createReplaceJob,buildFrozenLinkPlan}=await import('/workbench/detail-replace-model.js');
   const {products}=await import('/workbench/detail-map-model.js');
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const [product]=products(x.rows,x.shop);
   const link=buildFrozenLinkPlan({product,fullConfigs:x.rows,savedRecord:x.record,candidate:{allConfigs:false,configIds:['c2']}});
   const st=createReplaceStore(x.shop.id);
   const job=createReplaceJob({jobId:'history-export-fixture',shopId:x.shop.id,shop:x.shop.name,plans:[link],mode:'phase2-grayscale'});
   await st.saveJob(job);
   await document.getElementById('doudian-detail-replace-sidebar-open').onclick();
  });
  const button=page.locator('#ddr-history-export button');
  assert.equal(await button.textContent(),'按任务补导');
  await button.click();
  await page.waitForFunction(()=>fixture.historyExports?.length===2);
  assert.deepEqual(await page.evaluate(()=>fixture.historyExports),[['c2','detail'],['c2','sku']]);
  await page.locator('#ddr-close').click();
  await page.evaluate(async()=>{
   const x=fixture;
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const st=createReplaceStore(x.shop.id);
   const job=await st.getJob('history-export-fixture');
   job.links[0].externalRetry=true;
   job.updatedAt+=1;
   await st.saveJob(job);
   x.historyExports=null;
   await document.getElementById('doudian-detail-replace-sidebar-open').onclick();
  });
  const guide=page.locator('#ddr-history-export [data-external-export-help]');
  assert.ok(await guide.isVisible());
  assert.match(await guide.textContent(),/重新选择含对应图片和导出清单/);
  assert.ok(!(await button.isVisible()));
  assert.equal(await page.evaluate(()=>fixture.historyExports),null);
 }finally{await page.close();}
});
async function capture(page,name){
 const result=await state(page);
 if(output){
  mkdirSync(output,{recursive:true});
  await page.screenshot({path:join(output,name+'.png')});
  writeFileSync(join(output,name+'.json'),JSON.stringify(result,null,2));
 }
 return result;
}
// 复原旧版把 id 与 position 单独存到 mappedConfigs，detail 中只记编号的形状。
function oldSlots(x){
 x.rows.forEach(c=>{c.product='C103G · 隔离模拟 '+spu;});
 x.record.mappedConfigs=x.rows.map(({id},i)=>({id,position:i+6,number:i+1,role:'v1'}));
 for(const r of x.record.detail)delete r.configId;
 x.fresh.skus.forEach(s=>s.images=[x.fresh.detail[0].url]);
}

test('旧图位只认可信对应关系，冻结身份、手工乱序、间隔与跳过不靠当前序号恢复',()=>{
 const x=fixture();
 const [product]=products(x.rows,x.shop);
 const build=r=>buildFrozenLinkPlan({product,fullConfigs:x.rows,savedRecord:r,candidate:{allConfigs:false,configIds:['c2','c3']}});
 const trusted=build(x.record);
 oldSlots(x);
 const old=structuredClone(x.record);
 x.record.mappedConfigs.reverse();
 assert.deepEqual(build(x.record).targets,trusted.targets);
 assert.ok(x.record.detail.every(r=>!r.configId));
 delete x.record.mappedConfigs;
 x.record.bindingConfigs=x.rows.map(c=>({id:c.id}));
 assert.ok(!build(x.record).eligible,'仅有整链身份列表不能按数组顺序补位');
 assert.deepEqual(build(restoreSlotOwners(x.record,trusted)).targets,trusted.targets);
 for(const change of [r=>r.version='2',r=>r.shopId='intel',r=>r.workbenchProductId='other',r=>r.detail[0].url+='-x']){
  const r=structuredClone(x.record);change(r);
  assert.equal(restoreSlotOwners(r,trusted),r);
 }
 const lone=fixture().record;
 lone.bindingConfigs=x.record.bindingConfigs;
 delete lone.detail[7].configId;
 assert.equal(restoreSlotOwners(lone).detail[7].configId,'c3');
 for(const change of [r=>r.mappedConfigs[1].id='c3',r=>r.mappedConfigs[1].position=8,
  r=>r.detail[6].configId='c9',r=>r.detail[6].protected=true,r=>r.skippedConfigIds=['c2'],
  r=>r.detail[6].url=r.detail[5].url,r=>r.detail[6].pending=true]){
  const r=structuredClone(old);change(r);
  assert.ok(!build(r).eligible);
 }
 const bands=[{count:2,gapAfter:1},{count:10,gapAfter:0}];
 const manual=applyManualBindings(product,old.detail,6,bands,['c13'],[
  {mode:'config',position:6,configId:'c3'},{mode:'config',position:9,configId:'c1'}]);
 const data={...old,layoutBands:bands,counts:[12,0],skippedConfigIds:['c13'],...manual};
 data.mappedConfigs=data.mappedConfigs.filter(c=>c.id!=='c3');
 data.detail=data.detail.map(({configId,...r})=>r);
 const replay=build(data);
 assert.ok(replay.eligible,replay.blockedReasons.join('；'));
 assert.deepEqual(replay.targets.map(t=>[t.configId,t.position,t.specIndex]),[['c3',6,0],['c2',7,1]]);
 assert.equal(replay.frozenBasis.bindingOwners[7],null);
});

test('旧图位记录在原任务直接继续，成功核实后一次回写，异议与发布锁逐行保留',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await open(browser,oldSlots);
 await act(page,'dd-close-foot');
 await page.evaluate(async()=>{
  const x=window.fixture;
  const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
  const {buildFrozenLinkPlan,createReplaceJob,stableDigest}=await import('/workbench/detail-replace-model.js');
  const {products}=await import('/workbench/detail-map-model.js');
  const plans=[],base=x.rows;
  x.rows=[];x.extraRecords={};x.blocks={};
  for(let i=0;i<103;i++){
   const pid=i?'row-'+i:x.key,spu=i?String(3000000000000000000n+BigInt(i+200)):x.record.productId;
   const configs=base.map(c=>({...c,spu,productId:pid,id:i?pid+'-'+c.id:c.id,product:i?pid:c.product}));
   x.rows.push(...configs);
   const record=i?structuredClone(x.record):x.record;
   if(i){
    Object.assign(record,{spu,productId:spu,doudianProductId:spu,workbenchProductId:pid,detected:{...record.detected,spu,productId:spu}});
    record.mappedConfigs.forEach((m,j)=>{m.id=configs[j].id;});
    x.extraRecords[pid]=record;
   }
   const [product]=products(configs,x.shop);
   const ids=[configs[1].id,configs[2].id];
   const plan=buildFrozenLinkPlan({product,fullConfigs:configs,savedRecord:record,candidate:{allConfigs:false,configIds:ids},wantSku:i!==5});
   if(!plan.eligible)throw Error(plan.blockedReasons.join('；'));
   // 第 6 条为普通等待行；其余按 25d6791 的旧原文和冻结形状落盘。
   if(i!==5){
    const reasons=['旧定位缺少图位配置 ID，请重新核对，请先重新定位','定位槽位校验失败：第 6 张缺少配置 ID，请手工重新定位'];
    plan.frozenBasis.bindingOwners.fill(null);
    plan.frozenBasis.bindingIssues=reasons;
    plan.frozenDigest=stableDigest(plan.frozenBasis);
    plan.eligible=false;plan.targets=[];
    plan.blockedReasons=i<10?reasons:['图序已变化，请重新定位'];
   }
   if(i===1)record.mappedConfigs[1].position=8; // 两个配置争用同一张图
   if(i===2)x.unknown=pid;
   if(i===3)x.failWrite=pid;
   if(i===4)x.blocks[pid]='SKU 图开关状态待核';
   if(i===6)plan.requestedConfigIds=[];
   if(i===9)x.blocks[pid]='无法确定唯一实际商品规格组，请核对';
   plans.push(plan);
  }
  const job=createReplaceJob({shopId:x.shop.id,shop:x.shop.name,plans,title:'隔离模拟 · 旧图位继续换图'});
  job.links[7].status='committed';
  job.links[8].status='under_review';
  job.links[8].commitIntent={operationId:'locked'};
  x.store=createReplaceStore(x.shop.id);
  await x.store.saveJob(job);x.before=await x.store.getJob(job.id);
  await window.openDoudianReplaceTasks([]);
 });
 assert.equal(await page.locator('#ddr-run').innerText(),'继续换图');
 assert.equal(await page.getByRole('button',{name:'按原范围接续'}).count(),0);
 assert.ok(!(await state(page)).actions.some(a=>a==='save'||a==='background'||a==='replace-takeover'));
 if(output){mkdirSync(output,{recursive:true});await page.screenshot({path:join(output,'C103G-start.png')});}
 await page.locator('#ddr-run').click();
 await page.waitForFunction(()=>!window.detailMapReplaceRunning(),null,{timeout:30000});
 const result=await page.evaluate(async()=>{
  const x=window.fixture,job=await x.store.getJob(x.before.id);
  const calls=x.calls.filter(r=>r.action==='replace-takeover'),first=calls[0];
  const relevant=x.calls.filter(r=>r.workbenchProductId===x.key&&['background','save','replace-takeover','replace-reconcile'].includes(r.action));
  return {statuses:job.links.slice(0,10).map(l=>l.status),reasons:job.links.slice(0,10).map(l=>l.blockers),
   attempts:calls.map(r=>r.workbenchProductId),detail:first?.detailOps.map(r=>r.position),spec:first?.skuOps.map(r=>[r.position,r.specIndex]),
   writes:x.calls.filter(r=>r.action==='save').map(r=>r.workbenchProductId),sequence:relevant.map(r=>r.action),
   detailOnly:calls.find(r=>r.workbenchProductId==='row-5')?.skuOps.length,
   version:x.record.nasVersion,owners:x.record.detail.filter(r=>r.configId).map(r=>r.configId),
   updated:x.record.detail.filter(r=>r.url.includes('new-')).map(r=>r.position),
   locks:[2,3,8].map(i=>!!job.links[i].commitIntent),
   unchanged:job.links.every((l,i)=>[0,2,3,4,5,9].includes(i)||JSON.stringify(l)===JSON.stringify(x.before.links[i])),
   unknownVersion:x.extraRecords['row-2'].nasVersion,failedVersion:x.extraRecords['row-3'].nasVersion};
 });
 if(output){writeFileSync(join(output,'C103G-result.json'),JSON.stringify(result,null,2));await page.screenshot({path:join(output,'C103G-end.png')});}
 assert.deepEqual(result.attempts,[key,'row-2','row-3','row-4','row-5','row-9'],JSON.stringify(result));
 assert.deepEqual(result.statuses,['committed','blocked','unknown_outcome','reconcile_only','blocked','committed','blocked','committed','under_review','blocked']);
 assert.deepEqual(result.detail,[7,8]);assert.deepEqual(result.spec,[[7,1],[8,2]]);
 assert.deepEqual(result.sequence,['replace-takeover','replace-reconcile','save']);
 assert.deepEqual(result.writes,[key,'row-3','row-5']);assert.equal(result.detailOnly,0);
 assert.deepEqual(result.locks,[true,true,true]);assert.ok(result.unchanged);
 assert.equal(result.version,'2');assert.equal(result.unknownVersion,'1');assert.equal(result.failedVersion,'1');
 assert.deepEqual(result.updated,[7,8]);assert.deepEqual(result.owners,rows.map(c=>c.id));
 assert.match(result.reasons[4].join(''),/开关/);assert.match(result.reasons[9].join(''),/规格组/);
 // 再次点继续，只可重新核对仍缺少真实证据的行，禁止重传已经成功或结果未明的图片。
 await page.locator('#ddr-run').click();
 await page.waitForFunction(()=>!window.detailMapReplaceRunning());
 assert.equal(await page.evaluate(()=>window.fixture.calls.filter(c=>c.action==='replace-takeover').length),6);
});

function shiftFixture(x){
   // 仅模拟用户描述的布局，配置 ID、图键和间隔位置均为测试值。
   x.rows=Array.from({length:20},(_,i)=>({...x.rows[0],id:'c'+(i+1),name:'配置'+(i+1),
    skuId:String(7000000000001+i),workspaceOrder:i,product:'CR680 '+x.record.spu}));
   const skus=x.rows.map(c=>({skuId:c.skuId,names:[c.name],images:[]}));
   const images=Array.from({length:42},(_,i)=>({url:'https://p3-aio.ecombdimg.com/ecom-shop-material/old-'+(i+1)+'.png'}));
   const bands=[{count:10,gapAfter:1},{count:10,gapAfter:0}];
   Object.assign(x.record,{skus,loaded:42,start:9,layoutBands:bands,counts:[20,0],bindingConfigs:x.rows.map(({id})=>({id})),
    detail:plan(images,9,bands).map(r=>({...r,configId:x.rows[r.number-1]?.id??null}))});
   const extra=images.slice(0,7).map(r=>({url:r.url.replace('old','new')}));
   Object.assign(x.fresh,{skus,loaded:49,detail:[images[0],...extra,...images.slice(1)].map((r,i)=>({...r,position:i+1}))});
}

test('换图预检仅数量变化，自动更新一次再按新图位复检',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const flag of ['normal','legacy','sequence','other','repeat','staleRead','taskConflict','lock','sku','conflict','changed','evidence','mixed']){
  await t.test(flag,async t=>{
   const page=await open(browser,x=>{
    shiftFixture(x);
    x.preflight=true;x[flag]=true;
    if(flag==='conflict')x.failWrite=x.key;
    if(flag==='sequence'){x.fresh.detail.length=42;x.fresh.loaded=42;}
    if(flag==='changed'||flag==='mixed')x.fresh.detail[15].url=x.fresh.detail[15].url.replace('old','changed');
   });
   t.after(()=>page.close());
   await act(page,'dd-close-foot');
   await page.evaluate(async()=>{
    const x=fixture;
    const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
    const {buildFrozenLinkPlan,createReplaceJob}=await import('/workbench/detail-replace-model.js');
    const {products}=await import('/workbench/detail-map-model.js');
    const [product]=products(x.rows,x.shop);
    const plan=buildFrozenLinkPlan({product,fullConfigs:x.rows,savedRecord:x.record,
     candidate:{allConfigs:false,configIds:['c1','c11']},wantDetail:true,wantSku:!!x.sku});
    if(!plan.eligible)throw Error(plan.blockedReasons.join('；'));
    const plans=[plan];
    if(x.mixed){
     const spu='3000000000000000002',pid='second';
     const cfgs=x.rows.map(c=>({...c,id:'other-'+c.id,productId:pid,spu}));
     const record=structuredClone(x.record);
     Object.assign(record,{spu,productId:spu,workbenchProductId:pid,doudianProductId:spu,detected:{...record.detected,spu,productId:spu}});
     for(const row of record.detail)if(row.configId)row.configId='other-'+row.configId;
     for(const row of record.bindingConfigs)row.id='other-'+row.id;
     x.rows.push(...cfgs);x.extraRecords={[pid]:record};
     plans.push(buildFrozenLinkPlan({product:products(cfgs,x.shop)[0],fullConfigs:cfgs,savedRecord:record,
      candidate:{allConfigs:false,configIds:['other-c1']},wantDetail:true,wantSku:false}));
    }
    const job=createReplaceJob({shopId:x.shop.id,shop:x.shop.name,plans,title:'位移隔离'});
    if(x.legacy)Object.assign(job.links[0],{status:'blocked',blockers:['详情图总数已变更（原 42 张，现 49 张），请去「详情图定位」重新定位']});
    x.store=createReplaceStore(x.shop.id);x.before=job;
    await x.store.saveJob(job);
    await window.openDoudianReplaceTasks([]);
   });
   await runOld(page);
   const {row,ops,saves,reads}=await page.evaluate(async()=>{
    const x=fixture,job=await x.store.getJob(x.before.id);
    return {row:job.links[0],ops:x.calls.filter(c=>c.action==='replace-takeover').map(c=>c.detailOps.map(o=>o.position)),
     saves:x.calls.filter(c=>c.action==='save').map(c=>c.sourceKind),reads:x.calls.filter(c=>c.action==='background').length};
   });
   if(flag==='mixed'){
    assert.deepEqual(ops,[[9,20],[9]]);
    assert.deepEqual(saves,['replace_commit']);
    assert.equal(row.status,'blocked');
    return;
   }
   if(flag==='evidence'){
    assert.equal(ops.length,1);assert.equal(reads,0);assert.equal(saves.length,0);
    assert.match(row.status,/unknown/i);return;
   }
   const ok=['normal','legacy','sequence'].includes(flag);
   assert.deepEqual(ops,ok||flag==='repeat'?[[9,20],[16,27]]:[[9,20]],JSON.stringify(row.blockers));
   assert.equal(reads,['lock','other'].includes(flag)?0:1);
   assert.deepEqual(saves,ok?['auto_realign','replace_commit']:['other','lock','sku','changed'].includes(flag)?[]:['auto_realign']);
   if(flag==='taskConflict')assert.ok(row.receipt.protected);
   else assert.equal(row.status,ok?'committed':'blocked',JSON.stringify(row.blockers));
  });
 }
});

test('总览一键更新只采集已选隐藏商品，保存回读后再次运行未变跳过',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await open(browser,shiftFixture);
 await page.locator('#tab-overview').click();
 const button=page.locator('#dd-overview-update');
 await page.locator('.dd-overview-check input').check();
 await page.locator('#dd-overview-search').fill('隐藏已选');
 assert.match(await button.textContent(),/已选1 个，含隐藏 1 个/);
 for(let i=1;i<=2;i++){
  await button.click();
  await page.waitForFunction(()=>!fixture.el('dd-overview-update').disabled);
  const status=await page.locator('#dd-update-progress').textContent();
  assert.match(status,i===1?/已更新 1/:/未变 1/);
 }
 const result=await page.evaluate(()=>({start:fixture.record.start,actions:fixture.calls.map(c=>c.action)}));
 assert.equal(result.start,16);
 assert.equal(result.actions.filter(a=>a==='save').length,1);
 assert.equal(result.actions.filter(a=>a==='close-reader-batch').length,2);
 assert.ok(!result.actions.some(a=>a.startsWith('replace-')));
});

test('总览串行混批保留手绑和保护，暂停释放读取器，继续不重复保存',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await open(browser,x=>{
  shiftFixture(x);
  const [product]=products(x.rows,x.shop);
  const manual=[{position:9,mode:'config',configId:'c1'},{position:32,mode:'protect'}];
  Object.assign(x.record,applyManualBindings(product,x.record.detail,9,x.record.layoutBands,[],manual));
  const other='3000000000000000002';
  x.rows.push({...x.rows[0],id:'extra',productId:'extra',product:'异常',spu:other},
   {...x.rows[0],id:'missing',productId:'missing',product:'未定位',spu:'3000000000000000003'});
  x.extraRecords={extra:{...x.record,workbenchProductId:'extra',productId:other,doudianProductId:other,spu:other}};
  x.hold=true;
 });
 await page.locator('#tab-overview').click();
 const button=page.locator('#dd-overview-update');
 assert.match(await button.textContent(),/全店2 个/);
 await button.click();
 await page.waitForFunction(()=>!!fixture.release);
 await page.locator('#dd-update-pause').click();
 await page.evaluate(()=>{fixture.hold=false;fixture.release();});
 await page.waitForFunction(()=>fixture.el('dd-update-pause').textContent==='继续');
 assert.ok(await button.isDisabled());
 assert.ok(await page.locator('#dd-overview-batch').isDisabled());
 await page.locator('#dd-overview-search').fill('不存在');
 await page.locator('#dd-update-pause').click();
 await page.waitForFunction(()=>fixture.el('dd-update-stop').hidden);
 assert.match(await page.locator('#dd-update-status').textContent(),/已完成 2.2.*已更新 1.*待核对 1/);
 const result=await page.evaluate(()=>({bindings:fixture.record.manualBindings,calls:fixture.calls.map(c=>c.action)}));
 assert.deepEqual(result.bindings.map(r=>[r.position,r.mode]),[[16,'config'],[39,'protect']]);
 assert.equal(result.calls.filter(a=>a==='save').length,1);
 assert.equal(result.calls.filter(a=>a==='close-reader-batch').length,2);
 assert.ok(await button.isDisabled());
});

test('更新定位等待期间停止或失权，晚回包不写入',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const flag of ['stop','lost','shop']){
  const page=await open(browser,x=>{shiftFixture(x);x.hold=true;});
  await page.locator('#tab-overview').click();
  await page.locator('#dd-overview-update').click();
  await page.waitForFunction(()=>!!fixture.release);
  if(flag==='stop')await page.locator('#dd-update-stop').click();
  await page.evaluate(flag=>{
   if(flag==='lost')fixture.allowed=false;
   if(flag==='shop')fixture.shop={id:'other',name:'其他店铺'};
   fixture.release();
  },flag);
  await page.waitForFunction(()=>fixture.el('dd-update-stop').hidden);
  const {actions}=await state(page);
  assert.ok(!actions.includes('save')&&actions.includes('close-reader-batch'));
  await page.close();
 }
});

test('旧定位重新采集与人工确认',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 await t.test('CR680 合成 42→49 张，确认一次保存并回读 20 个顺位和一个间隔',async t=>{
  const page=await open(browser,shiftFixture);
  t.after(()=>page.close());
  await act(page,'refresh');
  const preview=await state(page);
  assert.match(preview.alert,/整段后移7 张.*#9 → #16.*净增7/);
  assert.ok(!preview.saveDisabled&&!preview.actions.includes('save'));
  await page.locator('#dd-alerts summary').click();
  assert.match(preview.alert,/#19 → #26 间隔/);
  await act(page,'btn-save-db');
  const stored=await page.evaluate(()=>fixture.record);
  assert.equal(stored.start,16);
  assert.equal(stored.detail[25].role,'gap');
  assert.equal(stored.manualBindings?.length||0,0);
  assert.deepEqual(stored.detail.filter(r=>r.configId).map(r=>r.configId),Array.from({length:20},(_,i)=>'c'+(i+1)));
  const {actions}=await state(page);
  assert.equal(actions.filter(a=>a==='save').length,1);
  assert.ok(actions.lastIndexOf('read')>actions.lastIndexOf('save'));
 });
 await t.test('34 图中第 6 张已更换，反序的 13 个 SKU 保持业务数据原样',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await capture(page,'01-restored');
  await act(page,'refresh');
  const raw=await capture(page,'02-collected');
  assert.equal(raw.saveDisabled,true);
  await pick(page,6);
  const preview=await capture(page,'03-preview');
  assert.match(preview.alert,/素材变化|第 6 张/);
  assert.doesNotMatch(preview.alert,/缺少旧 SKU/);
  assert.match(preview.image,/new-6/);
  assert.equal(preview.confirmDisabled,false);
  assert.equal(preview.saveDisabled,true);
  await page.locator('#dd-confirm-ok').check();
  assert.equal((await state(page)).saveDisabled,false);
  await act(page,'btn-save-db');
  const saved=await capture(page,'04-saved');
  assert.equal(saved.version,'2');
  assert.equal(saved.bindings,13);
  assert.equal(saved.pill,'已保存');
  assert.equal(saved.actions.filter(a=>a==='background').length,1);
  assert.equal(saved.actions.filter(a=>a==='save').length,1);
  assert.ok(saved.actions.lastIndexOf('read')>saved.actions.lastIndexOf('save'));
  const stored=await page.evaluate(()=>window.fixture.record);
  assert.deepEqual(stored.bindingConfigs,rows.map(({id})=>({id})));
  assert.deepEqual(stored.detail.slice(5,18).map(x=>x.configId),rows.map(c=>c.id));
  assert.match(stored.detail[5].url,/new-6/);
  assert.equal(stored.skus[0].skuId,rows[12].skuId);
  assert.doesNotMatch(saved.alert,/缺少旧 SKU|补齐/);
 });
 await t.test('定位版本冲突后刷新基线，保留已采新图和首图，重新确认再保存',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await act(page,'refresh');
  await pick(page,6);
  await page.locator('#dd-confirm-ok').check();
  await page.evaluate(()=>Object.assign(window.fixture.record,{nasVersion:'2',version:'2'}));
  await act(page,'btn-save-db');
  assert.equal((await state(page)).pill,'版本冲突');
  await act(page,'dd-conflict-refresh');
  const refreshed=await capture(page,'05-conflict-refresh');
  assert.match(refreshed.image,/new-6/);
  assert.equal(refreshed.saveDisabled,true);
  await page.locator('#dd-confirm-ok').check();
  await act(page,'btn-save-db');
  const result=await state(page);
  assert.equal(result.actions.filter(x=>x==='background').length,1);
  assert.equal(result.version,'3');
 });
 await t.test('普通换件沿用原图位，旧定位没有逐套 SKU 不触发重采或重存',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await act(page,'dd-close-foot');
  await page.evaluate(()=>window.openDoudianReplaceTasks([window.fixture.key]));
  const count=await page.locator('.dd-replace-col-count').first().innerText();
  if(output)await page.screenshot({path:join(output,'12-new-task.png')});
  assert.match(count,/13 套/);
  assert.equal(await page.locator('.dd-replace-relocate-btn').count(),0);
  const result=await state(page);
  assert.equal(result.version,'1');
  assert.ok(!result.actions.some(a=>a==='background'||a==='save'||a==='replace-takeover'));
 });

 await t.test('已存图位未变时无需为缺少旧 SKU 再次确认，浏览不自动写入',async t=>{
  const page=await open(browser,x=>{x.fresh.detail[5].url=x.record.detail[5].url;});
  t.after(()=>page.close());
  const before=await state(page);
  assert.match(before.grid,/已存定位/);
  assert.doesNotMatch(before.alert,/请先重新采集|旧 SKU/);
  assert.ok(!before.actions.includes('save'));
  await act(page,'refresh');
  const ready=await state(page);
  assert.match(ready.grid,/本次采集/);
  assert.doesNotMatch(ready.alert,/缺少旧 SKU|素材变化/);
  assert.ok(!ready.actions.includes('save'));
  assert.equal(ready.saveDisabled,false,JSON.stringify(ready));
 });
 await t.test('间隔、手工绑定与已采新图在失败后留存，重试只提交原来的预览',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await act(page,'refresh');await pick(page,6);
  await page.locator('[data-gap-pos="9"]').click();
  await act(page,'dd-manual-bind-toggle');
  await page.locator('[data-position="21"] .dd-bind-select').selectOption('config:c2');
  await act(page,'dd-manual-bind-toggle');
  await page.locator('#dd-confirm-ok').check();
  await page.evaluate(()=>{window.fixture.fail='保存失败，离线测试';});
  await act(page,'btn-save-db');
  const failed=await state(page);
  assert.equal(failed.version,'1');
  assert.match(failed.image,/new-6/);
  assert.equal(failed.saveDisabled,false);
  await page.evaluate(()=>{window.fixture.fail='';});
  await act(page,'btn-save-db');
  const result=await state(page);
  assert.equal(result.actions.filter(x=>x==='background').length,1);
  assert.equal(result.version,'2',JSON.stringify(result));
  const saved=await page.evaluate(()=>window.fixture.record);
  assert.equal(saved.detail[8].role,'gap');
  assert.equal(saved.detail[20].configId,'c2');
  assert.equal(saved.detail.filter(x=>x.configId).length,13);
  assert.deepEqual(saved.bindingConfigs.find(x=>x.id==='c2'),{id:'c2'});
  assert.doesNotMatch(result.alert,/缺少旧 SKU|补齐/);
 });
 await t.test('关窗取消和明确丢弃均不写定位',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await act(page,'refresh');await pick(page,6);
  await page.locator('#dd-confirm-ok').check();
  await page.locator('#dd-close-foot').click();
  await page.locator('#dd-keep').click();
  assert.match((await state(page)).image,/new-6/);
  await page.locator('#dd-close-foot').click();
  await page.locator('#dd-discard').click();
  await page.locator('#doudian-detail-dialog').waitFor({state:'hidden'});
  assert.equal((await state(page)).actions.includes('save'),false);
 });
 await t.test('错误、缺失、重复的 SKU，错店、错链接、重复图均禁止补齐',async t=>{
  for(const alter of [
   x=>x.fresh.skus[0].skuId='922000000001',
   x=>x.fresh.skus.pop(),
   x=>x.fresh.skus[1].skuId=x.fresh.skus[0].skuId,
   x=>x.fresh.shopId='wrong',
   x=>x.fresh.workbenchProductId='wrong',
   x=>x.fresh.detail[9].url=x.fresh.detail[8].url
  ]){
   const page=await open(browser,alter);
   try{
    await act(page,'refresh');
    if((await state(page)).image?.includes('new-6'))await pick(page,6);
    const s=await state(page);
    assert.equal(s.saveDisabled,true,alter.toString()+JSON.stringify(s));
    assert.equal(s.actions.includes('save'),false);
   }finally{await page.close();}
  }
 });
 await t.test('核准后失权、切号或版本缺失，均未发出任何写请求',async()=>{
  for(const mode of ['lost','account','version']){
   const page=await open(browser,x=>{if(mode==='version')delete x.record.nasVersion;});
   try{
    await act(page,'refresh');await pick(page,6);
    await page.locator('#dd-confirm-ok').check();
    await page.evaluate(mode=>{
     if(mode==='lost')window.fixture.allowed=false;
     if(mode==='account')window.fixture.actor='another';
    },mode);
    await act(page,'btn-save-db');
    assert.equal((await state(page)).actions.includes('save'),false,mode);
   }finally{await page.close();}
  }
 });
 await t.test('缺少当前或历史 SKU 编号仍能保留图位，两端独立数据不补绑',async t=>{
  const page=await open(browser,x=>{
   x.rows=x.rows.map(c=>({...c,skuId:''}));
   x.record.skus.forEach(r=>r.skuId='');
  });
  t.after(()=>page.close());
  await act(page,'refresh');await pick(page,6);
  await page.locator('#dd-confirm-ok').check();
  await act(page,'btn-save-db');
  const record=await page.evaluate(()=>window.fixture.record);
  assert.equal(record.nasVersion,'2',JSON.stringify(await state(page)));
  assert.equal(record.skus[0].skuId,rows[12].skuId);
  assert.deepEqual(record.bindingConfigs,rows.map(({id})=>({id})));
 });

 await t.test('真实回读仍是旧版本时提示核对，不消费本次采集',async t=>{
  const page=await open(browser,x=>{x.staleRead=true;});
  t.after(()=>page.close());
  await act(page,'refresh');await pick(page,6);
  await page.locator('#dd-confirm-ok').check();
  await act(page,'btn-save-db');
  const s=await state(page);
  assert.notEqual(s.pill,'已保存');
  assert.match(s.image,/new-6/);
  assert.match(s.alert+s.footer,/回读不一致/);
  assert.equal(s.actions.filter(x=>x==='save').length,1);
 });
 await t.test('持久化 103 条任务按链接归类，列表合并旧文案，明细保留原文与冲突，不改历史',async t=>{
  const page=await open(browser);
  t.after(()=>page.close());
  await act(page,'dd-close-foot');
  await page.evaluate(async()=>{
   const x=window.fixture;
   const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {buildFrozenLinkPlan,createReplaceJob,stableDigest}=await import('/workbench/detail-replace-model.js');
   const {products}=await import('/workbench/detail-map-model.js');
   const [product]=products(x.rows,x.shop);
   const blocked=buildFrozenLinkPlan({product,fullConfigs:x.rows,savedRecord:x.record,candidate:{allConfigs:false,configIds:['c2','c3']}});
   const rows=[...x.rows],plans=[];
   x.extraRecords={};
   // 两个旧文本样本之一还包含真实冲突，另 87 条用素材图序变化模拟，避免由分类反推根因。
   const oldText=rows.map(c=>c.name+' 缺少旧 SKU 对应关系').join('；')+'，请先重新定位';
   blocked.eligible=false;
   blocked.targets=[];
   blocked.frozenBasis.bindingIssues=[oldText];
   blocked.frozenDigest=stableDigest(blocked.frozenBasis);
   for(let i=0;i<103;i++){
    const plan=structuredClone(blocked);
    if(i>0){
     const pid='offline-'+i,spu=String(3000000000000000000n+BigInt(i+100));
     const name='隔离测试链接 '+i;
     rows.push({...rows[0],id:'config-'+i,productId:pid,product:name,spu,skuId:'80000000'+i});
     Object.assign(plan,{workbenchProductId:pid,doudianProductId:spu,expectedSpu:spu,productName:name,requestedConfigIds:['config-'+i]});
     x.extraRecords[pid]={...x.record,workbenchProductId:pid,productId:spu,spu,doudianProductId:spu};
    }
    plan.blockedReasons=i===0?[oldText]:i===1?[oldText,'配置 7 的 SKU 实际不符']:i<89?['图序已变化，请重新定位']:i===89?['工作台配置已变化']:[];
    // 缺少原目标的旧报错只能复核，严禁按整链恢复。
    if(i===2){plan.requestedConfigIds=[];plan.blockedReasons=[oldText];}
    if(i>=90){plan.eligible=true;plan.targets=[{configId:'config-'+i,position:6,number:1,wantSku:true,wantDetail:true}];}
    plans.push(plan);
   }
   x.rows=rows;
   const job=createReplaceJob({shopId:x.shop.id,shop:x.shop.name,plans,title:'隔离模拟 · 103 条历史任务'});
   for(const link of job.links)link.allTargets=[...link.targets];
   x.store=createReplaceStore(x.shop.id);
   await x.store.saveJob(job);
   x.before=await x.store.getJob(job.id);
   await window.openDoudianReplaceTasks([]);
  });
  const get=id=>page.locator('#'+id).innerText();
  const result={status:await get('ddr-status-tabs'),categories:await get('ddr-exception-bar'),pick:await get('ddr-batch-relocate-bar'),
   count:await page.locator('.dd-replace-col-count').first().innerText(),
   brief:await page.locator('.dd-replace-inline-note').first().innerText(),
   mixed:await page.locator('.dd-replace-inline-note').nth(1).innerText()};
  if(output)await page.screenshot({path:join(output,'10-existing.png')});
  await page.locator('.dd-replace-expand-btn').first().click();
  result.raw=(await page.locator('.dd-replace-row-detail .dd-replace-blockers:visible').allTextContents()).join('');
  await page.locator('#ddr-tab-history').click();
  await page.locator('.dd-hist-toggle-btn').first().click();
  result.history=await page.locator('.dd-hist-reason-err').first().innerText();
  if(output)await page.screenshot({path:join(output,'11-existing-history.png')});
  result.unchanged=await page.evaluate(async()=>{
   const x=window.fixture;
   return JSON.stringify(x.before)===JSON.stringify(await x.store.getJob(x.before.id));
  });
  if(output)writeFileSync(join(output,'history.json'),JSON.stringify(result,null,2));
  assert.match(result.status,/待换图\s*\(13\)/);
  assert.match(result.status,/异常跳过\s*\(90\)/);
  assert.match(result.categories,/定位\/图序已变（89）/);
  assert.match(result.categories,/工作台数据待处理（1）/);
  assert.match(result.pick,/可重新定位异常 89 条 · 已选 0 条/);
  assert.match(result.count,/^0 套/);
  assert.match(result.brief,/可直接重试.*原 2 套/);
  assert.match(result.mixed,/配置 7 的 SKU 实际不符/);
  assert.match(result.history,/旧定位缺少 13 套配置的 SKU 对应记录/);
  assert.equal(result.raw.match(/缺少旧 SKU/g).length,13);
  assert.equal(result.unchanged,true);
  assert.ok(!(await state(page)).actions.some(a=>a==='save'||a==='background'));
   // 用户只点原行重试。原目标外的 102 条、未变图位与其他定位均不写。
   await page.locator('#ddr-tab-current').click();
   const resume=page.getByRole('button',{name:'重试',exact:true}).first();
   assert.equal(await page.getByRole('button',{name:'按原范围接续'}).count(),0);
   // 人工接续也要重新检查权限和版本，拒绝后原任务保持不变。
   await page.evaluate(()=>window.fixture.allowed=false);
   await resume.click();
   await page.waitForFunction(()=>window.fixture.toast?.includes('权限'));
   await page.evaluate(()=>{const x=window.fixture;x.allowed=true;x.toast='';x.record.nasVersion='3';x.record.version='3';});
   await resume.click();
   await page.waitForFunction(()=>window.fixture.toast?.includes('定位或配置已变化'));
   assert.ok(await page.evaluate(async()=>{
    const x=window.fixture;
    x.record.nasVersion=x.record.version='1';x.toast='';
    return JSON.stringify(x.before)===JSON.stringify(await x.store.getJob(x.before.id));
   }));
   await resume.click();
   await page.waitForFunction(()=>!window.detailMapReplaceRunning?.());
  const restored=await page.evaluate(async()=>{
   const x=window.fixture;
   const [link,...others]=(await x.store.getJob(x.before.id)).links;
    return {status:link.status,toast:x.toast,targets:link.targets.map(t=>[t.configId,t.specIndex]),untouched:JSON.stringify(others)===JSON.stringify(x.before.links.slice(1)),
    actions:x.calls.map(r=>r.action)};
  });
  if(output)writeFileSync(join(output,'recovery.json'),JSON.stringify(restored,null,2));
   assert.equal(restored.status,'committed',JSON.stringify(restored));
   assert.deepEqual(restored.targets,[['c2',1],['c3',2]]);
  assert.equal(restored.untouched,true);
   assert.deepEqual(restored.actions.filter(a=>['background','save','replace-takeover','replace-reconcile'].includes(a)),
    ['replace-takeover','replace-reconcile','save']);
 });
});

// A–F 为合成旧定位。只给定历史槽位与有效 ID，当前顺序、跳过行、规格行均不提供配对证据。
const ids='803ef4f6 78750ab1 2e6774ec d2e4cfd7 215b38eb e098dd9c c084a88a 7deb0fc5 a046c948 31f3077b'.split(' ');
function x400(x,kind){
 x.shop={id:'intel',name:'英特尔官方旗舰店'};
 x.rows=x.rows.slice(0,10).map((row,i)=>({...row,shopId:'intel',product:'X400CG 竖装无卡 · 隔离样例',id:ids[i]}));
 x.rows.push({...x.rows[0],id:'skip',name:'旗舰颜值升级包',shortName:'旗舰颜值升级包',skuId:'',workspaceOrder:10});
 const r=x.record,images=r.detail.map(({position,url})=>({position,url}));
 const common={shop:x.shop.name,detected:{...r.detected,shop:x.shop.name},skus:r.skus.slice(0,10)};
 Object.assign(x.fresh,structuredClone(common),{detail:images,skuImagesEnabled:true});
 x.fresh.skus.forEach((s,i)=>{s.images=[images[i].url];});
 x.fresh.specs=x.fresh.skus.map((s,i)=>({id:'v'+i,group:'配置',name:s.names[0],image:s.images[0]}));
 Object.assign(r,common,{shopId:'intel',start:9,counts:[10,0],layoutBands:[{count:10,gapAfter:0}],skippedConfigIds:['skip'],
  detail:plan(images,9,[10,0]),mappedConfigs:ids.map((id,i)=>({id,position:i+9,number:i+1,role:'v1'}))});
 if(kind==='B'||kind==='E')r.bindingConfigs=x.rows.map(({id})=>({id}));
 if(kind==='B')delete r.mappedConfigs;
 if(kind==='C')r.mappedConfigs[1].position=9;
 if(kind==='D'||kind==='E'){
  [x.rows[0],x.rows[1]]=[x.rows[1],x.rows[0]];
  x.rows.forEach((row,i)=>{row.workspaceOrder=i;});
 }
 if(kind==='F'){
  r.layoutBands=[{count:2,gapAfter:1},{count:8,gapAfter:0}];
  Object.assign(r,applyManualBindings(products(x.rows,x.shop)[0],r.detail,9,r.layoutBands,['skip'],[
   {position:9,mode:'config',configId:ids[1]},{position:10,mode:'config',configId:ids[0]}
  ]));
 }
 for(const row of r.detail)delete row.configId;
}
const expectedOwners=kind=>kind==='F'?[ids[1],ids[0],null,...ids.slice(2)]:ids;
function assertOwners(record,kind,start=9){
 const expected=expectedOwners(kind);
 assert.deepEqual(record.detail.slice(start-1,start-1+expected.length).map(r=>r.configId??null),expected);
 assert.deepEqual(record.skippedConfigIds,['skip']);
}
async function openOldTask(page){
 await act(page,'dd-close-foot');
 await page.evaluate(async ids=>{
  const x=window.fixture;
  const {createReplaceStore}=await import('/workbench/detail-replace-store.js');
  const {buildFrozenLinkPlan,createReplaceJob,stableDigest}=await import('/workbench/detail-replace-model.js');
  const {products}=await import('/workbench/detail-map-model.js');
  const [product]=products(x.rows,x.shop);
  const plan=buildFrozenLinkPlan({product,fullConfigs:x.rows,savedRecord:x.record,candidate:{allConfigs:false,configIds:ids.slice(1,3)},wantSku:true});
  const reasons=['旧定位缺少图位配置 ID，请重新核对，请先重新定位','定位槽位校验失败：第 9 张缺少配置 ID，请手工重新定位'];
  plan.frozenBasis.bindingOwners.fill(null);
  plan.frozenBasis.bindingIssues=reasons;
  plan.frozenDigest=stableDigest(plan.frozenBasis);
  plan.eligible=false;plan.targets=[];plan.blockedReasons=reasons;
  const job=createReplaceJob({shopId:x.shop.id,shop:x.shop.name,plans:[plan],title:'离线模拟'});
  x.store=createReplaceStore(x.shop.id);
  await x.store.saveJob(job);
  x.before=await x.store.getJob(job.id);
  await window.openDoudianReplaceTasks([]);
 },ids);
}
async function runOld(page){
 await page.locator('#ddr-run').click();
 await page.waitForFunction(()=>!window.detailMapReplaceRunning());
 return page.evaluate(async()=>{
  const x=window.fixture,job=await x.store.getJob(x.before.id);
  const calls=x.calls.filter(r=>['replace-takeover','replace-reconcile','save'].includes(r.action));
  return {status:job.links[0].status,locks:!!job.links[0].commitIntent,ops:calls[0]?.skuOps?.map(o=>[o.position,o.specIndex]),
   reasons:job.links[0].blockers,sequence:calls.map(r=>r.action),record:x.record};
 });
}
test('X400CG 旧脚本无 ID 选区沿用原图位，不将名单、争位或重复图当作配对证据',()=>{
 for(const kind of 'ABCDE'){
  const x=fixture();x400(x,kind);
  const payload={...x.fresh,start:9,counts:[10,0],detail:plan(x.fresh.detail,9,[10,0])};
  const ingest=()=>bridgeDecision({lookup:false,shopId:'intel',payload,records:{[key]:x.record}},x.rows);
  const result=ingest();
  if('BC'.includes(kind))assert.equal(result.status,'pending_review');
  else{
   assert.equal(result.status,'saved',result.reason);
   assertOwners(result.map,kind);
   // 新图只有在原槽与当前有效顺序逐一吻合时，才能用主动选区确认。调序后缺原图必须待核。
   payload.detail[8].url=payload.detail[8].url.replace('old-','new-');
   assert.equal(ingest().status,kind==='A'?'saved':'pending_review');
   payload.detail[8].url=payload.detail[9].url;
   assert.equal(ingest().status,'pending_review');
  }
  assert.equal(x.record.detail[8].configId,undefined);
 }
});
test('X400CG 维护补全、重采与全店总览共用可信归属，旧图不留白',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const kind of 'ABCDEF')await t.test(kind,async t=>{
  const page=await open(browser,x=>x400(x,kind));t.after(()=>page.close());
  const restored=await state(page);
  assert.match(restored.image||'',/old-6/,JSON.stringify(restored));
  assert.equal(restored.version,'1');
  assert.ok(!restored.actions.includes('save'));
  const review='BC'.includes(kind);
  if(review){
   assert.match(restored.alert,kind==='B'?/缺少图位配置 ID/:/争用/);
   assert.equal(restored.saveDisabled,true);
  }else assert.doesNotMatch(restored.alert,/缺少图位配置 ID|未绑定 →|缺少旧 SKU/);
  await page.locator('#tab-overview').click();
  await page.locator('.dd-overview-row').first().waitFor();
  assert.match(await page.locator('.dd-overview-row').first().textContent(),review?/待核对/:/可换图/);
  if(review)return;
  await page.locator('.dd-overview-row button').first().click();
  await act(page,'refresh');
  const preview=await state(page);
  assert.doesNotMatch(preview.alert,/缺少图位配置 ID|未绑定 →|缺少旧 SKU/);
  if(preview.saveDisabled&&!preview.confirmDisabled)await page.locator('#dd-confirm-ok').check();
  assert.equal((await state(page)).saveDisabled,false,JSON.stringify(preview));
  await act(page,'btn-save-db');
  assert.equal((await state(page)).version,'2',JSON.stringify(await state(page)));
  assertOwners(await page.evaluate(()=>fixture.record),kind);
 });
});
test('X400CG 跳过升级包后沿用原任务局部图位，发前预验、换后回读及版本锁',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const kind of ['A','B','C','D','E','F','409','SKU','另存'])await t.test(kind,async t=>{
  const page=await open(browser,x=>{
   x400(x,kind.length===1?kind:'D');
   if(kind==='409')x.failWrite=x.key;
   if(kind==='SKU')x.record.skus[1].skuId='88889';
  });
  t.after(()=>page.close());await openOldTask(page);
  if(kind==='另存')await page.evaluate(()=>{fixture.record.version=fixture.record.nasVersion='2';});
  const r=await runOld(page);
  if(['B','C','SKU','另存'].includes(kind)){
   assert.deepEqual(r.sequence,[]);
   assert.equal(r.status,'blocked');
   return;
  }
  assert.deepEqual(r.sequence,['replace-takeover','replace-reconcile','save'],r.reasons.join('；'));
  assert.deepEqual(r.ops,kind==='F'?[[9,0],[12,2]]:[[10,1],[11,2]]);
  if(kind==='409'){
   assert.equal(r.status,'reconcile_only');
   assert.ok(r.locks);assert.equal(r.record.nasVersion,'1');
   return;
  }
  assert.equal(r.status,'committed',r.reasons.join('；'));
  assert.equal(r.record.nasVersion,'2');assertOwners(r.record,kind);
 });
});

test('X400CG 重定位单条批量校验一致，顺位重排或原位手绑需本人核对',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const batch of [false,true])for(const mode of ['顺移','手绑','陌生SKU','错店','待核','重复','换图','错序']){
  await t.test((batch?'批量':'单条')+mode,async t=>{
   const kind=mode==='手绑'?'F':'D';
   const page=await open(browser,x=>{
    x400(x,kind);
    const f=x.fresh;
    if(mode==='顺移'){
     f.detail=f.detail.slice(1).map((r,i)=>({...r,position:i+1}));f.loaded--;
    }
    if(mode==='陌生SKU')f.skus[0].skuId='999999';
    if(mode==='错店')f.shop='其他店铺';
    if(mode==='待核'){delete f.skuImagesEnabled;f.source='';}
    if(mode==='重复')f.detail[8].url=f.detail[9].url;
    if(mode==='换图')f.detail[8].url=f.detail[8].url.replace('old-','new-');
    if(mode==='错序')[f.detail[8].url,f.detail[9].url]=[f.detail[9].url,f.detail[8].url];
   });
   t.after(()=>page.close());await openOldTask(page);
   const blocked=['陌生SKU','错店'].includes(mode),safe=['顺移','手绑'].includes(mode);
   if(batch){
    await page.locator('#ddr-reloc-select-all').click();
    await page.locator('#ddr-reloc-batch-update').click();
    await page.waitForFunction(()=>fixture.calls.some(c=>c.action==='close-reader-batch'));
    const cb=page.locator('.dd-batch-reloc-cb');
    // D 的顺位已重排，F 的手绑未移动。两者均须人手勾选，保留后续保存归属验证。
    assert.equal(await cb.isChecked(),false,await page.locator('.dd-batch-reloc-item').textContent());
    if(safe)await cb.check();
    assert.equal(await cb.isDisabled(),blocked);
   }else{
    await page.locator('.dd-replace-relocate-btn').first().click();
    await page.waitForFunction(()=>fixture.calls.some(c=>c.action==='background'));
    assert.equal(await page.locator('#dd-relocate-save').isDisabled(),blocked,await page.locator('#dd-relocate-dialog').textContent());
    assert.equal(await page.locator('#dd-relocate-save-run').isDisabled(),blocked||mode==='待核'||mode==='换图');
   }
   assert.ok(!(await state(page)).actions.includes('save'));
   if(!safe)return;
   await page.locator(batch?'#dd-batch-reloc-save':'#dd-relocate-save').click();
   await page.waitForFunction(()=>fixture.record.nasVersion==='2');
   const r=await page.evaluate(()=>fixture.record);
   assertOwners(r,kind,mode==='顺移'?8:9);
   assert.ok(!(await state(page)).actions.includes('replace-takeover'));
  });
 }
});

test('旧队列重定位按最新索引核对，读取失败或他端增删逐条停用，保存前仍复查',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const batch of [false,true])for(const change of ['新增','删除','失败','关联失败','正常','预览后新增']){
  await t.test((batch?'批量':'单条')+change,async t=>{
   const page=await open(browser,x=>x400(x,'D'));
   t.after(()=>page.close());await openOldTask(page);
   await page.evaluate(change=>{
    const x=window.fixture;
    x.remote=structuredClone(x.rows);
    x.add=()=>x.remote.push({...x.rows[0],id:'added',skuId:'79012346',workspaceOrder:500});
    if(change==='新增')x.add();
    if(change==='删除')x.remote.splice(5,1);
    x.indexFailure=change==='失败';
    x.relationFailure=change==='关联失败';
    x.forceReads=0;
   },change);
   const valid=change==='正常'||change==='预览后新增';
   if(batch){
    await page.locator('#ddr-reloc-select-all').click();
    await page.locator('#ddr-reloc-batch-update').click();
    await page.waitForFunction(()=>fixture.calls.some(c=>c.action==='close-reader-batch'));
    const box=page.locator('.dd-batch-reloc-cb');
    // 未发生位移仍可人工确认，保存时须再次核对索引。
    assert.equal(await box.isChecked(),false,await page.locator('.dd-batch-reloc-item').textContent());
    if(valid)await box.check();
    assert.equal(await box.isDisabled(),!valid);
   }else{
    await page.locator('.dd-replace-relocate-btn').first().click();
    await page.waitForFunction(()=>fixture.calls.some(c=>c.action==='background'));
    assert.equal(await page.locator('#dd-relocate-save-run').isDisabled(),!valid);
   }
   const save=page.locator(batch?'#dd-batch-reloc-save':'#dd-relocate-save');
   assert.equal(await save.isDisabled(),!valid);
   assert.equal(await page.evaluate(()=>fixture.forceReads),1);
   if(change==='预览后新增')await page.evaluate(()=>fixture.add());
   if(valid){
    await save.click();
    await page.waitForFunction(()=>fixture.forceReads>1);
   }
   assert.equal((await state(page)).actions.filter(a=>a==='save').length,change==='正常'?1:0);
   assert.ok(!(await state(page)).actions.includes('replace-takeover'));
  });
 }
});

test('旧队列关闭、换店、切任务或重新打开后，晚回包不再弹窗或发起采集',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 for(const batch of [false,true])for(const action of ['关闭','换店','新任务','重开','重开并再次定位']){
  await t.test((batch?'批量':'单条')+action,async t=>{
   const page=await open(browser,x=>x400(x,'D'));
   t.after(()=>page.close());await openOldTask(page);
   await page.evaluate(()=>{
    const x=fixture;
    x.remote=structuredClone(x.rows);x.forceReads=0;
    x.delay=new Promise(resolve=>{x.deliver=resolve;});
   });
   const locate=async()=>{
    if(batch){
     const select=page.locator('#ddr-reloc-select-all');
     if(await select.isEnabled())await select.click();
     await page.locator('#ddr-reloc-batch-update').click();
    }else await page.locator('.dd-replace-relocate-btn').first().click();
   };
   await locate();await page.waitForFunction(()=>fixture.forceReads===1);
   if(action==='换店')await page.evaluate(()=>window.detailReplaceTasks.closeForShopChange());
   else if(action==='新任务')await page.locator('#ddr-new-task').click();
   else{
    await page.locator('#ddr-close').click();
    if(action.startsWith('重开'))await page.evaluate(()=>window.detailReplaceTasks.reopenDialog());
   }
   const next=action==='重开并再次定位';
   if(next){
    await locate();
    await page.waitForFunction(()=>fixture.calls.some(r=>r.action==='background'));
   }
   // 首次强刷的迟到结果不得打开任何窗口，也不能干扰同一任务重新发起的正常定位。
   const result=await page.evaluate(async()=>{
    fixture.deliver();
    await new Promise(resolve=>setTimeout(resolve,100));
    return {single:!!fixture.el('dd-relocate-dialog')?.open,batch:!!fixture.el('dd-batch-relocate-dialog')?.open,
     reads:fixture.calls.filter(c=>c.action==='background').length,
     writes:fixture.calls.filter(c=>['save','replace-takeover'].includes(c.action)).length};
   });
   assert.deepEqual(result,{single:next&&!batch,batch:next&&batch,reads:next?1:0,writes:0});
  });
 }
});
