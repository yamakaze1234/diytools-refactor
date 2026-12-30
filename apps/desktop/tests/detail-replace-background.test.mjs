// 事项 #369：「抖店自动换图任务 · 转到后台运行 + 共享底栏实时进度浮条 + 同店安全护栏」全量回归与双主题实拍验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const WORKBENCH_DIR=path.resolve(__dirname,'../public/workbench');
const SCRATCH_DIR='C:\\Users\\d1832\\AppData\\Roaming\\orca\\agy-sessions\\13d95696a470606fb194446c7d1a306b\\brain\\b16a281f-1995-4aef-bded-869918df02a1\\scratch';
const LIGHT_SHOT=path.join(SCRATCH_DIR,'verify-bg-replace-light.png');
const DARK_SHOT=path.join(SCRATCH_DIR,'verify-bg-replace-dark.png');

const MIME_MAP={
 '.html':'text/html; charset=utf-8',
 '.js':'text/javascript; charset=utf-8',
 '.mjs':'text/javascript; charset=utf-8',
 '.css':'text/css; charset=utf-8',
 '.json':'application/json; charset=utf-8',
 '.png':'image/png',
 '.svg':'image/svg+xml'
};

function startStaticServer(){
 return new Promise(resolve=>{
  const server=http.createServer((req,res)=>{
   const urlPath=decodeURIComponent((req.url||'/').split('?')[0]);
   if(urlPath==='/test-shell.html'){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="zh-CN" data-workbench-theme="light"><head><meta charset="utf-8"><title>DIY 配置工作台 · 后台自动换图验收</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;height:100%;font:13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;background:#F4F4F2;color:#161616}
html[data-workbench-theme="dark"],html[data-workbench-theme="dark"] body{background:#161616;color:#EDEDED}
.shell{display:grid;grid-template-rows:52px minmax(0,1fr);height:100vh}
.topbar{display:flex;align-items:center;gap:12px;padding:0 18px;background:#FFFFFF;border-bottom:1px solid #D9D9D6}
html[data-workbench-theme="dark"] .topbar{background:#1F1F1F;border-color:#353535}
.brand{font-weight:700;font-size:15px}
.topbar select,.topbar button{height:30px;padding:0 10px;border:1px solid #D9D9D6;background:#FAF9F6;color:inherit;border-radius:6px;font:inherit}
html[data-workbench-theme="dark"] .topbar select,html[data-workbench-theme="dark"] .topbar button{background:#2A2A2A;border-color:#444}
.workspace{display:grid;grid-template-columns:240px minmax(0,1fr);min-height:0}
.rail{padding:14px 12px;border-right:1px solid #D9D9D6;background:#FAFAF8;display:flex;flex-direction:column;gap:8px}
html[data-workbench-theme="dark"] .rail{background:#1B1B1B;border-color:#353535}
.rail button{text-align:left;padding:8px 10px;border:1px solid #D9D9D6;background:#FFFFFF;color:inherit;border-radius:8px;cursor:pointer;font:inherit}
html[data-workbench-theme="dark"] .rail button{background:#242424;border-color:#383838}
.main{padding:18px 22px;overflow:auto;display:flex;flex-direction:column;gap:14px}
.product-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;background:#FFFFFF;border:1px solid #D9D9D6;border-radius:10px}
html[data-workbench-theme="dark"] .product-heading{background:#202020;border-color:#353535}
.card{padding:14px 16px;background:#FFFFFF;border:1px solid #D9D9D6;border-radius:10px}
html[data-workbench-theme="dark"] .card{background:#202020;border-color:#353535}
.grid-table{width:100%;border-collapse:collapse;font-size:12.5px}
.grid-table th,.grid-table td{padding:9px 10px;border-bottom:1px solid #E5E5E0;text-align:left}
html[data-workbench-theme="dark"] .grid-table th,html[data-workbench-theme="dark"] .grid-table td{border-color:#303030}
.grid-table th{background:#F5F5F1;color:#5C5C5C;font-weight:600}
html[data-workbench-theme="dark"] .grid-table th{background:#262626;color:#A8A8A8}
#workbench-background-tasks{display:contents}
.erp-match-floating{position:fixed;right:22px;bottom:22px;z-index:180;display:flex;gap:12px;align-items:center;padding:10px 14px;border:1px solid #AAAAAA;background:#FFFFFF;color:#181A19;box-shadow:0 4px 18px #0002;font-size:12px;border-radius:8px}
.erp-match-floating[hidden]{display:none}
html[data-workbench-theme="dark"] .erp-match-floating{background:#1F1F1F;color:#EDEDED;border-color:#444}
#toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);padding:8px 14px;border-radius:8px;background:#161616;color:#FFFFFF;font-size:12px;z-index:300}
#toast[hidden]{display:none}
</style></head><body>
<div class="shell">
 <header class="topbar">
  <span class="brand">DIY 配置工作台</span>
  <select id="shop-picker" aria-label="选择店铺">
   <option value="intel">英特尔官方旗舰店</option>
   <option value="gigabyte">技嘉旗舰店</option>
  </select>
  <span style="margin-left:auto;font-size:12px;opacity:.75">同店后台运行测试环境</span>
 </header>
 <div class="workspace">
  <aside class="rail" id="workspace-tools">
   <div class="nav" style="display:flex;flex-direction:column;gap:8px">
    <button type="button" id="global-batch-open">批量维护</button>
    <button type="button" id="link-settings">链接设置</button>
   </div>
  </aside>
  <main class="main">
   <div class="product-heading">
    <div><strong id="cur-prod-title">217木纹白 · 3833562956193464799</strong><div style="font-size:12px;opacity:.72">后台换图期间可继续查看或编辑本店其他商品</div></div>
    <button type="button" id="edit-product">商品配置</button>
   </div>
   <section class="card">
    <table class="grid-table">
     <thead><tr><th>配置</th><th>处理器 / 显卡</th><th>内存 / 硬盘</th><th>售价</th><th>状态</th></tr></thead>
     <tbody>
      <tr><td>配置 1（进阶版）</td><td>i5-12490F / RTX 4060</td><td>16G DDR4 / 500G NVMe</td><td>¥4,299</td><td>已保存</td></tr>
      <tr><td>配置 2（进阶版）</td><td>i5-14490F / RTX 4060 Ti</td><td>16G DDR4 / 1T NVMe</td><td>¥5,199</td><td>已保存</td></tr>
      <tr><td>配置 3（旗舰版）</td><td>i7-14700KF / RTX 5070</td><td>32G DDR5 / 1T NVMe</td><td>¥8,899</td><td>已保存</td></tr>
     </tbody>
    </table>
   </section>
  </main>
 </div>
</div>
<div id="workbench-background-tasks">
 <aside class="erp-match-floating" id="mock-erp-floating" hidden><strong>ERP 匹配 4 / 12</strong><button type="button">查看任务</button></aside>
</div>
<div id="toast" hidden></div>
</body></html>`);
    return;
   }
   if(urlPath.startsWith('/workbench/')){
    const rel=urlPath.slice('/workbench/'.length);
    const target=path.resolve(WORKBENCH_DIR,rel);
    if(!target.startsWith(WORKBENCH_DIR)||!fs.existsSync(target)){
     res.writeHead(404);res.end('not found');return;
    }
    const ext=path.extname(target).toLowerCase();
    res.writeHead(200,{'content-type':MIME_MAP[ext]||'application/octet-stream'});
    fs.createReadStream(target).pipe(res);
    return;
   }
   res.writeHead(404);res.end('not found');
  });
  server.listen(0,'127.0.0.1',()=>{
   const addr=server.address();
   resolve({server,baseUrl:`http://127.0.0.1:${addr.port}`});
  });
 });
}

test('静态隔离守卫：app.js 切店/关窗/刷新/退号守卫均在 DETAIL_LAB_ONLY 内，且零浮条 CSS 污染正式共用样式',()=>{
 const appJs=fs.readFileSync(path.join(WORKBENCH_DIR,'app.js'),'utf8');
 assert.match(appJs,/\/\* DETAIL_LAB_ONLY \*\/[\s\S]*const detailReplaceRunning=\(\)=>Boolean\(window\.detailMapReplaceRunning\?\.\(\)\);[\s\S]*\/\* END_DETAIL_LAB_ONLY \*\//);
 assert.match(appJs,/switchNasShop=async[\s\S]{0,260}\/\* DETAIL_LAB_ONLY \*\/[\s\S]*detailReplaceRunning\(\)[\s\S]*后台自动换图进行中[\s\S]*\/\* END_DETAIL_LAB_ONLY \*\//);
 assert.match(appJs,/\$\('#shop-picker'\)\.onchange=async[\s\S]{0,260}\/\* DETAIL_LAB_ONLY \*\/[\s\S]*detailReplaceRunning\(\)[\s\S]*后台自动换图进行中[\s\S]*\/\* END_DETAIL_LAB_ONLY \*\//);
 assert.match(appJs,/window\.workbenchBeforeQuit=async[\s\S]{0,220}\/\* DETAIL_LAB_ONLY \*\/[\s\S]*detailReplaceRunning\(\)[\s\S]*\/\* END_DETAIL_LAB_ONLY \*\//);
 assert.match(appJs,/leave\.onclick=async[\s\S]{0,220}\/\* DETAIL_LAB_ONLY \*\/[\s\S]*detailReplaceRunning\(\)[\s\S]*\/\* END_DETAIL_LAB_ONLY \*\//);

 // 模拟纯正式构建剥离后不得残留任何 detailMap / detailReplace 引用
 const stripped=appJs
  .replace(/\/\* DETAIL_LAB_ONLY \*\/[\s\S]*?\/\* END_DETAIL_LAB_ONLY \*\//g,'')
  .replace(/ *\/\/ DETAIL_LAB_BEGIN[\s\S]*?\/\/ DETAIL_LAB_END/,'')
  // 主机模板复制时主动剔除原链接的图位字段，字段黑名单不是功能入口。
  .replace("'doudianProductId','detailMap','nasVersion'])delete row[key]", "'doudianProductId','nasVersion'])delete row[key]")
  .replaceAll('detailPending()','false');
 assert.equal(/DETAIL_LAB|detailLab|detailMap|detailReplace|notifyDetailReplaceSaved|详情图定位/.test(stripped),false,'纯正式剥离后 app.js 仍有残留引用');

 // 纯正式共用 CSS 严禁混入自动换图浮条样式
 for(const cssName of ['price-profit.css','inventory-check.css','erp-matching.css','reui-layout.css']){
  const css=fs.readFileSync(path.join(WORKBENCH_DIR,cssName),'utf8');
  assert.equal(/dd-replace-floating|ddr-background/.test(css),false,`${cssName} 不应包含测试版自动换图浮条样式`);
 }
});

test('Playwright 全链路：转后台/关闭/Esc 保活、浮条实时进度与 ERP 共存不重叠、一键唤回、切店拦截、并发编辑保护、READER_BUSY 提示与双主题对比度验收',async()=>{
 const {server,baseUrl}=await startStaticServer();
 let browser=null;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  await page.goto(`${baseUrl}/test-shell.html`,{waitUntil:'domcontentloaded'});

  // 在浏览器内完整安装真实 detail-map-ui.js（内部自动实例化 detail-replace-ui.js 与 detail-map.css）
  const setupRes=await page.evaluate(async()=>{
   const {install}=await import('/workbench/detail-map-ui.js');
   const {replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const shopMap={
    intel:{id:'intel',name:'英特尔官方旗舰店'},
    gigabyte:{id:'gigabyte',name:'技嘉旗舰店'}
   };
   let activeShopId='intel';
   let activeProductId='wb-1';
   let dirtyIds=[];
   let readIndexCount=0;
   const toasts=[];
   const progressListeners=new Set();
   window.detailLabListenProgress=async fn=>{
    progressListeners.add(fn);
    return ()=>progressListeners.delete(fn);
   };
   window.__emitReplaceProgress=payload=>{
    for(const fn of progressListeners)fn(payload);
   };

   const makeProductConfigs=(pid,name,spu,skuPrefix,count=2)=>Array.from({length:count},(_,i)=>({
    id:`${pid}-c${i+1}`,
    shopId:'intel',
    productId:pid,
    product:name,
    spu,
    skuId:`${skuPrefix}${i+1}`,
    name:`配置${i+1}`,
    version:'进阶版',
    shortName:`配置${i+1}：主机方案${i+1}`,
    price:3999+i*300,
    nasVersion:1,
    workspaceOrder:(i+1)*10,
    parts:[{slot:'CPU',name:`i5-14490F-${i+1}`,qty:1,goodsId:`100${i}`}]
   }));
   const allConfigs=[
    ...makeProductConfigs('wb-1','217木纹白','3833562956193464799','100010',2),
    ...makeProductConfigs('wb-2','D401黑海景房','3796447351934157265','200020',2),
    ...makeProductConfigs('wb-3','队列外商品S960','3836915120076881935','300030',2)
   ];
   const makeRecord=(pid,spu,skuPrefix)=>({
    schema:'doudian.detail-map.v1',
    shopId:'intel',
    shop:'英特尔官方旗舰店',
    workbenchProductId:pid,
    doudianProductId:spu,
    productId:spu,
    spu,
    actualSpu:spu,
    detected:{productId:spu,shop:'英特尔官方旗舰店',spu},
    start:3,
    counts:[2,0],
    skippedConfigIds:[],
    loaded:6,
    pending:false,
    specs:[],
    shared:[],
    warnings:[],
    differences:[],
    confirmedAt:'2026-12-23T01:00:00.000Z',
    updatedAt:'2026-12-23T01:00:00.000Z',
    reviewedDifferences:true,
    skus:[
     {skuId:`${skuPrefix}1`,name:'配置1',names:['配置1'],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_1.png`],img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_1.png`},
     {skuId:`${skuPrefix}2`,name:'配置2',names:['配置2'],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_2.png`],img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_2.png`}
    ],
    bindingConfigs:allConfigs.filter(c=>c.productId===pid).map(({id,skuId})=>({id,skuId})),
    detail:Array.from({length:6},(_,i)=>({
     role:i===2||i===3?'v1':'original',configId:i===2||i===3?`${pid}-c${i-1}`:null,number:i===2||i===3?i-1:null,
     position:i+1,
     url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_img_${i+1}.png`,
     pending:false
    }))
   });
   const records=new Map([
    ['wb-1',makeRecord('wb-1','3833562956193464799','100010')],
    ['wb-2',makeRecord('wb-2','3796447351934157265','200020')]
   ]);

   const pendingTakeovers=new Map();
   const takeoverJobIds=new Map();
   const onlineAfterByPid=new Map();
   window.__getTakeoverJobId=pid=>takeoverJobIds.get(pid)||'';
   window.__resolveTakeover=(pid,override=null)=>{
    const fn=pendingTakeovers.get(pid);
    if(!fn)return false;
    pendingTakeovers.delete(pid);
    fn(override);
    return true;
   };
   window.__waitTakeoverStart=pid=>new Promise(resolve=>{
    const check=()=>{
     if(pendingTakeovers.has(pid))return resolve(true);
     setTimeout(check,20);
    };
    check();
   });
   window.__setDirtyIds=ids=>{dirtyIds=[...ids];};
   window.__getToasts=()=>[...toasts];
   window.__getReadIndexCount=()=>readIndexCount;
   window.__getActiveShopId=()=>activeShopId;

   const toast=msg=>{
    toasts.push(String(msg));
    const el=document.getElementById('toast');
    if(el){el.textContent=String(msg);el.hidden=false;}
   };

   // 模拟与 app.js 一致的切店保护
   const picker=document.getElementById('shop-picker');
   picker.onchange=()=>{
    const next=picker.value;
    if(next===activeShopId)return;
    const prev=activeShopId;
    if(window.detailMapReplaceRunning?.()){
     picker.value=prev;
     toast('后台自动换图进行中，请先在右下角浮条打开任务暂停或等待完成后再切换店铺');
     return;
    }
    activeShopId=next;
    document.getElementById('cur-prod-title').textContent='已切店：'+shopMap[next].name;
   };

   const invoke=async req=>{
    if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'local',acceptance:false,appVersion:'0.2.90'};
    if(req.action==='bridge-pending')return {items:[]};
    if(req.action==='relations')return [];
    if(req.action==='read')return records.get(req.workbenchProductId)||null;
    if(req.action==='save'){
     records.set(req.workbenchProductId,structuredClone(req.map));
     return req.map;
    }
    if(req.action==='replace-read-intents')return {intents:[]};
    if(req.action==='replace-clear-intent')return {ok:true};
    if(req.action==='replace-cleanup-staging')return {ok:true};
    if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
    if(req.action==='probe-login'){
     if(window.detailMapReplaceRunning?.())return {busy:true,hasProfile:true};
     return {logged:true,hasProfile:true,shop:'英特尔官方旗舰店'};
    }
    if(req.action==='open-reader-batch'||req.action==='background'||req.action==='manual-maintain'){
     if(window.detailMapReplaceRunning?.())throw Error('请先完成当前读取或手动关闭原窗口');
     return {cancelled:true};
    }
    if(req.action==='replace-takeover'){
     const rec=records.get(req.workbenchProductId);
     const beforeKeys=rec.detail.map(d=>replaceImageKey(d.url));
     const afterUrls=rec.detail.map(d=>d.url);
     const detailReplaced=(req.detailOps||[]).map(op=>{
      const newUrl=`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${op.position}_${Date.now()}.png`;
      afterUrls[op.position-1]=newUrl;
      return {position:op.position,oldKey:beforeKeys[op.position-1],newKey:replaceImageKey(newUrl),newUrl};
     });
     // 模拟实际表单根据规格序号回传业务 SKU 清单，换图指令不携带 SKU 编号。
     const actual=allConfigs.filter(c=>c.productId===req.workbenchProductId).map(c=>c.skuId);
     const skuReplaced=(req.skuOps||[]).map(op=>({...op,skuId:actual[op.specIndex]})).map(op=>({
      skuId:op.skuId,
      specValueId:`val-${op.skuId}`,
      specValueName:op.name,
      oldImgKey:replaceImageKey(`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_${op.skuId.slice(-1)}.png`),
      newImgKey:replaceImageKey(`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_new_${op.skuId}.png`)
     }));
     const afterKeys=afterUrls.map(u=>replaceImageKey(u));
     const defaultResult={
      status:'submitted_by_user',
      exposedToUser:true,
      beforeDetailKeys:beforeKeys,
      afterDetailKeys:afterKeys,
      detailReplaced,
      skuReplaced,
      expectedSkuIds:actual,
      expectedSkus:(actual).map(sid=>({skuId:sid,specDetailIds:[`val-${sid}`]}))
     };
     onlineAfterByPid.set(req.workbenchProductId,{afterUrls,skuReplaced,expectedSkuIds:actual});
     takeoverJobIds.set(req.workbenchProductId,req.jobId||'');
     return await new Promise(resolve=>{
      pendingTakeovers.set(req.workbenchProductId,override=>resolve(override||defaultResult));
     });
    }
    if(req.action==='replace-reconcile'){
     const rec=records.get(req.workbenchProductId);
     const snap=onlineAfterByPid.get(req.workbenchProductId);
     const urls=snap?snap.afterUrls:rec.detail.map(d=>d.url);
     const detailItems=urls.map((url,i)=>({index:i,instanceId:`$instance-id$${i+1}`,url,key:replaceImageKey(url),sourceConflict:false}));
     const keys=detailItems.map(d=>d.key);
     const specValues=(snap?.expectedSkuIds||[]).map(sid=>{
      const rep=snap.skuReplaced.find(r=>r.skuId===sid);
      const url=rep?rep.newImgKey:`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_1.png`;
      return {id:`val-${sid}`,name:`规格-${sid}`,hasImg:true,imgUrl:url,imgKey:replaceImageKey(url),referencedSkuIds:[sid],referencedSkuCount:1};
     });
     const skus=(snap?.expectedSkuIds||[]).map(sid=>({skuId:sid,specDetailIds:[`val-${sid}`]}));
     return {
      ready:true,stage:'post-submit',shop:'英特尔官方旗舰店',
      routeId:rec.productId,originProductId:rec.productId,spu:rec.spu,
      hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
      auditStatus:'normal',detailSourceConflict:false,liveDescReadable:true,liveDescEqualsOrigin:true,
      originDescKeys:keys,liveDescKeys:keys,detailItems,
      originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:specValues}],
      formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:specValues}],
      originSkus:skus,formSkus:skus,
      formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
     };
    }
    return null;
   };

   install({
    product:()=>activeProductId,
    shop:()=>shopMap[activeShopId],
    account:()=>'uid-test',
    readIndex:async()=>{
     readIndexCount++;
     return {summaries:allConfigs};
    },
    readFullConfigs:()=>allConfigs.filter(c=>c.shopId===activeShopId),
    readDirtyDraftIds:()=>dirtyIds,
    ensureLinkLoaded:async()=>{},
    readAddonSnapshot:()=>[],
    renderReplaceAssets:async({targets})=>{
     const m=new Map();
     const sha='a'.repeat(64);
     const b64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:1000,height:1396,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`d_${t.position}.png`});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:1400,height:1400,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`s_${t.skuId}.png`});
     }
     return m;
    },
    allowed:()=>true,
    invoke,
    toast
   });
   return {hasSidebar:Boolean(document.getElementById('doudian-detail-replace-sidebar-open'))};
  });
  assert.equal(setupRes.hasSidebar,true);

  // 1. 打开「抖店自动换图任务」并选中 2 条已定位商品开始运行
  await page.click('#doudian-detail-replace-sidebar-open');
  const getReplaceRoot=()=>page.evaluateHandle(()=>{
   const hosts=[...document.querySelectorAll('body > div')].filter(d=>d.shadowRoot?.getElementById('ddr-run'));
   return hosts[0].shadowRoot;
  });
  await page.waitForFunction(()=>{
   const hosts=[...document.querySelectorAll('body > div')].filter(d=>d.shadowRoot?.getElementById('ddr-run'));
   return Boolean(hosts[0]?.shadowRoot?.getElementById('dd-replace-dialog')?.open);
  });

  // 全选已定位并点开始换图
  await page.evaluate(()=>{
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   const selectAll=[...root.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent.includes('全选已定位'));
   selectAll.click();
   root.getElementById('ddr-run').click();
  });
  await page.evaluate(()=>window.__waitTakeoverStart('wb-1'));

  // 2. 验证运行中顶栏显示「转到后台运行」按钮，点击后收起弹窗、浮条出现且与 ERP 浮条零重叠
  const bgState1=await page.evaluate(()=>{
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   const bgBtn=root.getElementById('ddr-background');
   const visibleBefore=!bgBtn.hidden;
   // 同时亮起模拟 ERP 匹配浮条，验证共用 #workbench-background-tasks 不重叠
   document.getElementById('mock-erp-floating').hidden=false;
   bgBtn.click();
   const dlg=root.getElementById('dd-replace-dialog');
   const fHost=document.getElementById('dd-replace-floating-host');
   return {
    visibleBefore,
    dialogOpen:dlg.open,
    isRunning:window.detailMapReplaceRunning(),
    isBackgrounded:window.detailReplaceTasks.isBackgrounded(),
    floatingHidden:fHost?.hidden,
    floatingParentId:fHost?.parentElement?.id
   };
  });
  assert.equal(bgState1.visibleBefore,true,'运行中应显示「转到后台运行」按钮');
  assert.equal(bgState1.dialogOpen,false,'点击转到后台运行后应关闭弹窗');
  assert.equal(bgState1.isRunning,true,'收起后台后任务必须继续运行');
  assert.equal(bgState1.isBackgrounded,true);
  assert.equal(bgState1.floatingHidden,false,'转后台后底栏浮条应可见');
  assert.equal(bgState1.floatingParentId,'workbench-background-tasks','浮条应挂载在 #workbench-background-tasks');

  // 3. 推送实时进度事件，核对浮条文案更新 + 与 ERP 浮条零重叠
  const progState=await page.evaluate(()=>{
   const job=window.detailReplaceTasks.getCurrentJob();
   // 发出一条实时替换进度事件（匹配正在执行的链接）
   window.__emitReplaceProgress({
    jobId:window.__getTakeoverJobId('wb-1'),
    shopId:'intel',
    workbenchProductId:'wb-1',
    phase:'detail',
    detailDone:4,
    detailTotal:16,
    skuDone:0,
    skuTotal:16,
    message:'正在替换配置图 4/16…'
   });
   const fHost=document.getElementById('dd-replace-floating-host');
   const bar=fHost.shadowRoot.getElementById('dd-replace-floating');
   const ddRect=fHost.getBoundingClientRect();
   const erpRect=document.getElementById('mock-erp-floating').getBoundingClientRect();
   return {
    title:bar.querySelector('.dd-replace-floating-title').textContent,
    sub:bar.querySelector('.dd-replace-floating-sub').textContent,
    fillWidth:bar.querySelector('.dd-replace-floating-fill').style.width,
    noOverlap:ddRect.bottom<=erpRect.top+1,
    ddRect:{top:ddRect.top,bottom:ddRect.bottom,right:ddRect.right,width:ddRect.width},
    erpRect:{top:erpRect.top,bottom:erpRect.bottom,right:erpRect.right,width:erpRect.width},
    jobId:job.jobId
   };
  });
  assert.match(progState.title,/抖店自动换图 · 1\/2/);
  assert.match(progState.sub,/217木纹白.*正在替换配置图 4\/16/);
  assert.equal(progState.noOverlap,true,`自动换图浮条与 ERP 浮条发生重叠：dd=${JSON.stringify(progState.ddRect)} erp=${JSON.stringify(progState.erpRect)}`);

  // 4. 在进行中态，分别审计浅色 & 深色（1440x880 与 1280x760）全控件对比度 >= 4.5 与 0 溢出，并保存双主题实拍验收图
  fs.mkdirSync(SCRATCH_DIR,{recursive:true});
  const auditContrastAndOverflow=async(theme,viewport,saveShotPath=null)=>{
   await page.setViewportSize(viewport);
   await page.evaluate(t=>{
    document.documentElement.dataset.workbenchTheme=t;
    document.documentElement.classList.toggle('dark',t==='dark');
   },theme);
   await page.waitForTimeout(120);
   if(saveShotPath){
    await page.screenshot({path:saveShotPath,fullPage:false});
   }
   return await page.evaluate(()=>{
    const parseColor=str=>{
     const m=String(str||'').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
     if(!m)return null;
     return {r:+m[1],g:+m[2],b:+m[3],a:m[4]===undefined?1:+m[4]};
    };
    const blend=(fg,bg)=>({
     r:Math.round(fg.r*fg.a+bg.r*(1-fg.a)),
     g:Math.round(fg.g*fg.a+bg.g*(1-fg.a)),
     b:Math.round(fg.b*fg.a+bg.b*(1-fg.a)),
     a:1
    });
    const lum=c=>{
     const f=v=>{const s=v/255;return s<=0.03928?s/12.92:Math.pow((s+0.055)/1.055,2.4);};
     return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);
    };
    const ratio=(c1,c2)=>{
     const l1=lum(c1),l2=lum(c2);
     return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);
    };
    const effectiveBg=el=>{
     let cur=el;
     const layers=[];
     while(cur){
      if(cur instanceof Element){
       const c=parseColor(getComputedStyle(cur).backgroundColor);
       if(c&&c.a>0)layers.push(c);
       cur=cur.parentElement||(cur.getRootNode() instanceof ShadowRoot?cur.getRootNode().host:null);
      }else break;
     }
     let bg={r:255,g:255,b:255,a:1};
     for(let i=layers.length-1;i>=0;i--)bg=blend(layers[i],bg);
     return bg;
    };
    const fHost=document.getElementById('dd-replace-floating-host');
    const bar=fHost.shadowRoot.getElementById('dd-replace-floating');
    const targets=[
     ['pill',bar.querySelector('.dd-replace-floating-pill')],
     ['title',bar.querySelector('.dd-replace-floating-title')],
     ['sub',bar.querySelector('.dd-replace-floating-sub')],
     ['openBtn',bar.querySelector('.dd-replace-floating-open')],
     ['dismissBtn',bar.querySelector('.dd-replace-floating-dismiss')]
    ].filter(([,el])=>Boolean(el));
    const contrasts=targets.map(([name,el])=>{
     const fg=parseColor(getComputedStyle(el).color);
     const bg=effectiveBg(el);
     return {name,ratio:Number(ratio(fg,bg).toFixed(2))};
    });
    const pageOverflow=Math.max(0,document.documentElement.scrollWidth-document.documentElement.clientWidth);
    const barRect=bar.getBoundingClientRect();
    const barOverflow=Math.max(0,Math.ceil(barRect.right-window.innerWidth));
    return {
     minContrast:Math.min(...contrasts.map(x=>x.ratio)),
     contrasts,
     pageOverflow,
     barOverflow
    };
   });
  };

  const light1440=await auditContrastAndOverflow('light',{width:1440,height:880},LIGHT_SHOT);
  const dark1440=await auditContrastAndOverflow('dark',{width:1440,height:880},DARK_SHOT);
  const light1280=await auditContrastAndOverflow('light',{width:1280,height:760});
  const dark1280=await auditContrastAndOverflow('dark',{width:1280,height:760});
  for(const [label,res] of [['light@1440',light1440],['dark@1440',dark1440],['light@1280',light1280],['dark@1280',dark1280]]){
   assert.ok(res.minContrast>=4.5,`${label} 对比度不足：${JSON.stringify(res.contrasts)}`);
   assert.equal(res.pageOverflow,0,`${label} 页面存在横向溢出`);
   assert.equal(res.barOverflow,0,`${label} 浮条存在横向溢出`);
  }
  await page.setViewportSize({width:1440,height:880});
  await page.evaluate(()=>{document.documentElement.dataset.workbenchTheme='light';document.documentElement.classList.remove('dark');});

  // 5. 切店安全拦截：后台运行期间切换 #shop-picker 必须被拦截、恢复原店且不中断队列
  const shopSwitchRes=await page.evaluate(()=>{
   const picker=document.getElementById('shop-picker');
   picker.value='gigabyte';
   picker.dispatchEvent(new Event('change'));
   return {
    pickerValue:picker.value,
    activeShopId:window.__getActiveShopId(),
    stillRunning:window.detailMapReplaceRunning(),
    lastToast:window.__getToasts().at(-1)
   };
  });
  assert.equal(shopSwitchRes.pickerValue,'intel','后台换图期间切店后选择器应恢复为原店');
  assert.equal(shopSwitchRes.activeShopId,'intel');
  assert.equal(shopSwitchRes.stillRunning,true,'切店拦截后后台队列必须继续运行');
  assert.match(shopSwitchRes.lastToast,/后台自动换图进行中/);

  // 6. 点浮条「查看任务」一键唤回不重置 + 运行中点「关闭」和按「Esc」均平滑转后台 + 点左侧菜单原样唤回不重拉 readIndex
  const reopenCheck=await page.evaluate(()=>{
   const beforeReadCount=window.__getReadIndexCount();
   const fHost=document.getElementById('dd-replace-floating-host');
   fHost.shadowRoot.querySelector('[data-ddr-floating-open]').click();
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   const dlg=root.getElementById('dd-replace-dialog');
   const openAfterBtn=dlg.open;
   const floatingHiddenWhenOpen=fHost.hidden;
   // 运行中点「关闭」平滑转后台
   root.getElementById('ddr-close').click();
   const closedViaClose=!dlg.open&&window.detailMapReplaceRunning()&&!fHost.hidden;
   // 点左侧菜单一键唤回不重拉 readIndex
   document.getElementById('doudian-detail-replace-sidebar-open').click();
   const openAfterSidebar=dlg.open;
   const afterReadCount=window.__getReadIndexCount();
   // 运行中按 Esc（cancel 事件）平滑转后台
   const cancelEv=new Event('cancel',{cancelable:true});
   dlg.dispatchEvent(cancelEv);
   const closedViaEsc=!dlg.open&&window.detailMapReplaceRunning()&&!fHost.hidden;
   return {openAfterBtn,floatingHiddenWhenOpen,closedViaClose,openAfterSidebar,noRefetch:beforeReadCount===afterReadCount,closedViaEsc};
  });
  assert.equal(reopenCheck.openAfterBtn,true);
  assert.equal(reopenCheck.floatingHiddenWhenOpen,true);
  assert.equal(reopenCheck.closedViaClose,true,'运行中点关闭应转入后台不中断');
  assert.equal(reopenCheck.openAfterSidebar,true);
  assert.equal(reopenCheck.noRefetch,true,'后台唤回不应重复拉取 readIndex');
  assert.equal(reopenCheck.closedViaEsc,true,'运行中按 Esc 应转入后台不中断');

  // 7. 内置「详情图定位」在后台换图期间遇到 READER_BUSY 时立刻给出友好中文提示（不卡 12 秒）
  await page.click('#doudian-detail-map-sidebar-open');
  await page.waitForFunction(()=>{
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('doudian-detail-dialog'))?.shadowRoot;
   return Boolean(root?.getElementById('doudian-detail-dialog')?.open&&!root?.getElementById('dd-foot-msg')?.textContent?.includes('正在读取'));
  });
  const busyPromptRes=await page.evaluate(async()=>{
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('doudian-detail-dialog')).shadowRoot;
   // 切到维护补全页签并点击重新采集，触发 READER_BUSY
   root.getElementById('tab-single').click();
   await new Promise(r=>setTimeout(r,30));
   const t0=Date.now();
   root.getElementById('refresh').click();
   await new Promise(r=>setTimeout(r,120));
   const elapsed=Date.now()-t0;
   const alertText=root.getElementById('dd-alerts').textContent||'';
   const footText=root.getElementById('dd-foot-msg').textContent||'';
   root.getElementById('dd-close-x').click();
   return {elapsed,alertText,footText};
  });
  assert.ok(busyPromptRes.elapsed<2000,`遇 READER_BUSY 不应傻等 12 秒，实际耗时 ${busyPromptRes.elapsed}ms`);
  assert.match(busyPromptRes.alertText+busyPromptRes.footText,/后台自动换图正在使用抖店浏览器.*油猴脚本定位不受影响/);

  // 8. 同店并发编辑保护：后台跑 wb-1 期间把队列内未跑到的 wb-2 标为脏草稿（并编辑队列外 wb-3），放行 wb-1 后验证 wb-1 已发布、wb-2 被拦为 blocked，浮条切为琥珀需处理态且不自动消失
  await page.evaluate(()=>{
   window.__setDirtyIds(['wb-2-c1','wb-3-c1']);
   window.__resolveTakeover('wb-1');
  });
  await page.waitForFunction(()=>!window.detailMapReplaceRunning());
  await page.waitForTimeout(150);
  const attentionState=await page.evaluate(()=>{
   const fHost=document.getElementById('dd-replace-floating-host');
   const bar=fHost.shadowRoot.getElementById('dd-replace-floating');
   const job=window.detailReplaceTasks.getCurrentJob();
   return {
    hidden:fHost.hidden,
    state:bar.dataset.state,
    title:bar.querySelector('.dd-replace-floating-title').textContent,
    actionText:bar.querySelector('[data-ddr-floating-open]').textContent,
    hasDismiss:Boolean(bar.querySelector('[data-ddr-floating-dismiss]')),
    wb1Status:job.links.find(l=>l.workbenchProductId==='wb-1')?.status,
    wb1Blockers:job.links.find(l=>l.workbenchProductId==='wb-1')?.blockers,
    wb2Status:job.links.find(l=>l.workbenchProductId==='wb-2')?.status,
    wb2Blockers:job.links.find(l=>l.workbenchProductId==='wb-2')?.blockers
   };
  });
  assert.equal(attentionState.hidden,false,'遇异常跳过后浮条应常驻显示');
  assert.equal(attentionState.state,'attention');
  assert.equal(attentionState.wb1Status,'committed',`wb-1 应已发布，实际=${attentionState.wb1Status} blockers=${JSON.stringify(attentionState.wb1Blockers)}`);
  assert.equal(attentionState.wb2Status,'blocked',`wb-2 应拦为 blocked，实际=${attentionState.wb2Status} blockers=${JSON.stringify(attentionState.wb2Blockers)}`);
  assert.match(attentionState.title,/抖店自动换图需处理 · 已发布 1 · 异常跳过 1/);
  assert.equal(attentionState.actionText,'立即查看');
  assert.equal(attentionState.hasDismiss,true);

  // 异常态双主题对比度核验
  const attLight=await auditContrastAndOverflow('light',{width:1440,height:880});
  const attDark=await auditContrastAndOverflow('dark',{width:1440,height:880});
  assert.ok(attLight.minContrast>=4.5,`attention@light 对比度不足：${JSON.stringify(attLight.contrasts)}`);
  assert.ok(attDark.minContrast>=4.5,`attention@dark 对比度不足：${JSON.stringify(attDark.contrasts)}`);

  // 确认异常态浮条不会自动消失
  await page.waitForTimeout(600);
  const stillVisible=await page.evaluate(()=>!document.getElementById('dd-replace-floating-host').hidden);
  assert.equal(stillVisible,true,'异常态浮条绝不应自动消失');

  // 9. 点「立即查看」唤回弹窗，清除脏草稿后对 wb-2 点「重试」并转后台全部跑完 → 验证绿色完成态
  await page.evaluate(()=>{
   window.__setDirtyIds([]);
   document.getElementById('dd-replace-floating-host').shadowRoot.querySelector('[data-ddr-floating-open]').click();
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   const retryBtn=[...root.querySelectorAll('#ddr-list button')].find(b=>b.textContent==='重试');
   retryBtn.click();
  });
  await page.evaluate(()=>window.__waitTakeoverStart('wb-2'));
  await page.evaluate(()=>{
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   root.getElementById('ddr-background').click();
   window.__resolveTakeover('wb-2');
  });
  await page.waitForFunction(()=>!window.detailMapReplaceRunning());
  await page.waitForTimeout(150);

  const doneState=await page.evaluate(()=>{
   const fHost=document.getElementById('dd-replace-floating-host');
   const bar=fHost.shadowRoot.getElementById('dd-replace-floating');
   return {
    hidden:fHost.hidden,
    state:bar.dataset.state,
    title:bar.querySelector('.dd-replace-floating-title').textContent,
    actionText:bar.querySelector('[data-ddr-floating-open]').textContent,
    hasDismiss:Boolean(bar.querySelector('[data-ddr-floating-dismiss]'))
   };
  });
  assert.equal(doneState.hidden,false);
  assert.equal(doneState.state,'done');
  assert.match(doneState.title,/抖店自动换图已完成 · 已发布 2\/2/);
  assert.equal(doneState.actionText,'查看结果');
  assert.equal(doneState.hasDismiss,true);

  const doneLight=await auditContrastAndOverflow('light',{width:1440,height:880});
  const doneDark=await auditContrastAndOverflow('dark',{width:1440,height:880});
  assert.ok(doneLight.minContrast>=4.5,`done@light 对比度不足：${JSON.stringify(doneLight.contrasts)}`);
  assert.ok(doneDark.minContrast>=4.5,`done@dark 对比度不足：${JSON.stringify(doneDark.contrasts)}`);

  // 点 × 关闭浮条
  const afterDismiss=await page.evaluate(()=>{
   const fHost=document.getElementById('dd-replace-floating-host');
   fHost.shadowRoot.querySelector('[data-ddr-floating-dismiss]').click();
   return {hidden:fHost.hidden,isBackgrounded:window.detailReplaceTasks.isBackgrounded()};
  });
  assert.equal(afterDismiss.hidden,true);
  assert.equal(afterDismiss.isBackgrounded,false);

  console.log('BG_REPLACE_CONTRAST',JSON.stringify({
   running:{light1440:light1440.minContrast,dark1440:dark1440.minContrast,light1280:light1280.minContrast,dark1280:dark1280.minContrast},
   attention:{light:attLight.minContrast,dark:attDark.minContrast},
   done:{light:doneLight.minContrast,dark:doneDark.minContrast}
  }));
 }finally{
  if(browser)await browser.close();
  server.closeAllConnections?.();
  server.close();
 }
});

test('Playwright 同图跳过契约：全量 already_up_to_date 免对账免锁直推下一条，部分同图跳过精确计数与浮条高对比',async()=>{
 const {server,baseUrl}=await startStaticServer();
 let browser=null;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  await page.goto(`${baseUrl}/test-shell.html`,{waitUntil:'domcontentloaded'});

  const result=await page.evaluate(async()=>{
   const {install}=await import('/workbench/detail-map-ui.js');
   const {replaceImageKey}=await import('/workbench/detail-replace-model.js');
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const reconcileCalls=[];
   const makeCfgs=(pid,name,spu,prefix)=>Array.from({length:2},(_,i)=>({
    id:`${pid}-c${i+1}`,shopId:'intel',productId:pid,product:name,spu,
    skuId:`${prefix}${i+1}`,name:`配置${i+1}`,version:'进阶版',shortName:`配置${i+1}：方案${i+1}`,
    price:4999+i*200,nasVersion:1,workspaceOrder:(i+1)*10,
    parts:[{slot:'CPU',name:`i5-14600KF-${i+1}`,qty:1,goodsId:`10${i}`}]
   }));
   const allConfigs=[
    ...makeCfgs('wb-same','P80白全量一致','3819083981337526321','3393936901'),
    ...makeCfgs('wb-part','X400部分同图','3835579511915806861','3393936902')
   ];
   const makeRec=(pid,spu,prefix)=>({
    schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,
    workbenchProductId:pid,doudianProductId:spu,productId:spu,spu,actualSpu:spu,
    detected:{productId:spu,shop:shop.name,spu},
    start:3,counts:[2,0],skippedConfigIds:[],loaded:6,pending:false,
    specs:[],shared:[],warnings:[],differences:[],
    confirmedAt:'2026-12-24T01:00:00.000Z',updatedAt:'2026-12-24T01:00:00.000Z',reviewedDifferences:true,
    skus:[
     {skuId:`${prefix}1`,name:'配置1',names:['配置1'],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_1.png`],img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_1.png`},
     {skuId:`${prefix}2`,name:'配置2',names:['配置2'],images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_2.png`],img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_2.png`}
    ],
    bindingConfigs:allConfigs.filter(c=>c.productId===pid).map(({id,skuId})=>({id,skuId})),
    detail:Array.from({length:6},(_,i)=>({
     role:i===2||i===3?'v1':'original',configId:i===2||i===3?`${pid}-c${i-1}`:null,number:i===2||i===3?i-1:null,position:i+1,url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_img_${i+1}.png`,pending:false}))
   });
   const records=new Map([
    ['wb-same',makeRec('wb-same','3819083981337526321','3393936901')],
    ['wb-part',makeRec('wb-part','3835579511915806861','3393936902')]
   ]);
   const partNewDetail='https://p6-aio.ecombdimg.com/ecom-shop-material/wb_part_new_pos3.png';
   const partNewSku='https://p6-aio.ecombdimg.com/ecom-shop-material/wb_part_new_sku1.png';
   let takeoverResolverPart=null;

   install({
    product:()=>'wb-same',
    shop:()=>shop,
    account:()=>'uid-test',
    readIndex:async()=>({summaries:allConfigs}),
    readFullConfigs:()=>allConfigs,
    readDirtyDraftIds:()=>[],
    ensureLinkLoaded:async()=>{},
    readAddonSnapshot:()=>[],
    renderReplaceAssets:async({targets})=>{
     const m=new Map();
     const sha='b'.repeat(64);
     const b64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
     for(const t of targets){
      if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:1400,height:1912,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`d_${t.position}.png`});
      if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:1400,height:1400,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`s_${t.skuId}.png`});
     }
     return m;
    },
    allowed:()=>true,
    toast:()=>{},
    invoke:async req=>{
     if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'local',acceptance:false,appVersion:'0.2.90'};
     if(req.action==='bridge-pending')return {items:[]};
     if(req.action==='relations')return [];
     if(req.action==='read')return records.get(req.workbenchProductId)||null;
     if(req.action==='save'){records.set(req.workbenchProductId,structuredClone(req.map));return req.map;}
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-cleanup-staging')return {ok:true};
     if(req.action==='replace-stage-asset')return {ok:true,fileName:req.fileName,sha256:req.sha256};
     if(req.action==='replace-takeover'){
      if(req.workbenchProductId==='wb-same'){
       return {
        status:'already_up_to_date',
        outcome:'already_up_to_date',
        noChange:true,
        exposedToUser:false,
        alreadySameDetailCount:2,
        alreadySameSkuCount:2,
        detailReplaced:[],
        skuReplaced:[]
       };
      }
      // wb-part：第 1 张新传、第 2 张同图跳过（配置图和 SKU 图各 1 新 1 跳）
      const rec=records.get('wb-part');
      const beforeKeys=rec.detail.map(d=>replaceImageKey(d.url));
      const afterKeys=beforeKeys.map((k,i)=>i===2?replaceImageKey(partNewDetail):k);
      return await new Promise(resolve=>{
       takeoverResolverPart=()=>resolve({
        status:'submitted_by_user',
        exposedToUser:true,
        beforeDetailKeys:beforeKeys,
        afterDetailKeys:afterKeys,
        alreadySameDetailCount:1,
        alreadySameSkuCount:1,
        detailReplaced:[{position:3,oldKey:beforeKeys[2],newKey:replaceImageKey(partNewDetail),newUrl:partNewDetail}],
        skuReplaced:[{skuId:'33939369021',specValueId:'val-1',specValueName:'配置1',oldImgKey:replaceImageKey(rec.skus[0].img),newImgKey:replaceImageKey(partNewSku)}],
        expectedSkuIds:['33939369021','33939369022'],
        expectedSkus:[{skuId:'33939369021',specDetailIds:['val-1']},{skuId:'33939369022',specDetailIds:['val-2']}]
       });
      });
     }
     if(req.action==='replace-reconcile'){
      reconcileCalls.push(req.workbenchProductId);
      const rec=records.get('wb-part');
      const urls=rec.detail.map((d,i)=>i===2?partNewDetail:d.url);
      const detailItems=urls.map((u,i)=>({index:i,instanceId:`$instance-id$${i+1}`,url:u,key:replaceImageKey(u),sourceConflict:false}));
      const keys=detailItems.map(x=>x.key);
      const vals=[
       {id:'val-1',name:'配置1',hasImg:true,imgUrl:partNewSku,imgKey:replaceImageKey(partNewSku),referencedSkuIds:['33939369021'],referencedSkuCount:1},
       {id:'val-2',name:'配置2',hasImg:true,imgUrl:rec.skus[1].img,imgKey:replaceImageKey(rec.skus[1].img),referencedSkuIds:['33939369022'],referencedSkuCount:1}
      ];
      const skus=[{skuId:'33939369021',specDetailIds:['val-1']},{skuId:'33939369022',specDetailIds:['val-2']}];
      return {
       ready:true,stage:'post-submit',shop:shop.name,routeId:rec.productId,originProductId:rec.productId,spu:rec.spu,
       hasNormalView:true,hasAdvancedView:false,detailDisabled:false,hasComplexTag:false,
       auditStatus:'normal',detailSourceConflict:false,liveDescReadable:true,liveDescEqualsOrigin:true,
       originDescKeys:keys,liveDescKeys:keys,detailItems,
       originSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
       formSpecGroups:[{id:'g1',name:'配置',isDefault:false,values:vals}],
       originSkus:skus,formSkus:skus,
       formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
      };
     }
     return null;
    }
   });

   document.getElementById('doudian-detail-replace-sidebar-open').click();
   while(!([...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run'))?.shadowRoot?.getElementById('dd-replace-dialog')?.open)){
    await new Promise(r=>setTimeout(r,20));
   }
   const root=[...document.querySelectorAll('body > div')].find(d=>d.shadowRoot?.getElementById('ddr-run')).shadowRoot;
   [...root.querySelectorAll('#ddr-link-picker button')].find(b=>b.textContent.includes('全选已定位')).click();
   root.getElementById('ddr-run').click();
   while(!takeoverResolverPart)await new Promise(r=>setTimeout(r,20));
   // 转入后台并放行第二条
   root.getElementById('ddr-background').click();
   takeoverResolverPart();
   while(window.detailMapReplaceRunning())await new Promise(r=>setTimeout(r,20));
   await new Promise(r=>setTimeout(r,80));

   const fHost=document.getElementById('dd-replace-floating-host');
   const fBar=fHost.shadowRoot.getElementById('dd-replace-floating');
   const floatingTitle=fBar.querySelector('.dd-replace-floating-title')?.textContent||'';
   const floatingSub=fBar.querySelector('.dd-replace-floating-sub')?.textContent||'';
   // 唤回查看行内大白话文案
   fBar.querySelector('[data-ddr-floating-open]').click();
   const rowsText=[...root.querySelectorAll('#ddr-list > li')].map(li=>({
    pid:li.dataset.pid,
    doneText:li.querySelector('.dd-replace-done-text')?.textContent||'',
    doneTime:li.querySelector('.dd-replace-done-time')?.textContent||''
   }));
   const job=window.detailReplaceTasks.getCurrentJob();
   return {
    reconcileCalls,
    floatingTitle,
    floatingSub,
    rowsText,
    sameLink:job.links.find(l=>l.workbenchProductId==='wb-same'),
    partLink:job.links.find(l=>l.workbenchProductId==='wb-part')
   };
  });

  assert.deepEqual(result.reconcileCalls,['wb-part'],'already_up_to_date 链接严禁触发二次 replace-reconcile');
  assert.equal(result.sameLink.status,'committed');
  assert.equal(result.sameLink.commitIntent,null,'already_up_to_date 不得遗留 commitIntent 锁');
  assert.equal(result.sameLink.receipt.alreadyUpToDate,true);
  assert.equal(result.partLink.status,'committed');
  assert.match(result.floatingTitle,/抖店自动换图已完成 · 已发布 2\/2/);
  assert.match(result.floatingSub,/同图跳过 6 张/);
  const rowSame=result.rowsText.find(r=>r.pid==='wb-same');
  const rowPart=result.rowsText.find(r=>r.pid==='wb-part');
  assert.match(rowSame.doneText,/线上已是最新图片，已跳过重复上传（配置图 2 张、SKU 图 2 张均一致）/);
  assert.match(rowSame.doneTime,/已一致/);
  assert.match(rowPart.doneText,/已发布 · 配置图新换 1 张（同图跳过 1 张） · SKU 图新换 1 张（同图跳过 1 张）/);
 }finally{
  if(browser)await browser.close();
  server.closeAllConnections?.();
  server.close();
 }
});
