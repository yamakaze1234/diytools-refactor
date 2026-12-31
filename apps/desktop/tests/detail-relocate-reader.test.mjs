// 仅使用合成商品、内存任务库和隔离的无头浏览器。所有网络请求均由本测试拦截。
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {applyManualBindings,mergeRelocationChanges,products,plan,validate} from '../public/workbench/detail-map-model.js';
import {inspectRelocateSku} from '../public/workbench/detail-relocate-reader.js';
import {IDBFactory} from 'fake-indexeddb';
import {createReplaceStore} from '../public/workbench/detail-replace-store.js';

const shop={id:'intel',name:'英特尔官方旗舰店'};
const makeProduct=(i,noWorkbenchIds=false)=>{
 const pid='mock-'+i,spu=String(9100000000000000000n+BigInt(i));
 const rows=[1,2].map(n=>({
  shopId:shop.id,productId:pid,product:'合成主机'+i,spu,id:pid+'-'+n,skuId:spu+n,
  version:'进阶版',name:'配置'+n,price:2999,workspaceOrder:n,nasVersion:3,
  parts:[{slot:'CPU',name:'合成处理器',qty:1,goodsId:'101'}]
 }));
 // 平台规格行与工作台配置独立。工作台可完全没有 SKU 编号。
 const url=n=>'https://p3-aio.ecombdimg.com/ecom-shop-material/'+pid+'_'+n+'.png';
 const skus=rows.map(r=>({skuId:r.skuId,names:[r.name],images:[url(r.id)]}));
 if(noWorkbenchIds)for(const row of rows)row.skuId='';
 const [p]=products(rows,shop);
 const raw=Array.from({length:37},(_,j)=>({position:j+1,url:url(j),pending:false}));
 const rec=validate(p,{
  schema:'doudian.detail-map.v1',shopId:shop.id,shop:shop.name,workbenchProductId:pid,
  productId:spu,doudianProductId:spu,spu,actualSpu:spu,detected:{productId:spu,spu,shop:shop.name},
  specs:skus.map((s,j)=>({id:'spec-'+j,group:'款式',name:s.names[0],image:s.images[0]})),shared:[],skus,
  warnings:[],loaded:37,pending:false,start:9,counts:[2,0],skippedConfigIds:[],
  detail:plan(raw,9,[2,0]).map((r,j)=>({...raw[j],...r})),version:'v1',reviewedDifferences:true
 });
 return {p:{...p,record:rec},rows};
};
const cases=Array.from({length:44},(_,i)=>makeProduct(i));

test('规格按已绑定的详情图排序，保留手绑乱序、固定间隔、跳过项与局部目标的全量下标',()=>{
 const {p}=makeProduct(0,true);
 const [first,second]=p.configs.map(c=>c.id);
 const product={...p,configs:[...p.configs,{id:'skipped'},{id:'protected'}]};
 const skipped=['skipped'];
 const {detail}=applyManualBindings(product,p.record.detail,9,[{count:1,gapAfter:3},{count:2,gapAfter:0}],skipped,[
  {position:9,mode:'config',configId:second},
  {position:13,mode:'config',configId:first},
  {position:14,mode:'protect'},
  {position:15,mode:'unassigned'}
 ]);
 const live={...p.record,skuImagesEnabled:true};
 const options={detail};
 const inspect=(capture,opts=options)=>inspectRelocateSku(capture,product,skipped,p.record,opts);
 const both=[{configId:second,position:9,specIndex:0},{configId:first,position:13,specIndex:1}];
 assert.deepEqual(inspect(live).targets,both);
 assert.deepEqual(inspect(live,{detail,targetConfigIds:[first]}).targets,[both[1]]);
 assert.deepEqual(inspect(live,{detail,targetConfigIds:[first,second]}).targets,both);
 for(const ids of [['',''],['123','987'],['987','123']]){
  const changed={...live,skus:live.skus.map((row,i)=>({...row,skuId:ids[i]}))};
  assert.deepEqual(inspect(changed).targets,both);
  assert.deepEqual(inspectRelocateSku(changed,makeProduct(0).p,[],p.record,options).targets,both);
 }
 for(const targetConfigIds of [[],['protected'],['skipped'],[first,first],[first,'missing']]){
  assert.ok(inspect(live,{detail,targetConfigIds}).skuBlocker);
 }
});

