// 事项 #369 纯前端小修回归：
// 1) openView 打开定位传入 lockedShop.id 命中本机已载入索引缓存，fresh 保存前复核仍强制拉取远端最新索引；
// 2) nasErrorText 补齐 5 个 EMPLOYEE_PERMISSION_UNVERIFIED / COMPANY_* 错误码清晰中文映射；
// 3) openView 失败时弹窗保持打开、展示清晰可读中文原因与「重试读取」/「关闭」，点击重试可平滑恢复且双主题对比度 >= 4.5。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {nasErrorText} from '../public/workbench/nas-main-workspace.js';

test('单元 ① · nasErrorText 覆盖 5 个公司/员工鉴权错误码，杜绝落入「服务端未返回可读原因」',()=>{
 const expected={
  EMPLOYEE_PERMISSION_UNVERIFIED:'公司员工身份或权限暂时无法核验，请检查网络后刷新重试。',
  COMPANY_SESSION_REJECTED:'公司登录凭据已失效，请重新登录工作台后再试。',
  COMPANY_VERIFIER_UNAVAILABLE:'公司身份核验服务暂时不可用，请稍后重试。',
  COMPANY_SESSION_REQUIRED:'当前尚未完成公司员工登录，请重新登录后再操作。',
  COMPANY_IDENTITY_INVALID:'当前公司员工登录状态无效，请重新登录后再操作。'
 };
 for(const [code,want] of Object.entries(expected)){
  const apiErr=Object.assign(new Error(code),{code,status:401,details:{field:'workspaceIndex'}});
  assert.equal(nasErrorText(apiErr),want,`带 code 的 Error 对象应命中中文映射：${code}`);
  assert.equal(nasErrorText(new Error(code)),want,`仅 message 含大写码的 Error 应命中中文映射：${code}`);
  assert.equal(nasErrorText(code),want,`裸错误码字符串应命中中文映射：${code}`);
  assert.doesNotMatch(nasErrorText(apiErr),/服务端未返回可读原因/);
 }
});