test('未知开关、规格组歧义、数量不符或重复绑定暂停规格换图，保留详情定位',()=>{
 const {p}=makeProduct(1,true);
 const live={...p.record,skuImagesEnabled:true};
 const inspect=(change,detail=p.record.detail)=>inspectRelocateSku({...live,...change},p,[],p.record,{detail});
 for(const change of [
  {skuImagesEnabled:undefined},{skuImagesEnabled:false},{specs:[]},{specs:[live.specs[0]]},
  {skus:live.skus.slice(0,1)},{specs:[live.specs[0],{...live.specs[1],group:'颜色'}]}
 ]){
  const info=inspect(change);
  assert.ok(info.skuBlocker);
  assert.deepEqual(info.targets,[]);
  assert.ok(!info.error&&!info.disabled);
 }
 const dup=structuredClone(live.detail);
 dup[9].configId=dup[8].configId;
 assert.ok(inspect({},dup).skuBlocker);
 const off=inspect({skuImagesEnabled:false,skus:live.skus.map(s=>({...s,images:[]})),specs:live.specs.map(s=>({...s,image:''}))});
 assert.ok(off.disabled&&off.skuBlocker&&!off.error);
 assert.deepEqual(off.targets,[]);
});
test('双窗口交错保存保留五条已结案，冲突行不覆盖，删除后旧窗口不能复活',async()=>{
 const dbFactory=new IDBFactory();
 const a=createReplaceStore('intel',{dbFactory}),b=createReplaceStore('intel',{dbFactory});
 const links=Array.from({length:7},(_,i)=>({workbenchProductId:'p'+i,status:i<5?'committed':'queued'}));
 await a.saveJob({jobId:'batch',shopId:'intel',links,createdAt:1,updatedAt:1});
 const left=await a.getJob('batch'),right=await b.getJob('batch');
 const update=(view,i,status,updatedAt)=>({...view,updatedAt,links:view.links.map((l,k)=>k===i?{...l,status}:l)});
 const x=await a.saveJob(update(left,5,'committed',2),{base:left});
 const y=await b.saveJob(update(right,6,'blocked',3),{base:right});
 assert.equal(y.links.filter(l=>l.status==='committed').length,6);
 assert.equal(y.links[6].status,'blocked');
 await assert.rejects(a.saveJob(update(left,5,'failed',4),{base:left}),/任务已变化/);
 await assert.rejects(a.deleteJob('batch',{expectedUpdatedAt:x.updatedAt}),/任务已变化/);
 await a.deleteJob('batch',{expectedUpdatedAt:y.updatedAt});
 assert.equal(await b.getJob('batch'),null);
 assert.deepEqual(await b.listJobs('intel'),[]);
 await assert.rejects(b.saveJob(right),{code:'REPLACE_TASK_DELETED'});
 await assert.rejects(b.addBatchLinks({...right,batchId:'batch'}),{code:'REPLACE_TASK_DELETED'});
 await a.saveJob({...right,id:'active',jobId:'active',links:[{workbenchProductId:'p',status:'unknown_outcome'}]});
 await assert.rejects(b.deleteJob('active'),/任务已变化/);
});

test('三方比较合并独立字段，已有图位和真实同字段冲突逐链保留',()=>{
 const base={shopId:'intel',workbenchProductId:'p',productId:'123',start:9,
  layoutBands:[{count:5,gapAfter:0}],detail:[{url:'a'}],warnings:['旧']};
 const edit={...base,start:8,detail:[{url:'b'}]};
 const newer={...base,warnings:['他窗修改']};
 const merged=mergeRelocationChanges(base,edit,newer);
 assert.equal(merged.start,8);
 assert.deepEqual(merged.detail,[{url:'b'}]);
 assert.deepEqual(merged.warnings,['他窗修改']);
 assert.throws(()=>mergeRelocationChanges(base,edit,{...newer,start:7}),/图位已被并发修改/);
 assert.throws(()=>mergeRelocationChanges(base,edit,{...newer,productId:'456'}),/商品身份/);
});