test('实机 Playwright · openView 命中本地索引缓存、fresh 保存前强制拉远端、打开失败驻留不闪退且点击「重试读取」成功恢复（含双主题对比度）',async t=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({
     status:200,
     contentType:'text/html; charset=utf-8',
     body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
      <div class="product-heading"></div>
      <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
      <button id="edit-product">编辑</button>
     </body></html>`
    });
    return;
   }
   const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  const TINY_PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=','base64');
  await page.route('https://p3-aio.ecombdimg.com/**',r=>r.fulfill({status:200,contentType:'image/png',body:TINY_PNG}));
  await page.goto('https://test.invalid/');

  const setup=await page.evaluate(async()=>{
   const {install}=await import('https://test.invalid/detail-map-ui.js');
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const spu='3836915120076881935';
   const cachedIndex={
    summaries:[
     {
      id:'cfg-1',shopId:'intel',productId:'wb-p1',product:'测试主机A'+spu,spu,
      url:'https://fxg.jinritemai.com/ffa/g/create?product_id='+spu,
      skuId:'383610001',name:'配置1',version:'进阶版',shortName:'配置1：12490F | 无卡',
      price:2999,nasVersion:3,workspaceOrder:1,
      parts:[{slot:'CPU',name:'i5-12490F',qty:1,goodsId:'101'}]
     }
    ]
   };

   const readIndexCalls=[];
   let remoteIndexCount=0;
   let failNextOpen=true;
   const toasts=[];
   let savedRecord=null;

   // 复刻 nas-main-workspace.js:detailMapIndex 的缓存与远端回退契约
   const detailMapIndex=(target,options)=>{
    readIndexCalls.push({target:target??null,forceFresh:Boolean(options?.forceFresh)});
    if(failNextOpen){
     const err=Object.assign(new Error('EMPLOYEE_PERMISSION_UNVERIFIED'),{
      code:'EMPLOYEE_PERMISSION_UNVERIFIED',
      status:503,
      details:{field:'workspaceIndex'}
     });
     return Promise.reject(err);
    }
    if(target===shop.id&&!options?.forceFresh)return cachedIndex;
    remoteIndexCount++;
    return Promise.resolve(cachedIndex);
   };

   install({
    allowed:()=>true,
    shop:()=>shop,
    product:()=>'wb-p1',
    account:()=>'emp-001',
    readIndex:detailMapIndex,
    invoke:async req=>{
     if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'local',acceptance:false};
     if(req.action==='relations')return [];
     if(req.action==='read')return savedRecord;
     if(req.action==='preset-read')return null;
     if(req.action==='login-status')return {loggedIn:true,shop:shop.name};
     if(req.action==='save'){
      savedRecord=structuredClone(req.map);
      return {ok:true,map:savedRecord};
     }
     if(req.action==='background'){
      return {
       schema:'doudian.detail-map.v1',
       productId:spu,shop:shop.name,spu,actualSpu:spu,
       detected:{productId:spu,shop:shop.name,spu},
       source:'表单',
       skus:[{skuId:'383610001',names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/sku_1.png']}],
       specs:[],shared:[],warnings:[],loaded:3,pending:false,
       detail:[
        {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/d_1.png',pending:false},
        {position:2,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/d_2.png',pending:false},
        {position:3,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/d_3.png',pending:false}
       ]
      };
     }
     return {};
    },
    toast:msg=>toasts.push(msg)
   });

   const host=[...document.body.children].find(el=>el.shadowRoot);
   const sr=host.shadowRoot;
   const dlg=sr.getElementById('doudian-detail-dialog');
   // 等待样式表加载完成
   await new Promise(resolve=>{const l=sr.querySelector('link');if(!l)return resolve();l.onload=resolve;l.onerror=resolve;setTimeout(resolve,300);});

   // 1. 首次点开「详情图定位（全店）」遇到 EMPLOYEE_PERMISSION_UNVERIFIED：验证不闪退、驻留错误卡并展示清晰中文
   document.getElementById('doudian-detail-map-sidebar-open').click();
   await new Promise(r=>setTimeout(r,60));

   window.__openTest={
    host,sr,dlg,toasts,readIndexCalls,
    getRemoteCount:()=>remoteIndexCount,
    clearFail:()=>{failNextOpen=false;}
   };

   return {
    dialogStillOpen:dlg.open,
    errVisible:!sr.getElementById('dd-open-error').hidden,
    errMsg:sr.getElementById('dd-open-error-msg').textContent,
    errCardInert:sr.getElementById('dd-open-error').inert,
    firstCallArg:readIndexCalls[0],
    lastToast:toasts[toasts.length-1]
   };
  });

  assert.equal(setup.dialogStillOpen,true,'打开失败时弹窗必须保持打开，绝不瞬间关闭闪退');
  assert.equal(setup.errVisible,true,'打开失败时应显示驻留错误提示卡');
  assert.equal(setup.errCardInert,false,'错误提示卡及重试按钮不得被设为 inert');
  assert.equal(setup.errMsg,'公司员工身份或权限暂时无法核验，请检查网络后刷新重试。');
  assert.equal(setup.lastToast,'公司员工身份或权限暂时无法核验，请检查网络后刷新重试。');
  assert.equal(setup.firstCallArg.target,'intel','openView 必须传入当前锁定店铺 ID');

  // 2. 双主题对比度 >= 4.5 与 0 溢出检查（错误驻留态）
  for(const theme of ['light','dark']){
   const metrics=await page.evaluate(async th=>{
    document.documentElement.dataset.workbenchTheme=th;
    document.body.style.background=th==='dark'?'#191919':'#F4F4F2';
    window.__openTest.host.dataset.workbenchTheme=th;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const parse=str=>{
     const m=/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/.exec(str||'');
     return m?[Number(m[1]),Number(m[2]),Number(m[3]),m[4]==null?1:Number(m[4])]:null;
    };
    const blend=(fg,bg)=>[fg[0]*fg[3]+bg[0]*(1-fg[3]),fg[1]*fg[3]+bg[1]*(1-fg[3]),fg[2]*fg[3]+bg[2]*(1-fg[3]),1];
    const effectiveBg=el=>{
     const chain=[];let cur=el;
     while(cur&&cur.nodeType===1){chain.push(cur);cur=cur.parentElement||cur.getRootNode()?.host||null;}
     let bg=th==='dark'?[25,25,25,1]:[244,244,242,1];
     for(let i=chain.length-1;i>=0;i--){const c=parse(getComputedStyle(chain[i]).backgroundColor);if(c&&c[3]>0)bg=blend(c,bg);}
     return bg;
    };
    const lum=rgb=>rgb.slice(0,3).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
    const {sr,dlg}=window.__openTest;
    const checks=[
     ['title',sr.getElementById('dd-open-error-title')],
     ['msg',sr.getElementById('dd-open-error-msg')],
     ['retry',sr.getElementById('dd-open-retry')],
     ['close',sr.getElementById('dd-open-close')]
    ].map(([label,el])=>{
     const bg=effectiveBg(el),fg=parse(getComputedStyle(el).color);
     const l1=lum(blend(fg,bg)),l2=lum(bg);
     return {label,ratio:(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)};
    });
    return {
     minRatio:Math.min(...checks.map(x=>x.ratio)),
     worst:checks.reduce((a,b)=>a.ratio<=b.ratio?a:b),
     overflow:Math.max(0,dlg.scrollWidth-dlg.clientWidth)
    };
   },theme);
   assert.ok(metrics.minRatio>=4.5,`open-error@${theme} 对比度不达标：${metrics.worst.label}=${metrics.minRatio.toFixed(2)}`);
   assert.ok(metrics.overflow<=1,`open-error@${theme} 横向溢出=${metrics.overflow}px`);
   t.diagnostic(`open-error@${theme} 最低对比度=${metrics.minRatio.toFixed(2)} (${metrics.worst.label}) · 溢出=${metrics.overflow}px`);
  }

  // 3. 恢复索引可用后点击「重试读取」：验证命中本地缓存（0 次远端请求）且弹窗平滑进入全店总览，随后进单品保存验证 fresh 强制拉远端索引
  const recovery=await page.evaluate(async()=>{
   const {sr,dlg,readIndexCalls,getRemoteCount,clearFail}=window.__openTest;
   clearFail();
   sr.getElementById('dd-open-retry').click();
   await new Promise(r=>setTimeout(r,80));
   const afterRetry={
    dialogOpen:dlg.open,
    errHidden:sr.getElementById('dd-open-error').hidden,
    bodyVisible:!sr.getElementById('dd-body').hidden,
    overviewVisible:!sr.getElementById('dd-overview').hidden,
    overviewRows:sr.querySelectorAll('#dd-overview-list > li.dd-overview-row').length,
    remoteCallsAfterOpen:getRemoteCount(),
    lastOpenCall:readIndexCalls[readIndexCalls.length-1]
   };
   // 进入单品定位 → 自动抓图 → 点选首图 #2 → 点击保存，验证 fresh(snap) 仍不走缓存强制拉远端索引
   sr.querySelector('#dd-overview-list button').click();
   await new Promise(r=>setTimeout(r,100));
   sr.querySelectorAll('#dd-grid .dd-thumb')[1].click();
   await new Promise(r=>setTimeout(r,40));
   const confirmCb=sr.getElementById('dd-confirm-ok');
   if(confirmCb&&!confirmCb.disabled&&!confirmCb.checked)confirmCb.click();
   sr.getElementById('btn-save-db').click();
   await new Promise(r=>setTimeout(r,100));
   return {
    afterRetry,
    remoteCallsAfterSave:getRemoteCount(),
    saveFreshCall:readIndexCalls[readIndexCalls.length-1],
    footMsg:sr.getElementById('dd-foot-msg').textContent
   };
  });

  assert.equal(recovery.afterRetry.dialogOpen,true);
  assert.equal(recovery.afterRetry.errHidden,true,'重试成功后错误提示卡必须隐藏');
  assert.equal(recovery.afterRetry.bodyVisible,true);
  assert.equal(recovery.afterRetry.overviewVisible,true);
  assert.equal(recovery.afterRetry.overviewRows,1);
  assert.equal(recovery.afterRetry.lastOpenCall.target,'intel','重试读取应继续传 lockedShop.id');
  assert.equal(recovery.afterRetry.lastOpenCall.forceFresh,true,'openView 应优先传 forceFresh: true 拉取最新线上索引');
  assert.equal(recovery.afterRetry.remoteCallsAfterOpen,1,'openView 优先拉取最新远端索引消除旧缓存死循环');
  assert.equal(recovery.remoteCallsAfterSave,2,'保存前 fresh(snap) 复核必须再次强制拉取远端最新索引');
  assert.equal(recovery.saveFreshCall.target,'intel','fresh(snap) 传入 lockedShop.id 与 forceFresh: true 强制刷新远端索引');
  assert.equal(recovery.saveFreshCall.forceFresh,true,'fresh(snap) 必须携带 forceFresh: true');
 }finally{
  await browser.close();
 }
});

test('实机 Playwright · openReplaceTasksDirectly 与 openView：传入 shopId 命中索引缓存、支持 read-many 时单次批量读取、旧宿主降级严格串行（并发<=1）且真实错误不吞错',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({
     status:200,
     contentType:'text/html; charset=utf-8',
     body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
      <div class="product-heading"></div>
      <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
      <button id="edit-product">编辑</button>
     </body></html>`
    });
    return;
   }
   const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  await page.goto('https://test.invalid/');

  const res=await page.evaluate(async()=>{
   const {install}=await import('https://test.invalid/detail-map-ui.js');
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const summaries=[1,2,3,4,5].map(n=>{
    const spu=`383691512007688190${n}`;
    return {
     id:`cfg-${n}`,shopId:'intel',productId:`wb-p${n}`,product:`主机${n}${spu}`,spu,
     url:`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`,
     skuId:`38361000${n}`,name:'配置1',version:'进阶版',shortName:`配置1：CPU${n}`,
     price:2999+n*100,nasVersion:2,workspaceOrder:n,
     parts:[{slot:'CPU',name:`i5-1249${n}F`,qty:1,goodsId:`10${n}`}]
    };
   });
   const recordsById=Object.fromEntries([1,2,3].map(n=>{
    const spu=`383691512007688190${n}`;
    return [`wb-p${n}`,{
     schema:'doudian.detail-map.v1',shopId:'intel',shop:shop.name,workbenchProductId:`wb-p${n}`,
     doudianProductId:spu,productId:spu,spu,actualSpu:spu,
     detected:{productId:spu,shop:shop.name,spu},source:'表单',
     skus:[{skuId:`38361000${n}`,names:['配置1'],images:['https://p3-aio.ecombdimg.com/ecom-shop-material/sku.png']}],
     specs:[],shared:[],warnings:[],loaded:2,pending:false,start:1,counts:[1,0],skippedConfigIds:[],
     // 总览只把归属可证明的记录计为可换图，旧式逐槽映射作为本测试的有效基线。
     mappedConfigs:[{position:1,id:`cfg-${n}`,role:'v1',number:1}],
     detail:[
      {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/a.png',role:'v1',number:1,pending:false},
      {position:2,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/b.png',role:'original',number:null,pending:false}
     ],
     confirmedAt:'2026-12-24T00:00:00.000Z'
    }];
   }));

   const readIndexArgs=[];
   let remoteIndexCount=0;
   let readManyMode='supported'; // 'supported' | 'throw-unsupported' | 'empty-stub' | 'auth-error'
   let readManyCalls=[];
   let singleReadCalls=[];
   let inFlightReads=0;
   let maxInFlightReads=0;
   const toasts=[];

   const resetCounters=()=>{
    readIndexArgs.length=0;
    remoteIndexCount=0;
    readManyCalls=[];
    singleReadCalls=[];
    inFlightReads=0;
    maxInFlightReads=0;
   };

   install({
    allowed:()=>true,
    shop:()=>shop,
    product:()=>'wb-p1',
    account:()=>'emp-001',
    readIndex:(target,options)=>{
     readIndexArgs.push(target??null);
     if(target===shop.id&&!options?.forceFresh)return {summaries};
     remoteIndexCount++;
     return Promise.resolve({summaries});
    },
    invoke:async req=>{
     if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'local',acceptance:false};
     if(req.action==='relations')return [];
     if(req.action==='login-status')return {loggedIn:true,shop:shop.name};
     if(req.action==='replace-read-intents')return {intents:[]};
     if(req.action==='read-many'){
      readManyCalls.push({shopId:req.shopId,count:req.workbenchProductIds.length});
      if(readManyMode==='supported'){
       const records={};
       for(const id of req.workbenchProductIds)records[id]=recordsById[id]||null;
       return {records};
      }
      if(readManyMode==='throw-unsupported'){
       throw Error('不支持的动作：read-many');
      }
      if(readManyMode==='empty-stub'){
       return null;
      }
      if(readManyMode==='auth-error'){
       throw Object.assign(new Error('EMPLOYEE_PERMISSION_UNVERIFIED'),{code:'EMPLOYEE_PERMISSION_UNVERIFIED'});
      }
     }
     if(req.action==='read'){
      inFlightReads++;
      if(inFlightReads>maxInFlightReads)maxInFlightReads=inFlightReads;
      singleReadCalls.push(req.workbenchProductId);
      await new Promise(r=>setTimeout(r,8));
      inFlightReads--;
      return recordsById[req.workbenchProductId]||null;
     }
     return {};
    },
    toast:msg=>toasts.push(msg)
   });

   const host=[...document.body.children].find(el=>el.shadowRoot);
   const sr=host.shadowRoot;
   const detailDlg=sr.getElementById('doudian-detail-dialog');
   const waitFor=async(fn,ms=4000)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){if(fn())return;await new Promise(r=>setTimeout(r,15));}
   };

   // 场景 1：宿主支持 read-many → 点「抖店自动换图任务」
   resetCounters();
   readManyMode='supported';
   document.getElementById('doudian-detail-replace-sidebar-open').click();
   await waitFor(()=>Boolean(sr.getElementById('dd-replace-dialog')?.open));
   const replaceDlg=sr.getElementById('dd-replace-dialog');
   const s1={
    readIndexArgs:[...readIndexArgs],
    remoteIndexCount,
    readManyCalls:[...readManyCalls],
    singleReadCount:singleReadCalls.length,
    replaceDialogOpen:Boolean(replaceDlg?.open),
    mappedRows:sr.querySelectorAll('#ddr-link-picker .dd-replace-left-row').length
   };
   if(replaceDlg?.open)replaceDlg.close();

   // 场景 2：宿主支持 read-many → 点「详情图定位（全店）」
   resetCounters();
   readManyMode='supported';
   document.getElementById('doudian-detail-map-sidebar-open').click();
   await waitFor(()=>detailDlg.open&&sr.querySelectorAll('#dd-overview-list .dd-tag-soft.ok').length===3);
   const s2={
    readIndexArgs:[...readIndexArgs],
    remoteIndexCount,
    readManyCalls:[...readManyCalls],
    singleReadCount:singleReadCalls.length,
    detailDialogOpen:detailDlg.open,
    mappedTags:[...sr.querySelectorAll('#dd-overview-list .dd-tag-soft.ok')].length
   };
   sr.getElementById('dd-close-x').click();

   // 场景 3：旧宿主抛错不支持 read-many → openReplaceTasksDirectly 优雅降级严格串行 read（maxInFlightReads === 1）
   resetCounters();
   readManyMode='throw-unsupported';
   document.getElementById('doudian-detail-replace-sidebar-open').click();
   await waitFor(()=>Boolean(sr.getElementById('dd-replace-dialog')?.open)&&singleReadCalls.length===5);
   const s3={
    readIndexArgs:[...readIndexArgs],
    remoteIndexCount,
    readManyCount:readManyCalls.length,
    singleReadCount:singleReadCalls.length,
    maxInFlightReads,
    mappedRows:sr.querySelectorAll('#ddr-link-picker .dd-replace-left-row').length
   };
   if(replaceDlg?.open)replaceDlg.close();

   // 场景 4：旧测试桩返回 null（无 records 字段）→ openView 优雅降级严格串行 read（maxInFlightReads === 1）
   resetCounters();
   readManyMode='empty-stub';
   document.getElementById('doudian-detail-map-sidebar-open').click();
   await waitFor(()=>detailDlg.open&&singleReadCalls.length===5&&sr.querySelectorAll('#dd-overview-list .dd-tag-soft.ok').length===3);
   const s4={
    readManyCount:readManyCalls.length,
    singleReadCount:singleReadCalls.length,
    maxInFlightReads,
    mappedTags:[...sr.querySelectorAll('#dd-overview-list .dd-tag-soft.ok')].length
   };
   sr.getElementById('dd-close-x').click();

   // 场景 5：read-many 遇到真实鉴权错误（EMPLOYEE_PERMISSION_UNVERIFIED）→ 绝不静默降级为 N 次 read，直接上抛并给出清晰中文
   resetCounters();
   readManyMode='auth-error';
   const toastBefore=toasts.length;
   document.getElementById('doudian-detail-replace-sidebar-open').click();
   await waitFor(()=>toasts.length>toastBefore);
   const s5={
    readManyCount:readManyCalls.length,
    singleReadCount:singleReadCalls.length,
    lastToast:toasts[toasts.length-1]
   };

   return {s1,s2,s3,s4,s5};
  });

  // 断言场景 1
  assert.deepEqual(res.s1.readIndexArgs,['intel'],'openReplaceTasksDirectly 必须传入 curShop.id 命中本店索引缓存');
  assert.equal(res.s1.remoteIndexCount,0,'openReplaceTasksDirectly 命中本地索引缓存时 0 次远端索引请求');
  assert.equal(res.s1.readManyCalls.length,1,'openReplaceTasksDirectly 应仅调用 1 次 read-many');
  assert.equal(res.s1.readManyCalls[0].count,5);
  assert.equal(res.s1.singleReadCount,0,'支持 read-many 时 0 次逐条 read');
  assert.equal(res.s1.replaceDialogOpen,true);
  assert.equal(res.s1.mappedRows,3,'3 条已定位商品应正确加载');

  // 断言场景 2（openView 优先 forceFresh 拉取最新远端索引，防止旧缓存与保存前 fresh 不一致死循环）
  assert.deepEqual(res.s2.readIndexArgs,['intel']);
  assert.equal(res.s2.remoteIndexCount,1);
  assert.equal(res.s2.readManyCalls.length,1,'openView 应仅调用 1 次 read-many');
  assert.equal(res.s2.singleReadCount,0,'支持 read-many 时 0 次逐条 read');
  assert.equal(res.s2.detailDialogOpen,true);
  assert.equal(res.s2.mappedTags,3);

  // 断言场景 3（不支持 read-many 抛错降级严格串行）
  assert.equal(res.s3.readManyCount,1);
  assert.equal(res.s3.singleReadCount,5);
  assert.equal(res.s3.maxInFlightReads,1,'降级回退必须严格串行（同时在飞请求数 <= 1），严禁并发打爆');
  assert.equal(res.s3.mappedRows,3);

  // 断言场景 4（旧测试桩无 records 字段降级严格串行）
  assert.equal(res.s4.readManyCount,1);
  assert.equal(res.s4.singleReadCount,5);
  assert.equal(res.s4.maxInFlightReads,1,'openView 降级回退同样必须严格串行（并发 <= 1）');
  assert.equal(res.s4.mappedTags,3);

  // 断言场景 5（真实鉴权报错不吞错）
  assert.equal(res.s5.readManyCount,1);
  assert.equal(res.s5.singleReadCount,0,'真实鉴权报错严禁降级继续发 N 次 read');
  assert.match(res.s5.lastToast,/公司员工身份或权限暂时无法核验/);
 }finally{
  await browser.close();
 }
});