test('只有完整交叉印证的表单允许未知开关，明确开关冲突仍阻断',()=>{
 const {p}=makeProduct(2);
 const good={...p.record,source:'表单'};
 assert.equal(inspectRelocateSku(good,p,[],p.record).targets.length,2);
 assert.match(inspectRelocateSku({...good,skuImageSwitchConflict:true},p,[],p.record).skuBlocker,/开关状态冲突/);
 const incomplete={...good,skus:good.skus.map(r=>({...r,images:[good.skus[0].images[0]]}))};
 assert.ok(inspectRelocateSku(incomplete,p,[],p.record).skuBlocker);
});

const script=await readFile(new URL('../../../tools/doudian-lab/sku-image-switch.js',import.meta.url),'utf8');
const modal='#dd-batch-relocate-dialog';
const resume='#dd-batch-reloc-fetch';
const waitStopped=page=>page.waitForFunction(()=>{
 const m=window.f.root.querySelector('#dd-batch-relocate-dialog');
 return m?.open&&(!m.querySelector('#dd-batch-reloc-fetch')||!m.querySelector('#dd-batch-reloc-fetch').textContent.includes('暂停'));
});
const state=page=>page.evaluate(()=>{
 const {root,log,ctrl}=window.f;
 const m=root.querySelector('#dd-batch-relocate-dialog');
 const items=[...m.querySelectorAll('.dd-batch-reloc-item')];
 return {...log,open:m.open,header:m.querySelector('header').textContent,status:m.querySelector('.dd-batch-reloc-prog').textContent,
  badges:items.map(row=>row.querySelector('.dd-tag-soft').textContent),
  text:items.map(row=>row.querySelector('.dd-batch-reloc-summary').textContent),
  checked:items.filter(row=>row.querySelector('input').checked).map(row=>row.dataset.pid),
  runDisabled:m.querySelector('#dd-batch-reloc-save-run').disabled,
  links:ctrl.getCurrentJob()?.links.map(l=>({status:l.status,detail:l.wantDetail,sku:l.wantSku,reasons:l.blockers}))};
});

async function setup(page,opts={}){
 await page.goto('https://fixture.invalid/');
 await page.evaluate(async({data,shop,opts,script})=>{
  const {createReplaceTaskController}=await import('/detail-replace-ui.js');
  const {createMemoryReplaceStore}=await import('/detail-replace-store.js');
  const {buildFrozenLinkPlan,createReplaceJob,computeRecordVersion,LINK_STATES}=await import('/detail-replace-model.js');
  const {validate}=await import('/detail-map-model.js');
  const root=document.getElementById('host').attachShadow({mode:'open'});
  root.innerHTML='<link rel="stylesheet" href="/detail-map.css">';
  const store=createMemoryReplaceStore();
  const allRows=data.flatMap(d=>d.rows);
  if(opts.staleIdentity!=null)data[opts.staleIdentity].p.record.skus[0].skuId='';
  const plans=data.map(({p,rows})=>buildFrozenLinkPlan({product:p,fullConfigs:rows,savedRecord:p.record,wantDetail:true,wantSku:opts.wantSku!==false}));
  const job=createReplaceJob({shopId:shop.id,shop:shop.name,plans,jobId:'isolated',source:'batch-parts',mode:'phase2-grayscale',submitMode:'manual-takeover'});
  for(const [i,l] of job.links.entries()){
   l.status=LINK_STATES.blocked;
   l.blockers=['详情图总数已变更，请先重新定位'];
   if(opts.cached?.includes(i))l.liveDriftSnapshot={liveDetailItems:data[i].p.record.detail};
  }
  await store.saveJob(job);
  const log={opens:0,closes:[],reads:[],saved:[],other:[],busy:0,peak:0};
  const f=window.f={root,log,opts};
  const get=i=>data[i].p;
  const index=pid=>Number(pid.split('-')[1]);
  const busy='请先完成当前读取或手动关闭原窗口';
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  let id=null,inflight=0;
  const observe=Function('return (\n'+script+'\n)')();
  const invoke=async req=>{
   if(req.action==='replace-read-intents')return {intents:[]};
   if(req.action==='open-reader-batch'){
    log.opens++;
    if(id||opts.external||log.opens<=opts.busyOpens){log.busy++;throw busy;}
    if(req.shopId!==shop.id)throw Error('错店');
    if(opts.holdOpen)await new Promise(r=>f.release=r);
    id=crypto.randomUUID();
    return {batchId:id,idleTtlMs:30000};
   }
   if(req.action==='close-reader-batch'){
    log.closes.push(req.batchId===id&&!!id);
    if(opts.closeDelay)await wait(opts.closeDelay);
    id=null;
    if(opts.failClose)throw Error('退出回执异常');
    return {closed:true};
   }
   if(req.action!=='background'){log.other.push(req.action);throw Error('不允许执行 '+req.action);}
   if(!id||req.batchId!==id||req.shopId!==shop.id)throw Error('读取器不属于本批');
   const i=index(req.workbenchProductId);
   const result=structuredClone(get(i).record);
   // 读取器返回前移一张的完整图集。只有非零整段位移才允许代勾。
   result.detail=result.detail.slice(1).map((r,j)=>({position:j+1,url:r.url}));
   result.loaded=result.detail.length;
   if(req.doudianProductId!==result.productId)throw Error('错误目标');
   if(opts.busyRead===i){delete opts.busyRead;log.busy++;throw Error(busy);}
   log.reads.push(i);
   log.peak=Math.max(++inflight,log.peak);
   try{
    if(opts.hold===i)await new Promise(r=>f.release=r);
    if(opts.fail===i)throw Error('读取器管道中断');
    if(opts.uncertain===i)throw Error('执行结果未知：'+busy);
    if(opts.expired===i)throw '后台批次已结束，请重新开启';
    if(opts.login===i)return {errorCode:'NOT_LOGGED_IN',reason:'expired',batchClosed:true};
    if(opts.wrong===i)return {...result,shop:'其他店铺'};
    if(opts.cancel===i)return {cancelled:true,batchClosed:true};
    if(opts.partial===i)return {...result,pending:true};
    if(opts.identity===i)result.skus[0].skuId='';
    if(opts.mismatch===i)result.skus[0].skuId='9000000099';
    if(opts.absent===i)delete result.skus;
    if(opts.missingImage===i)result.skus[0].images=[];
    if(opts.off?.includes(i)||opts.unknown===i){
     result.skus.forEach(s=>s.images=[]);
     result.specs.forEach(s=>s.image='');
    }
    // 走与原生配套读取器相同的脚本，覆盖直接结果和表单快照两种封装。
    const box=document.createElement('section');
    box.innerHTML='<div id="skuValue-款式">款式</div>';
    if(opts.unknown!==i)box.innerHTML+='<button role="switch" aria-label="SKU 图" aria-checked="'+!opts.off?.includes(i)+'"></button>';
    document.body.append(box);
    try{return i%2?observe({data:result}).data:observe(result);}
    finally{box.remove();}
   }finally{inflight--;}
  };
  const ctrl=f.ctrl=createReplaceTaskController({
   mountRoot:root,shop:()=>shop,readFullConfigs:()=>allRows,readDirtyDraftIds:()=>[],invoke,storeFactory:()=>store,
   readSavedRecord:async link=>structuredClone(get(index(link.workbenchProductId)).record),
   saveDetailMapRecord:async(link,draft,meta)=>{
    const i=index(link.workbenchProductId),p=get(i);
    if(meta.expectedRecordVersion!==computeRecordVersion(p.record))throw Error('旧定位已改变');
    if(opts.saveConflict===i)throw Error('详情图或图位已被并发修改，请重新核对该链接');
    const checked=validate(p,draft,p.record);
    log.saved.push(i);
    return p.record=checked;
   },runner:opts.saveConflict!=null?{runLink:async link=>{
    log.ran??=[];
    log.ran.push(index(link.workbenchProductId));
    return {...link,status:LINK_STATES.committed};
   }}:null,toast:message=>f.lastToast=message
  });
  await ctrl.openDialog({productsList:data.map(d=>d.p),fullConfigs:allRows});
  root.querySelector('#ddr-reloc-select-all').click();
  root.querySelector('#ddr-reloc-batch-update').click();
 },{data:cases.slice(0,opts.count||4).map((row,i)=>opts.noWorkbenchIds?.includes(i)?makeProduct(i,true):row),shop,opts,script});
 await page.waitForSelector(modal+'[open]');
}