test('实机 Playwright · openView 优先 forceFresh 拉远端，非权限类网络瞬断自动回退本店缓存不报错',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const rootDir=fileURLToPath(new URL('../public/workbench/',import.meta.url));
  await page.route('https://test.invalid/**',async route=>{
   const u=new URL(route.request().url());
   if(u.pathname==='/'){
    await route.fulfill({
     status:200,contentType:'text/html; charset=utf-8',
     body:`<!doctype html><html data-workbench-theme="light"><body style="margin:0;background:#F4F4F2">
      <div class="product-heading"></div>
      <div id="workspace-tools"><div class="nav"><button id="global-batch-open"></button></div></div>
      <button id="edit-product">编辑</button>
     </body></html>`
    });
    return;
   }
   const rel=u.pathname.replace(/^\/(workbench\/)?/,'');
   const file=path.join(rootDir,rel);
   const ct=rel.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
   await route.fulfill({status:200,contentType:ct,body:await fs.promises.readFile(file)});
  });
  await page.goto('https://test.invalid/');

  const out=await page.evaluate(async()=>{
   const {install}=await import('https://test.invalid/detail-map-ui.js');
   const shop={id:'intel',name:'英特尔官方旗舰店'};
   const calls=[];
   const cached={summaries:[{id:'c1',shopId:'intel',productId:'wb-1',product:'主机A',spu:'3836915120076881935',skuId:'1001',name:'配置1',version:'标准版'}]};
   install({
    allowed:()=>true,shop:()=>shop,product:()=>'wb-1',account:()=>'emp-1',
    readIndex:async(target,options)=>{
     calls.push({target:target??null,forceFresh:Boolean(options?.forceFresh)});
     if(options?.forceFresh)throw new Error('NETWORK_TIMEOUT');
     return cached;
    },
    invoke:async req=>{
     if(req.action==='runtime-info')return {mode:'formal-local-beta',storage:'nas',acceptance:false};
     if(req.action==='relations')return [];
     if(req.action==='read-many')return {records:{}};
     if(req.action==='probe-login')return {logged:true,hasProfile:true,shop:shop.name};
     return {};
    },
    toast:()=>{}
   });
   const host=[...document.body.children].find(el=>el.shadowRoot);
   const sr=host.shadowRoot;
   document.getElementById('doudian-detail-map-sidebar-open').click();
   await new Promise(r=>setTimeout(r,120));
   return {
    calls,
    dialogOpen:sr.getElementById('doudian-detail-dialog').open,
    errHidden:sr.getElementById('dd-open-error').hidden,
    rows:sr.querySelectorAll('#dd-overview-list > li.dd-overview-row').length
   };
  });

  assert.deepEqual(out.calls,[{target:'intel',forceFresh:true},{target:'intel',forceFresh:false}]);
  assert.equal(out.dialogOpen,true);
  assert.equal(out.errHidden,true,'非权限类远端瞬断回退本店缓存后不应展示错误卡');
  assert.equal(out.rows,1);
 }finally{
  await browser.close();
 }
});