test('批量重定位 · 隔离读取器与内存定位',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1120,height:804}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.origin!=='https://fixture.invalid')return route.abort();
   if(u.pathname==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><div id="host"></div>'});
   if(!/^\/[\w-]+\.(?:js|css)$/.test(u.pathname))return route.abort();
   return route.fulfill({contentType:u.pathname.endsWith('.css')?'text/css':'text/javascript',body:await readFile(new URL('../public/workbench'+u.pathname,import.meta.url))});
  });
  await t.test('顶部任务卡可删除非当前任务，确认信息完整且旧窗不能恢复',async()=>{
   await page.goto('https://fixture.invalid/');
   await page.evaluate(async()=>{
    const {createReplaceTaskController}=await import('/detail-replace-ui.js');
    const {createReplaceStore}=await import('/detail-replace-store.js');
    const root=document.getElementById('host').attachShadow({mode:'open'});
    root.innerHTML='<link rel="stylesheet" href="/detail-map.css">';
    const store=createReplaceStore('intel');
    const otherWindow=createReplaceStore('intel');
    const phase=Date.now()-60000;
    const job=(id,title,status,offset)=>({shopId:'intel',jobId:id,title,createdAt:phase+offset,
     updatedAt:phase+offset,links:[{shopId:'intel',workbenchProductId:id,doudianProductId:'3800000000000000001',
      productName:title,status,targets:[{configId:id+'-1'},{configId:id+'-2'}],blockers:status==='failed'?['读取异常']:[]}]});
    await store.saveJob(job('current','当前任务','queued',3));
    await store.saveJob(job('other','要删除的任务','failed',2));
    await store.saveJob(job('pending','待核任务','unknown_outcome',1));
    const stale=await otherWindow.getJob('other');
    const f=window.f={root,store,otherWindow,stale,intents:[],confirmations:[],accepted:false};
    window.confirm=text=>{f.confirmations.push(text);return f.accepted;};
    const ctrl=f.ctrl=createReplaceTaskController({mountRoot:root,shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),
     storeFactory:()=>store,invoke:async({action})=>{if(action==='replace-read-intents')return {intents:f.intents};throw Error(action);},
     toast:value=>f.toast=value});
    await ctrl.openDialog({productsList:[]});
   });
   for(const theme of ['light','dark']){
    const paint=await page.evaluate(theme=>{
     const {root}=window.f;
     root.host.dataset.workbenchTheme=theme;
     const rgb=color=>color.match(/[\d.]+/g).slice(0,3).map(n=>Number(n)/255);
     const luminance=color=>rgb(color).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4)
      .reduce((n,c,i)=>n+c*[.2126,.7152,.0722][i],0);
     const button=root.querySelector('.dd-replace-task-delete[data-task-id="other"]');
     const style=getComputedStyle(button),fg=luminance(style.color),bg=luminance(style.backgroundColor);
     const overflow=[...root.querySelectorAll('.dd-replace-task-card,.dd-replace-task-top')]
      .some(el=>el.scrollWidth>el.clientWidth+1);
     return {contrast:(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05),overflow};
    },theme);
    assert.ok(paint.contrast>=4.5&& !paint.overflow,`${theme} ${JSON.stringify(paint)}`);
   }
   const active=page.locator('.dd-replace-task-card.is-active');
   const other=page.locator('.dd-replace-task-delete[data-task-id="other"]');
   assert.equal(await active.getAttribute('data-task-id'),'current');
   assert.equal(await page.locator('.dd-replace-task-delete[data-task-id="pending"]').isDisabled(),true);
   await other.click();
   await page.waitForFunction(()=>window.f.confirmations.length===1);
   assert.equal(await page.locator('.dd-replace-task-card[data-task-id="other"]').count(),1);
   const text=await page.evaluate(()=>window.f.confirmations[0]);
   assert.match(text,/要删除的任务/);
   assert.match(text,/\d{2}:\d{2}/);
   assert.match(text,/1 条链接 · 2 套配置/);
   assert.match(text,/异常 1 条 · 待换图 0 条/);
   assert.match(text,/已发布回执与防重凭证全部保留/);
   await page.evaluate(()=>{window.f.accepted=true;window.f.intents=[{workbenchProductId:'other',jobId:'未收敛'}];});
   await other.click();
   await page.waitForFunction(()=>window.f.toast?.includes('结果待核'));
   assert.equal(await other.count(),1);
   await page.evaluate(()=>window.f.intents=[]);
   await other.click();
   await page.waitForFunction(()=>!window.f.root.querySelector('.dd-replace-task-card[data-task-id="other"]'));
   assert.equal(await active.getAttribute('data-task-id'),'current');
   const result=await page.evaluate(async()=>{
    const f=window.f;
    let staleBlocked=false;
    try{await f.otherWindow.saveJob(f.stale);}catch(e){staleBlocked=e.code==='REPLACE_TASK_DELETED';}
    f.root.querySelector('#ddr-tab-history').click();
    const presentInHistory=f.root.querySelector('#ddr-history-list').textContent.includes('要删除的任务');
    return {staleBlocked,presentInHistory,ids:(await f.store.listJobs('intel')).map(j=>j.jobId)};
   });
   assert.deepEqual(result,{staleBlocked:true,presentInHistory:false,ids:['current','pending']});
   await page.locator('#ddr-tab-current').click();
   await page.locator('.dd-replace-task-delete[data-task-id="current"]').click();
   await page.waitForFunction(()=>window.f.ctrl.getCurrentJob()?.jobId==='pending');
   assert.equal(await active.getAttribute('data-task-id'),'pending');
   await page.evaluate(async()=>{
    const f=window.f;
    const pending=await f.store.getJob('pending');
    await f.store.saveJob({...pending,links:pending.links.map(l=>({...l,status:'committed'}))});
    f.root.querySelector('#ddr-close').click();
    await f.ctrl.openDialog({productsList:[]});
   });
   await page.locator('.dd-replace-task-delete[data-task-id="pending"]').click();
   await page.waitForFunction(()=>!window.f.root.querySelector('.dd-replace-task-card'));
   assert.equal(await page.locator('#ddr-new-task').getAttribute('aria-pressed'),'true');

  });
  await t.test('44 条混合开启和关闭 SKU 图，立即释放和延迟释放均只使用一批，定位单独更新',async()=>{
   for(const closeDelay of [0,500]){
    const off=Array.from({length:22},(_,i)=>i*2+1);
    await setup(page,{count:44,off,closeDelay});
    await waitStopped(page);
    const s=await state(page);
    assert.equal(s.opens,1);
    assert.deepEqual(s.closes,[true]);
    assert.equal(s.peak,1);
    assert.deepEqual(s.reads,Array.from({length:44},(_,i)=>i));
    assert.deepEqual(s.checked,Array.from({length:22},(_,i)=>'mock-'+2*i));
    assert.equal(s.text.filter(x=>x.includes('未开启 SKU 图')).length,22);
    assert.equal(s.busy,0);
    assert.deepEqual(s.other,[]);
    if(closeDelay){
     // 明确关闭规格图的行不代勾，人工确认仍能只保存定位，保留原任务图种。
     for(const i of off)await page.locator('[data-pid="mock-'+i+'"] .dd-batch-reloc-cb').check();
     await page.click('#dd-batch-reloc-save');
     await waitStoppedAfterSave(page);
     const done=await state(page);
     assert.deepEqual(done.saved,s.reads);
     assert.deepEqual(done.other,[]);
     assert.ok(done.links.every(l=>l.detail&&l.sku));
     assert.ok(off.every(i=>done.links[i].status==='blocked'&&done.links[i].reasons.join('').includes('未开启 SKU 图')));
     assert.equal(done.links[0].status,'queued');
    }
   }
  });
  await t.test('短暂占用只重试明确拒绝，混合缓存不重抓，未开图不阻塞仅详情图任务',async()=>{
   await setup(page,{cached:[1,3],off:[0],busyOpens:1,busyRead:2,wantSku:false});
   await waitStopped(page);
   const s=await state(page);
   assert.equal(s.busy,2);
   assert.deepEqual(s.reads,[0,2]);
   assert.match(s.text[1],/快照未读取 SKU 图/);
   assert.deepEqual(s.closes,[true]);
   await page.click('#dd-batch-reloc-save');
   await waitStoppedAfterSave(page);
   const done=await state(page);
   assert.equal(done.links[0].status,'queued');
   assert.deepEqual(done.other,[]);
  });
  await t.test('缓存全部命中时不占窗口，旧编号为空不拦截详情定位，已选双图且全未开启时只能更新定位',async()=>{
   await setup(page,{cached:[0,1,2,3],staleIdentity:2});
   await waitStopped(page);
   const cached=await state(page);
   assert.equal(cached.opens,0);
   assert.deepEqual(cached.closes,[]);
   assert.deepEqual(cached.checked,[]);
   assert.match(cached.text[2],/快照未读取 SKU 图/);
   await setup(page,{off:[0,1,2,3]});
   await waitStopped(page);
   const disabled=await state(page);
   assert.equal(disabled.checked.length,0);
   assert.equal(disabled.runDisabled,true);
   assert.deepEqual(disabled.other,[]);
  });
  await t.test('44 条中首条缓存、外部长期占用，只暂停一次，先保存首条再续读其余 43 条',async()=>{
   await setup(page,{count:44,cached:[0],external:true});
   await waitStopped(page);
   const s=await state(page);
   assert.ok(s.opens>1&&s.opens<15);
   assert.deepEqual(s.closes,[]);
   assert.deepEqual(s.reads,[]);
   assert.match(s.status,/使用中/);
   assert.equal(s.badges.filter(x=>x==='未抓取').length,43);
   assert.deepEqual(s.checked,[]);
   await page.locator('[data-pid="mock-0"] .dd-batch-reloc-cb').check();
   assert.equal(s.runDisabled,true);
   await page.click('#dd-batch-reloc-save');
   await page.waitForFunction(()=>window.f.log.saved.length===1);
   await page.evaluate(()=>window.f.opts.external=false);
   await page.click(resume);
   await waitStopped(page);
   const resumed=await state(page);
   assert.deepEqual(resumed.reads,Array.from({length:43},(_,i)=>i+1));
   assert.equal(resumed.checked.length,43);
   assert.equal(resumed.badges[0],'已保存');
   assert.deepEqual(resumed.saved,[0]);
   assert.deepEqual(resumed.other,[]);
  });
  await t.test('掉登录、错店、取消、批次过期均从当前行手动续读，保留用户取消勾选',async()=>{
   for(const reason of ['login','wrong','cancel','expired']){
    await setup(page,{[reason]:1});
    await waitStopped(page);
    const s=await state(page);
    assert.deepEqual(s.reads,[0,1],reason);
    assert.equal(s.badges[1],'未抓取');
    assert.equal(s.runDisabled,true);
    await page.click(modal+' .dd-batch-reloc-cb');
    await page.evaluate(key=>delete window.f.opts[key],reason);
    await page.click(resume);
    await waitStopped(page);
    const done=await state(page);
    assert.deepEqual(done.reads,[0,1,1,2,3]);
    assert.deepEqual(done.closes,[true,true]);
    assert.deepEqual(done.checked,['mock-1','mock-2','mock-3']);
    assert.deepEqual(done.other,[]);
   }
  });
  await t.test('读取异常清理，失败项与未读项分开，显式重抓才重发',async()=>{
   // 异常中即使包含占用提示，也不能把执行结果未知的请求当作明确未执行。
   await setup(page,{uncertain:0});
   await waitStopped(page);
   const uncertain=await state(page);
   assert.deepEqual(uncertain.reads,[0]);
   assert.equal(uncertain.badges[0],'读取失败');
   await setup(page,{fail:1});
   await waitStopped(page);
   const s=await state(page);
   assert.deepEqual(s.badges,['可一键确认','读取失败','未抓取','未抓取']);
   assert.deepEqual(s.closes,[true]);
   await page.click(resume);
   await waitStopped(page);
   assert.deepEqual((await state(page)).reads,[0,1,2,3]);
   await page.evaluate(()=>delete window.f.opts.fail);
   await page.click(resume);
   await waitStopped(page);
   const done=await state(page);
   assert.deepEqual(done.reads,[0,1,2,3,1]);
   assert.equal(done.checked.length,4);
   assert.deepEqual(done.closes,[true,true,true]);
  });
  await t.test('未填编号仍可按图位核对，缺整个规格列表与图片不完整分别提示',async()=>{
   await setup(page,{count:7,missingImage:0,unknown:1,identity:2,mismatch:3,noWorkbenchIds:[3],absent:4,partial:5});
   await waitStopped(page);
   const s=await state(page);
   assert.equal(s.reads.length,7);
   assert.match(s.text[0],/1 个 SKU 未读到图片/);
   assert.match(s.text[1],/开关状态待核/);
   assert.match(s.text[4],/未读到商品规格列表/);
   assert.ok(!s.text.some(x=>x.includes('未开启 SKU 图')));
   assert.deepEqual(s.checked,['mock-2','mock-3','mock-6'],s.text.join(' / '));
   assert.ok(s.badges.slice(4,6).every(x=>x==='读取失败'));
  });
  await t.test('批量保存单行版本冲突，其余三条核准行各执行一次',async()=>{
   await setup(page,{wantSku:false,saveConflict:1});
   await waitStopped(page);
   await page.click('#dd-batch-reloc-save-run');
   await page.waitForFunction(()=>window.f.log.ran?.length===3&&!window.f.ctrl.isRunning());
   const result=await state(page);
   assert.deepEqual(result.saved,[0,2,3]);
   assert.deepEqual(result.ran,[0,2,3]);
   assert.deepEqual(result.links.map(l=>l.status),['committed','blocked','committed','committed']);
  });
  await t.test('主动暂停中断本批，关闭、切店与延迟开批回包只释放自己，关闭异常不能重试换图',async()=>{
   for(const action of ['pause','close','shop','late']){
    await setup(page,action==='late'?{holdOpen:true}:{hold:1});
    await page.waitForFunction(()=>!!window.f.release);
    if(action==='shop')await page.evaluate(()=>window.f.ctrl.closeForShopChange());
    else await page.click(action==='pause'?resume:'#dd-batch-reloc-close');
    if(action!=='late')await page.waitForFunction(()=>window.f.log.closes.length===1);
    await page.evaluate(()=>window.f.release());
    await page.waitForFunction(()=>window.f.log.closes.length===1);
    if(action==='pause'){
     await waitStopped(page);
     await page.evaluate(()=>delete window.f.opts.hold);
     await page.click(resume);
     await waitStopped(page);
    }
    const s=await state(page);
    assert.deepEqual(s.closes,action==='pause'?[true,true]:[true]);
    assert.deepEqual(s.reads,action==='pause'?[0,1,1,2,3]:action==='late'?[]:[0,1]);
    assert.deepEqual(s.other,[]);
    assert.equal(s.open,action==='pause');
   }
   await setup(page,{failClose:true});
   await waitStopped(page);
   const s=await state(page);
   assert.equal(s.runDisabled,true);
   assert.match(s.status,/未确认本批/);
   assert.deepEqual(s.closes,[true]);
  });
  assert.deepEqual(errors,[]);
 }finally{await browser.close();}
});

async function waitStoppedAfterSave(page){
 await page.waitForFunction(()=>!window.f.root.querySelector('#dd-batch-relocate-dialog').open);
}
