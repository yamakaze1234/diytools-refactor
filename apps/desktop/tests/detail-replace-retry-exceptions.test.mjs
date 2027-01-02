// 主卡 572：自动换图「一键重试异常」纯函数单测 + 真实无头 Edge Playwright 41 链（9+1+1+30）双开关态与全安全边界隔离验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {products,plan as planDetail} from '../public/workbench/detail-map-model.js';
import {
 buildFrozenLinkPlan,classifySafeBatchRetryLink,collectSafeBatchRetryableLinks,createReplaceJob,
 isLockedReplaceLink,isSafeBatchRetryableLink,LINK_STATES,recordCommitIntent,stableDigest
} from '../public/workbench/detail-replace-model.js';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const WORKBENCH_DIR=path.resolve(__dirname,'../public/workbench');
const CHECKPOINT_DIR=process.env.RETRY_EX_SCREENSHOT_DIR||'D:/AgentWorkspace/checkpoints/572-retry-exceptions-screenshots';
const SHOP_INTEL={id:'intel',name:'英特尔官方旗舰店'};
const BASE_SPU='3797540741002166400';

const MIME_MAP={
 '.html':'text/html; charset=utf-8',
 '.js':'text/javascript; charset=utf-8',
 '.mjs':'text/javascript; charset=utf-8',
 '.css':'text/css; charset=utf-8',
 '.json':'application/json; charset=utf-8',
 '.png':'image/png',
 '.svg':'image/svg+xml'
};

function makeFixtureLink({
 index=1,
 shop=SHOP_INTEL,
 configCount=3,
 selectedIndices=null,
 wantDetail=true,
 wantSku=true,
 status=LINK_STATES.blocked,
 blockers=['实际商品规格数量与已绑定的详情配置图数量不一致，请核对'],
 nasVersion='10'
}={}){
 const pid=`wb-572-${index}`;
 const spu=String(BigInt(BASE_SPU)+BigInt(index));
 const url=`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`;
 const rows=Array.from({length:configCount},(_,i)=>({
  id:`${pid}-c${i+1}`,
  productId:pid,
  shopId:shop.id,
  product:`测试商品#${index}`,
  skuId:`33996296${String(index).padStart(4,'0')}${String(i+1).padStart(2,'0')}`,
  spu,
  productUrl:url,
  version:'进阶版',
  name:`配置${i+1}`,
  shortName:`配置${i+1}：方案${i+1}`,
  nasVersion:typeof nasVersion==='function'?nasVersion(i):nasVersion,
  skuExportMode:'dedicated',
  hiddenModules:[]
 }));
 const [prod]=products(rows,shop);
 const totalImgs=2+configCount+2;
 const rawDetail=Array.from({length:totalImgs},(_,i)=>({
  url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_img_${i+1}.png`
 }));
 const savedRecord={
  schema:'doudian.detail-map.v1',
  version:'100',
  shopId:shop.id,
  shop:shop.name,
  workbenchProductId:pid,
  productId:spu,
  doudianProductId:spu,
  spu,
  actualSpu:spu,
  detected:{shop:shop.name,productId:spu,spu},
  start:3,
  counts:[configCount,0],
  skippedConfigIds:[],
  loaded:totalImgs,
  pending:false,
  specs:[],
  shared:[],
  warnings:[],
  differences:[],
  confirmedAt:'2026-12-28T01:00:00.000Z',
  updatedAt:'2026-12-28T01:00:00.000Z',
  reviewedDifferences:true,
  skus:rows.map((r,i)=>({
   skuId:r.skuId,
   name:r.name,
   names:[r.name],
   images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`],
   img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`
  })),
  bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
  detail:planDetail(rawDetail,3,[configCount,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
 };
 const candidate=selectedIndices
  ? {shopId:shop.id,workbenchProductId:pid,allConfigs:false,configIds:selectedIndices.map(i=>rows[i].id)}
  : {shopId:shop.id,workbenchProductId:pid,allConfigs:true,configIds:[]};
 const plan=buildFrozenLinkPlan({
  product:prod,
  fullConfigs:rows,
  savedRecord,
  candidate,
  wantDetail,
  wantSku
 });
 const job=createReplaceJob({
  shopId:shop.id,
  shop:shop.name,
  mode:'phase2-grayscale',
  plans:[plan],
  wantDetail,
  wantSku
 });
 const link=job.links[0];
 link.status=status;
 link.blockers=[...(blockers||[])];
 return {rows,prod,savedRecord,plan,job,link};
}

test('单元 ① · isSafeBatchRetryableLink 完整覆盖安全纳入与全部严格排除边界（含 56719184 原版本校验对齐）',()=>{
 // 1. 允许纳入的写前安全阻断（旧版读取器规格数量/规格区/可见行预检与临时环境阻断）
 const allowedBlockers=[
  '实际商品规格数量与已绑定的详情配置图数量不一致，请核对',
  '商品规格数量与已绑定的详情配置图数量不一致，请核对',
  '商品规格数量或目标与整链已绑定详情图顺序不符，已阻断',
  '规格区未完整就绪，请稍后重试',
  '规格行可见行数量与表单不一致，已拦截',
  '第 3 行规格值、顺序或图片不一致，已阻断',
  '规格组名称重复、行数、顺序或 DOM 规格图键与表单不一致，已阻断',
  '未找到可见规格容器 skuValue-配置',
  'DOM 规格容器存在空或重复 ID：skuValue-配置',
  '未读到带图规格组，请核对抖店 SKU 图开关及图片，本次换图已阻止',
  '无法确定唯一实际商品规格组，请核对',
  '编辑页表单尚未就绪（form.getAllChildren 不可用），已跳过保护，请稍后重试',
  '编辑页表单校验状态不可读，已拦截（缺少可读状态）',
  '页面数据尚未稳定，已跳过保护，请稍后重试',
  '页面详情图数据不一致，已拦截',
  '详情图第 3 张数据异常或地址缺失，已拦截',
  '详情图第 3 张缺少唯一 $instance-id$，已阻断',
  '等待预检超时，请稍后重试',
  '任务已暂停或账号、权限已变化，未开始换图'
 ];
 for(const reason of allowedBlockers){
  const {job,link}=makeFixtureLink({blockers:[reason]});
  assert.equal(isSafeBatchRetryableLink(link,job),true,`安全写前阻断应纳入批量重试：${reason}`);
 }
 // 双图、仅配置图、仅 SKU 图、局部选区与多条安全阻断叠加均应纳入
 assert.equal(isSafeBatchRetryableLink(makeFixtureLink({wantDetail:true,wantSku:false}).link),true);
 assert.equal(isSafeBatchRetryableLink(makeFixtureLink({wantDetail:false,wantSku:true}).link),true);
 assert.equal(isSafeBatchRetryableLink(makeFixtureLink({selectedIndices:[0,2]}).link),true);
 assert.equal(isSafeBatchRetryableLink(makeFixtureLink({
  blockers:['页面数据尚未稳定，已跳过保护，请稍后重试','实际商品规格数量与已绑定的详情配置图数量不一致，请核对']
 }).link),true);

 // 2. 必须严格排除：终态、排队中、进行中与写后态
 const excludedStatuses=[
  LINK_STATES.committed,
  LINK_STATES.manualDone,
  'already_up_to_date',
  LINK_STATES.queued,
  LINK_STATES.preflight,
  LINK_STATES.replacing,
  LINK_STATES.readyForTakeover,
  LINK_STATES.submittedPendingVerify,
  LINK_STATES.partialKinds,
  LINK_STATES.underReview,
  LINK_STATES.rejected,
  LINK_STATES.unknownOutcome,
  LINK_STATES.reconcileOnly,
  LINK_STATES.failed
 ];
 for(const st of excludedStatuses){
  const {job,link}=makeFixtureLink({status:st});
  assert.equal(isSafeBatchRetryableLink(link,job),false,`状态 ${st} 绝不可纳入批量重试`);
 }

 // 3. 必须严格排除：写后与防重风险字段（即使状态仍为 blocked）
 {
  const {link:withIntent}=makeFixtureLink();
  const intented=recordCommitIntent({...withIntent,status:LINK_STATES.queued},{
   operationId:'op-intent-1',
   beforeDetailKeys:withIntent.frozenBasis.recordDetailKeys,
   afterDetailKeys:withIntent.frozenBasis.recordDetailKeys,
   detailReplaced:[{position:3,newUrl:'https://p3-aio.ecombdimg.com/ecom-shop-material/new.png'}],
   skuReplaced:[]
  });
  intented.status=LINK_STATES.blocked;
  intented.blockers=['实际商品规格数量与已绑定的详情配置图数量不一致，请核对'];
  assert.equal(isSafeBatchRetryableLink(intented),false,'持有 commitIntent 绝不可纳入批量重试');

  for(const mutate of [
   l=>{l.receipt={alreadyUpToDate:true};},
   l=>{l.receipt={status:'submitted_by_user'};},
   l=>{l.detailDone=true;},
   l=>{l.skuDone=true;},
   l=>{l.salesReadyForManualSync=true;},
   l=>{l.manualDoneAt=Date.now();},
   l=>{l.manualDoneForSkipped=true;},
   l=>{l.clearIntentWarning='清理防重失败';},
   l=>{l.lastReconcileOutcome='not_applied';},
   l=>{l.outcome='submitted_by_user';},
   l=>{l.outcome='closed_by_user';},
   l=>{l.inPlaceRefreshCandidate={drift:{canInPlaceRefresh:true}};},
   l=>{l.liveDriftSnapshot={source:'preflight',liveDetailItems:[]};}
  ]){
   const {job,link}=makeFixtureLink();
   mutate(link);
   assert.equal(isSafeBatchRetryableLink(link,job),false,'写后/锁态/重定位漂移字段必须严格排除');
  }
  assert.equal(isLockedReplaceLink({status:LINK_STATES.unknownOutcome}),true);
  assert.equal(isLockedReplaceLink({status:LINK_STATES.blocked,commitIntent:null}),false);
 }

 // 4. 必须严格排除：缺原配置版本（与 56719184 verifyRelocationVersions 同口径）、缺冻结摘要/选区/目标
 for(const badVer of ['','0','-1','abc',null,undefined]){
  const {job,link}=makeFixtureLink({nasVersion:()=>badVer});
  const res=classifySafeBatchRetryLink(link,job);
  assert.equal(res.retryable,false,`缺失或非法原 nasVersion(${String(badVer)}) 必须严格排除`);
  assert.equal(res.reason,'missing_or_invalid_nas_version');
 }
 {
  const {job,link}=makeFixtureLink();
  link.frozenDigest='tampered-digest';
  assert.equal(isSafeBatchRetryableLink(link,job),false,'frozenDigest 失配必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.frozenBasis=null;
  assert.equal(isSafeBatchRetryableLink(link,job),false,'缺少 frozenBasis 必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.recordVersion='';
  assert.equal(isSafeBatchRetryableLink(link,job),false,'缺少 recordVersion 必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.requestedConfigIds=[];
  assert.equal(isSafeBatchRetryableLink(link,job),false,'缺少有效选区 requestedConfigIds 必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.targets=[];
  assert.equal(isSafeBatchRetryableLink(link,job),false,'缺少有效目标 targets 必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.targets[0].nasVersion='999';
  assert.equal(isSafeBatchRetryableLink(link,job),false,'目标 nasVersion 与 configOrder 不一致必须排除');
 }
 {
  const {job,link}=makeFixtureLink({blockers:[]});
  assert.equal(isSafeBatchRetryableLink(link,job),false,'缺少明确阻断原因的 blocked 行必须排除');
 }
 {
  const {job,link}=makeFixtureLink();
  link.doudianProductId='';
  assert.equal(isSafeBatchRetryableLink(link,job),false,'未定位链接必须排除');
 }
 {
  const {link}=makeFixtureLink();
  assert.equal(isSafeBatchRetryableLink(link,{shopId:'gigabyte',mode:'phase2-grayscale'}),false,'跨店链接必须排除');
 }

 // 5. 必须严格排除：配置版本变化、草稿、重定位、归属冲突、硬阻断与混合/未知阻断文案
 const excludedBlockers=[
  '[before-render] 工作台配置快照已变化（配置版本），请核对后重新关联图片或生成任务',
  '[before-first-write] 工作台配置快照已变化（加购方案），请核对后重新关联图片或生成任务',
  '[before-render] 检测到未保存本机草稿，已停止执行',
  '该链接存在未保存本机草稿，请先保存后再创建换图任务',
  '页面详情描述存在未保存草稿改动或不可读，禁止叠加自动换图',
  '编辑页打开时已有未保存修改字段，禁止叠加自动换图',
  '配置「配置1」在导出后已被修改或无法读取，请重新导出',
  '原任务缺少完整配置版本，请核对后按原选区重新生成任务',
  '详情图总数已变更（原 16 张，现 17 张），请去「详情图定位」重新定位',
  '详情图第 3 张与本地定位不一致（图序已变动），请先重新定位',
  '非配置图位置已变更（第 1 张（头图）），已拦截；请去「详情图定位」重新定位',
  '尚未完成详情图定位，请导出图片后人工替换，或先去「详情图定位」补全定位',
  '缺少完整详情图归属，请重新核对定位',
  '换图目标与整链已绑定详情图顺序不符',
  '定位槽位校验失败：第 3 张缺少配置 ID，请手工重新定位',
  '旧定位缺少 2 套配置的 SKU 对应记录，请先重新定位',
  '目标链缺少工作台预期 SKU 3399629627264501，可能已翻新或主备错绑',
  '上次执行中断，请核实后再处理',
  '换前检查回执存在写入迹象，请先核验发布状态',
  '页面处于高级装修画布，首期仅支持普通视图',
  '抖店未开启规格图，已保留原换图范围',
  '抖店未开启 SKU 图，可更新详情图定位',
  '未开启或未能确定唯一带图规格组，请核对',
  '检测到 2 个带图规格组（须严格为 1）',
  '规格「配置1」已被活动锁定，暂无法替换规格图',
  '规格「配置1」的规格图已被活动/平台锁定，无法替换',
  '多规格共用图跳过：实际规格值存在共用、缺项或歧义',
  '规格值存在共用、缺失或多组歧义，请核对',
  '抖店详情图已满 50/50 张，请先删除 1 张多余图片后再试',
  '所选配置均未绑定独立详情图或已设固定保护，已保护跳过，无需自动替换详情图',
  '该商品详情页包含文字或装修模块（非纯图片），已跳过',
  '详情图编辑区处于禁用状态',
  '详情图专属上传控件缺失或已禁用',
  '店铺不符：预期「英特尔官方旗舰店」，页面为「技嘉旗舰店」',
  '编辑页打开时已有表单校验错误，已阻断',
  '完全未知的第三方阻断文案'
 ];
 for(const reason of excludedBlockers){
  const {job,link}=makeFixtureLink({blockers:[reason]});
  assert.equal(isSafeBatchRetryableLink(link,job),false,`不可重试阻断必须严格排除：${reason}`);
 }
 // 混合阻断：含 1 条安全原因 + 1 条配置版本变化，整行必须排除
 {
  const {job,link}=makeFixtureLink({
   blockers:[
    '实际商品规格数量与已绑定的详情配置图数量不一致，请核对',
    '[before-render] 工作台配置快照已变化（配置版本），请核对后重新关联图片或生成任务'
   ]
  });
  assert.equal(isSafeBatchRetryableLink(link,job),false,'混入版本变化原因的阻断行绝不可纳入');
 }

 // 6. 精确验证 41 链（9 安全阻断 + 1 配置版本变化 + 1 已发布 + 30 待换）+ 额外 1 条缺原 nasVersion 异常行统计
 {
  const links=[];
  for(let i=1;i<=9;i++)links.push(makeFixtureLink({index:i,status:LINK_STATES.blocked}).link);
  links.push(makeFixtureLink({
   index:10,
   status:LINK_STATES.blocked,
   blockers:['[before-render] 工作台配置快照已变化（配置版本），请核对后重新关联图片或生成任务']
  }).link);
  links.push(makeFixtureLink({index:11,status:LINK_STATES.committed,blockers:[]}).link);
  for(let i=12;i<=41;i++)links.push(makeFixtureLink({index:i,status:LINK_STATES.queued,blockers:[]}).link);
  const job41={shopId:SHOP_INTEL.id,mode:'phase2-grayscale',links};
  const safe41=collectSafeBatchRetryableLinks(job41);
  assert.equal(safe41.length,9,'41 链中必须精确识别 9 条可安全重试异常');
  assert.deepEqual(safe41.map(x=>x.index),[0,1,2,3,4,5,6,7,8]);

  // 额外加入 1 条缺少原 nasVersion 的旧任务规格预检异常行，依然严格只认 9 条
  const missingVerLink=makeFixtureLink({index:42,status:LINK_STATES.blocked,nasVersion:''}).link;
  const safe42=collectSafeBatchRetryableLinks({...job41,links:[...links,missingVerLink]});
  assert.equal(safe42.length,9,'缺原 nasVersion 的旧任务异常行必须严格排除，不得计入动态数量');
 }
});

function startStaticServer(){
 return new Promise(resolve=>{
  const server=http.createServer((req,res)=>{
   const urlPath=decodeURIComponent((req.url||'/').split('?')[0]);
   if(urlPath==='/test-572.html'){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="zh-CN" data-workbench-theme="light"><head><meta charset="utf-8"><title>主卡 572 · 一键重试异常隔离验收</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;height:100%;font:13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;background:#F4F4F2;color:#161616}
html[data-workbench-theme="dark"],html[data-workbench-theme="dark"] body{background:#161616;color:#EDEDED}
#toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);padding:8px 14px;border-radius:8px;background:#161616;color:#FFFFFF;font-size:12px;z-index:9999;max-width:90vw}
#toast[hidden]{display:none}
</style></head><body><div id="mount-host"></div><div id="toast" hidden></div></body></html>`);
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

async function installTestPage(page,baseUrl){
 await page.goto(`${baseUrl}/test-572.html`,{waitUntil:'domcontentloaded'});
 // 在真实浏览器内安装离线的完整工作台控制器（挂载真实 detail-map.css 到 ShadowRoot）
 await page.evaluate(async()=>{
   const {products,plan:planDetail}=await import('/workbench/detail-map-model.js');
   const {
    buildFrozenLinkPlan,createReplaceJob,LINK_STATES,replaceImageKey,TASK_SOURCES
   }=await import('/workbench/detail-replace-model.js');
   const {createMemoryReplaceStore,createReplaceStore}=await import('/workbench/detail-replace-store.js');
   const {createReplaceTaskController}=await import('/workbench/detail-replace-ui.js');

   const mountHost=document.getElementById('mount-host');
   const shadow=mountHost.attachShadow({mode:'open'});
   const cssLink=document.createElement('link');
   cssLink.rel='stylesheet';
   cssLink.href='/workbench/detail-map.css';
   await new Promise((resolve,reject)=>{
    cssLink.onload=resolve;
    cssLink.onerror=reject;
    shadow.append(cssLink);
   });
   mountHost.dataset.workbenchTheme='light';

   const SHOPS={
    intel:{id:'intel',name:'英特尔官方旗舰店'},
    gigabyte:{id:'gigabyte',name:'技嘉旗舰店'}
   };

   window.__setTheme=theme=>{
    document.documentElement.dataset.workbenchTheme=theme;
    document.documentElement.classList.toggle('dark',theme==='dark');
    mountHost.dataset.workbenchTheme=theme;
   };

   window.__auditUi=()=>({
    ...(()=>{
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
     const dlg=shadow.getElementById('dd-replace-dialog');
     const bar=dlg.querySelector('.dd-replace-bar');
     const actions=dlg.querySelector('.dd-replace-actions');
     const exportBtn=dlg.querySelector('#ddr-export-manual-all');
     const retryBtn=dlg.querySelector('#ddr-retry-exceptions');
     const runBtn=dlg.querySelector('#ddr-run');
     const targets=[
      ['exportBtn',exportBtn],
      ['retryExceptionsBtn',retryBtn],
      ['runBtn',runBtn]
     ].filter(([,el])=>el&&!el.hidden);
     const contrasts=targets.map(([name,el])=>({
      name,
      ratio:Number(ratio(parseColor(getComputedStyle(el).color),effectiveBg(el)).toFixed(2))
     }));
     const dlgRect=dlg.getBoundingClientRect();
     const retryRect=retryBtn&&!retryBtn.hidden?retryBtn.getBoundingClientRect():null;
     const exportRect=exportBtn&&!exportBtn.hidden?exportBtn.getBoundingClientRect():null;
     return {
      contrasts,
      minContrast:contrasts.length?Math.min(...contrasts.map(c=>c.ratio)):0,
      dlgOverflow:Math.max(0,dlg.scrollWidth-dlg.clientWidth),
      barOverflow:Math.max(0,bar.scrollWidth-bar.clientWidth),
      actionsOverflow:Math.max(0,actions.scrollWidth-actions.clientWidth),
      retryInsideDlg:retryRect?retryRect.left>=dlgRect.left-1&&retryRect.right<=dlgRect.right+1:true,
      exportInsideDlg:exportRect?exportRect.left>=dlgRect.left-1&&exportRect.right<=dlgRect.right+1:true,
      retryText:retryBtn?.textContent||'',
      retryHidden:Boolean(retryBtn?.hidden),
      retryDisabled:Boolean(retryBtn?.disabled),
      retryRect:retryRect?{left:Math.round(retryRect.left),top:Math.round(retryRect.top),width:Math.round(retryRect.width),height:Math.round(retryRect.height)}:null,
      pauseHidden:Boolean(dlg.querySelector('#ddr-pause')?.hidden),
      pauseRect:(()=>{
       const p=dlg.querySelector('#ddr-pause');
       if(!p||p.hidden)return null;
       const r=p.getBoundingClientRect();
       return {left:Math.round(r.left),top:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)};
      })(),
      exportText:exportBtn?.textContent||'',
      runText:runBtn?.textContent||''
     };
    })()
   });

   function build41Scenario({shop=SHOPS.intel,jobId='job-572-main',includeMissingNasVerLink=false}={}){
    const safeMessages=[
     '实际商品规格数量与已绑定的详情配置图数量不一致，请核对',
     '实际商品规格数量与已绑定的详情配置图数量不一致，请核对',
     '规格区未完整就绪，请稍后重试',
     '第 2 行规格值、顺序或图片不一致，已阻断',
     '商品规格数量与已绑定的详情配置图数量不一致，请核对',
     '未找到可见规格容器 skuValue-配置',
     '规格组名称重复、行数、顺序或 DOM 规格图键与表单不一致，已阻断',
     '编辑页表单尚未就绪（form.getAllChildren 不可用），已跳过保护，请稍后重试',
     '实际商品规格数量与已绑定的详情配置图数量不一致，请核对'
    ];
    const allConfigs=[];
    const productList=[];
    const records=new Map();
    const plans=[];
    const totalLinks=includeMissingNasVerLink?42:41;

    for(let n=1;n<=totalLinks;n++){
     const pid=`wb-572-${String(n).padStart(2,'0')}`;
     const spu=String(3797540741002166400n+BigInt(n));
     const isPartialSafe=n===2;
     const isDetailOnlySafe=n===3;
     const isMissingNas=includeMissingNasVerLink&&n===42;
     const cfgCount=isPartialSafe?4:2;
     const namePrefix=n<=9
      ? `规格拦截商品#${n}`
      : n===10
       ? '版本变化商品#10'
       : n===11
        ? '已发布商品#11'
        : n<=41
         ? `待换队列商品#${n}`
         : '缺原版本旧任务商品#42';
     const rows=Array.from({length:cfgCount},(_,i)=>({
      id:`${pid}-c${i+1}`,
      productId:pid,
      shopId:shop.id,
      product:namePrefix,
      skuId:`33996296${String(n).padStart(4,'0')}${String(i+1).padStart(2,'0')}`,
      spu,
      productUrl:`https://fxg.jinritemai.com/ffa/g/create?product_id=${spu}`,
      version:'进阶版',
      name:`配置${i+1}`,
      shortName:`配置${i+1}：主机${n}-${i+1}`,
      nasVersion:isMissingNas?'':'12',
      skuExportMode:'dedicated',
      hiddenModules:[]
     }));
     allConfigs.push(...rows);
     const [prod]=products(rows,shop);
     const totalImgs=2+cfgCount+2;
     const rawDetail=Array.from({length:totalImgs},(_,i)=>({
      url:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_img_${i+1}.png`
     }));
     const rec={
      schema:'doudian.detail-map.v1',
      version:'100',
      shopId:shop.id,
      shop:shop.name,
      workbenchProductId:pid,
      productId:spu,
      doudianProductId:spu,
      spu,
      actualSpu:spu,
      detected:{shop:shop.name,productId:spu,spu},
      start:3,
      counts:[cfgCount,0],
      skippedConfigIds:[],
      loaded:totalImgs,
      pending:false,
      specs:[],
      shared:[],
      warnings:[],
      differences:[],
      confirmedAt:'2026-12-28T01:00:00.000Z',
      updatedAt:'2026-12-28T01:00:00.000Z',
      reviewedDifferences:true,
      skus:rows.map((r,i)=>({
       skuId:r.skuId,
       name:r.name,
       names:[r.name],
       images:[`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`],
       img:`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_sku_${i+1}.png`
      })),
      bindingConfigs:rows.map(({id,skuId})=>({id,skuId})),
      detail:planDetail(rawDetail,3,[cfgCount,0]).map(r=>({...r,configId:r.number?rows[r.number-1].id:null}))
     };
     prod.record=rec;
     productList.push(prod);
     records.set(pid,rec);
     const cand=isPartialSafe
      ? {shopId:shop.id,workbenchProductId:pid,allConfigs:false,configIds:[rows[0].id,rows[2].id]}
      : {shopId:shop.id,workbenchProductId:pid,allConfigs:true,configIds:[]};
     plans.push(buildFrozenLinkPlan({
      product:prod,
      fullConfigs:rows,
      savedRecord:rec,
      candidate:cand,
      wantDetail:true,
      wantSku:!isDetailOnlySafe
     }));
    }

    const job=createReplaceJob({
     shopId:shop.id,
     shop:shop.name,
     mode:'phase2-grayscale',
     source:TASK_SOURCES.batchParts,
     title:'库存批量换件 · 41 链验收任务',
     jobId,
     plans,
     wantDetail:true,
     wantSku:true
    });
    // 精确构造 9 安全阻断 + 1 配置版本变化阻断 + 1 已发布 + 30 待换（+ 可选第 42 条缺原 nasVersion 异常）
    for(let i=0;i<9;i++){
     job.links[i].status=LINK_STATES.blocked;
     job.links[i].blockers=[safeMessages[i]];
    }
    job.links[9].status=LINK_STATES.blocked;
    job.links[9].blockers=['[before-render] 工作台配置快照已变化（配置版本），请核对后重新关联图片或生成任务'];
    job.links[10].status=LINK_STATES.committed;
    job.links[10].detailDone=true;
    job.links[10].skuDone=true;
    job.links[10].receipt={verifiedAt:Date.now()-60000,mode:'phase2-grayscale',replacedDetailCount:2,replacedSkuCount:2};
    for(let i=11;i<41;i++){
     job.links[i].status=LINK_STATES.queued;
     job.links[i].blockers=[];
    }
    if(includeMissingNasVerLink){
     job.links[41].status=LINK_STATES.blocked;
     job.links[41].blockers=['实际商品规格数量与已绑定的详情配置图数量不一致，请核对'];
    }
    return {allConfigs,productList,records,job};
   }

   window.__build41Scenario=build41Scenario;
   window.__resetIndexedDb=shopId=>new Promise((resolve,reject)=>{
    const req=indexedDB.open('diy-doudian-replace-v1:'+shopId,1);
    req.onupgradeneeded=()=>{
     const db=req.result;
     if(!db.objectStoreNames.contains('jobs'))db.createObjectStore('jobs');
     if(!db.objectStoreNames.contains('candidates'))db.createObjectStore('candidates');
    };
    req.onsuccess=()=>{
     const db=req.result;
     const tx=db.transaction(['jobs','candidates'],'readwrite');
     tx.objectStore('jobs').clear();
     tx.objectStore('candidates').clear();
     tx.oncomplete=()=>{db.close();resolve(true);};
     tx.onerror=()=>{db.close();reject(tx.error);};
    };
    req.onerror=()=>reject(req.error);
   });
   window.__createRealStore=shopId=>createReplaceStore(shopId);

   window.__createHarness=async({
    includeMissingNasVerLink=false,
    gateFirstTakeover=false,
    gateFirstRender=false,
    onTakeoverHook=null,
    onRenderHook=null,
    onReadIntents=null,
    wrapStore=null,
    useIndexedDb=false,
    seedJob=true,
    jobId='job-572-main',
    openJobId=null,
    extraJobs=[]
   }={})=>{
    // 清理上一轮场景残留的弹窗节点，确保每次场景独立干净
    for(const oldDlg of shadow.querySelectorAll('dialog'))oldDlg.remove();
    const sc=build41Scenario({includeMissingNasVerLink,jobId});
    const stores=new Map();
    const getStoreForTest=sid=>{
     if(!stores.has(sid)){
      const baseStore=useIndexedDb?createReplaceStore(sid):createMemoryReplaceStore(sid);
      stores.set(sid,typeof wrapStore==='function'?wrapStore(baseStore,sid):baseStore);
     }
     return stores.get(sid);
    };
    const rawSeedStore=useIndexedDb?createReplaceStore('intel'):getStoreForTest('intel');
    if(seedJob)await rawSeedStore.saveJob(sc.job);
    for(const ej of extraJobs){
     const seedSt=useIndexedDb?createReplaceStore(ej.shopId||'intel'):getStoreForTest(ej.shopId||'intel');
     await seedSt.saveJob(ej);
    }

    let curShop=SHOPS.intel;
    let curAccount='tester-a';
    let isAllowed=true;
    let dirtyIds=[];
    const toasts=[];
    const renderCalls=[];
    const stageCalls=[];
    const cleanupCalls=[];
    const takeoverCalls=[];
    const manualExportCalls=[];
    const onlineAfterByPid=new Map();
    let inFlightCount=0;
    let maxConcurrent=0;
    const pendingResolvers=new Map();
    const pendingRenderResolvers=new Map();
    const waitTakeoverStart=pid=>new Promise(resolve=>{
     const tick=()=>{
      if(pendingResolvers.has(pid))return resolve(true);
      setTimeout(tick,15);
     };
     tick();
    });
    const resolveTakeover=(pid,override=null)=>{
     const fn=pendingResolvers.get(pid);
     if(!fn)return false;
     pendingResolvers.delete(pid);
     fn(override);
     return true;
    };
    const waitRenderStart=pid=>new Promise(resolve=>{
     const tick=()=>{
      if(pendingRenderResolvers.has(pid))return resolve(true);
      setTimeout(tick,15);
     };
     tick();
    });
    const resolveRender=pid=>{
     const fn=pendingRenderResolvers.get(pid);
     if(!fn)return false;
     pendingRenderResolvers.delete(pid);
     fn(true);
     return true;
    };

    const prodById=new Map(sc.productList.map(p=>[p.workbenchProductId,p]));
    const toast=msg=>{
     toasts.push(String(msg));
     const t=document.getElementById('toast');
     if(t){t.textContent=String(msg);t.hidden=false;}
    };

    let readIntentsCount=0;
    const invoke=async req=>{
     if(req.action==='replace-read-intents'){
      readIntentsCount++;
      if(typeof onReadIntents==='function')return await onReadIntents(req,readIntentsCount);
      return {intents:[]};
     }
     if(req.action==='replace-clear-intent')return {ok:true};
     if(req.action==='replace-cleanup-staging'){
      cleanupCalls.push({shopId:req.shopId,jobId:req.jobId});
      return {ok:true};
     }
     if(req.action==='replace-stage-asset'){
      stageCalls.push({pid:req.workbenchProductId,fileName:req.fileName});
      return {ok:true,fileName:req.fileName,sha256:req.sha256};
     }
     if(req.action==='replace-takeover'){
      inFlightCount++;
      maxConcurrent=Math.max(maxConcurrent,inFlightCount);
      const entry={
       pid:req.workbenchProductId,
       doudianProductId:req.doudianProductId,
       autoPublish:req.autoPublish,
       detailCount:(req.detailOps||[]).length,
       skuCount:(req.skuOps||[]).length,
       detailPositions:(req.detailOps||[]).map(o=>o.position),
       skuConfigIds:(req.skuOps||[]).map(o=>o.configId),
       frozenDigest:req.frozenDigest,
       recordVersion:req.recordVersion
      };
      takeoverCalls.push(entry);
      const rec=sc.records.get(req.workbenchProductId);
      const beforeKeys=rec.detail.map(d=>replaceImageKey(d.url));
      const afterUrls=rec.detail.map(d=>d.url);
      const detailReplaced=(req.detailOps||[]).map(op=>{
       const newUrl=`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_new_${op.position}_${takeoverCalls.length}.png`;
       afterUrls[op.position-1]=newUrl;
       return {position:op.position,oldKey:beforeKeys[op.position-1],newKey:replaceImageKey(newUrl),newUrl};
      });
      const prodCfgs=sc.allConfigs.filter(c=>c.productId===req.workbenchProductId);
      const actualSkus=prodCfgs.map(c=>c.skuId);
      const skuReplaced=(req.skuOps||[]).map(op=>{
       const sid=actualSkus[op.specIndex];
       return {
        skuId:sid,
        specValueId:`val-${sid}`,
        specValueName:op.name,
        oldImgKey:replaceImageKey(`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_${op.specIndex+1}.png`),
        newImgKey:replaceImageKey(`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_new_${sid}.png`)
       };
      });
      const afterKeys=afterUrls.map(u=>replaceImageKey(u));
      const defaultRes={
       status:'submitted_by_user',
       exposedToUser:true,
       beforeDetailKeys:beforeKeys,
       afterDetailKeys:afterKeys,
       detailReplaced,
       skuReplaced,
       expectedSkuIds:actualSkus,
       expectedSkus:actualSkus.map(sid=>({skuId:sid,specDetailIds:[`val-${sid}`]}))
      };
      onlineAfterByPid.set(req.workbenchProductId,{afterUrls,skuReplaced,expectedSkuIds:actualSkus});
      try{
       if(typeof onTakeoverHook==='function'){
        const hookRes=await onTakeoverHook(req,{sc,stores,getMemStore:getStoreForTest,ctrl,defaultRes});
        if(hookRes)return hookRes;
       }
       if(gateFirstTakeover&&takeoverCalls.length===1){
        return await new Promise(resolve=>{
         pendingResolvers.set(req.workbenchProductId,override=>resolve(override||defaultRes));
        });
       }
       await new Promise(r=>setTimeout(r,8));
       return defaultRes;
      }finally{
       inFlightCount--;
      }
     }
     if(req.action==='replace-reconcile'){
      const rec=sc.records.get(req.workbenchProductId);
      const snap=onlineAfterByPid.get(req.workbenchProductId);
      const urls=snap?snap.afterUrls:rec.detail.map(d=>d.url);
      const detailItems=urls.map((url,i)=>({index:i,instanceId:`$instance-id$${i+1}`,url,key:replaceImageKey(url),sourceConflict:false}));
      const keys=detailItems.map(d=>d.key);
      const specValues=(snap?.expectedSkuIds||[]).map((sid,i)=>{
       const rep=snap.skuReplaced.find(r=>r.skuId===sid);
       const url=rep?rep.newImgKey:`https://p3-aio.ecombdimg.com/ecom-shop-material/${req.workbenchProductId}_sku_${i+1}.png`;
       return {id:`val-${sid}`,name:`配置${i+1}`,hasImg:true,imgUrl:url,imgKey:replaceImageKey(url),referencedSkuIds:[sid],referencedSkuCount:1};
      });
      const skus=(snap?.expectedSkuIds||[]).map(sid=>({skuId:sid,specDetailIds:[`val-${sid}`]}));
      return {
       ready:true,stage:'post-submit',shop:curShop.name,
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

    const ctrl=createReplaceTaskController({
     mountRoot:shadow,
     shop:()=>curShop,
     account:()=>curAccount,
     allowed:()=>isAllowed,
     readFullConfigs:()=>sc.allConfigs.filter(c=>c.shopId===curShop.id),
     readDirtyDraftIds:()=>dirtyIds,
     readRelocationIndex:async()=>prodById,
     readLiveSnapshot:async link=>{
      const prod=prodById.get(link.workbenchProductId);
      const rec=sc.records.get(link.workbenchProductId);
      const cfgs=sc.allConfigs.filter(c=>c.shopId===link.shopId&&c.productId===link.workbenchProductId);
      const rebuilt=buildFrozenLinkPlan({
       product:prod,
       fullConfigs:cfgs,
       savedRecord:rec,
       candidate:{shopId:link.shopId,workbenchProductId:link.workbenchProductId,allConfigs:false,configIds:[...(link.requestedConfigIds||[])]},
       wantDetail:link.wantDetail,
       wantSku:link.wantSku
      });
      const hasDirty=cfgs.some(c=>dirtyIds.includes(c.id));
      return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:hasDirty,fullConfigs:cfgs};
     },
     readSavedRecord:async link=>structuredClone(sc.records.get(link.workbenchProductId)||null),
     saveDetailMapRecord:async(link,nextRecord)=>{
      const copy=structuredClone(nextRecord);
      sc.records.set(link.workbenchProductId,copy);
      const p=prodById.get(link.workbenchProductId);
      if(p)p.record=copy;
      return copy;
     },
     renderReplaceAssets:async({workbenchProductId,targets})=>{
      renderCalls.push({pid:workbenchProductId,targets:targets.map(t=>({id:t.configId,d:t.wantDetail,s:t.wantSku}))});
      if(typeof onRenderHook==='function'){
       await onRenderHook({workbenchProductId,targets,sc,getStore:getStoreForTest,ctrl});
      }
      if(gateFirstRender&&renderCalls.length===1){
       await new Promise(resolve=>{
        pendingRenderResolvers.set(workbenchProductId,resolve);
       });
      }
      const m=new Map();
      const sha='a'.repeat(64);
      const b64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      for(const t of targets){
       if(t.wantDetail)m.set('detail:'+t.configId,{kind:'detail',width:1000,height:1396,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`d_${t.position}.png`});
       if(t.wantSku)m.set('sku:'+t.configId,{kind:'sku',width:1400,height:1400,bytes:1024,mime:'image/png',sha256:sha,base64:b64,fileName:`s_${t.position}.png`});
      }
      return m;
     },
     exportManualImages:async({items})=>{
      manualExportCalls.push(items.map(it=>it.workbenchProductId));
      return {exportedLinks:items.length,exportedConfigs:items.reduce((s,x)=>s+x.configIds.length,0),completedLinkIds:items.map(x=>x.workbenchProductId)};
     },
     storeFactory:getStoreForTest,
     invoke,
     toast
    });

    await ctrl.openDialog({
     productsList:sc.productList,
     fullConfigs:sc.allConfigs,
     dirtyDraftIds:[]
    });
    if(openJobId&&ctrl.getCurrentJob()?.jobId!==openJobId){
     const card=shadow.querySelector(`.dd-replace-task-card[data-task-id="${openJobId}"]`);
     if(card)card.click();
    }

    return {
     shadow,sc,ctrl,getMemStore:getStoreForTest,getStore:getStoreForTest,
     setShop:id=>{curShop=SHOPS[id];},
     setAccount:v=>{curAccount=v;},
     setAllowed:v=>{isAllowed=v;},
     setDirtyIds:arr=>{dirtyIds=[...arr];},
     waitTakeoverStart,resolveTakeover,waitRenderStart,resolveRender,
     getStats:()=>({
      toasts:[...toasts],
      renderCalls:[...renderCalls],
      stageCalls:[...stageCalls],
      cleanupCalls:[...cleanupCalls],
      takeoverCalls:[...takeoverCalls],
      manualExportCalls:[...manualExportCalls],
      maxConcurrent,
      job:ctrl.getCurrentJob()
     })
    };
   };
 });
}

test('实机 Playwright（无头 Edge）· 主卡 572 全链路：41 链（9+1+1+30）双开关态、缺 nasVersion 排除、并发双击、暂停、实时复核拦截、单行 CAS、关闭重开/切店/失权与三视口双主题截图',async()=>{
 fs.mkdirSync(CHECKPOINT_DIR,{recursive:true});
 const {server,baseUrl}=await startStaticServer();
 let browser=null;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:880}});
  const page=await context.newPage();
  const pageErrors=[];
  page.on('pageerror',err=>pageErrors.push(String(err?.message||err)));
  await installTestPage(page,baseUrl);

  // ==================== 场景 1：精确 41 链（9+1+1+30）+ 自动发布开关 ON + 三视口双主题截图与对比度审计 ====================
  const s1Init=await page.evaluate(async()=>{
   window.__h1=await window.__createHarness({includeMissingNasVerLink:false});
   return window.__auditUi();
  });
  assert.equal(s1Init.retryHidden,false,'41 链存在 9 条安全可重试异常，按钮必须可见');
  assert.equal(s1Init.retryDisabled,false);
  assert.equal(s1Init.retryText,'一键重试异常（9）','按钮必须精确显示「一键重试异常（9）」');
  assert.equal(s1Init.exportText,'导出本任务异常图（10 条）','导出异常图仍精确显示 10 条（9+1）');

  // 浅色 1440x880、深色 1440x880、窄屏 760x880 截图与对比度/溢出硬校验
  const shotAudits={};
  const captureView=async(name,theme,viewport)=>{
   await page.setViewportSize(viewport);
   await page.evaluate(t=>window.__setTheme(t),theme);
   await page.waitForTimeout(100);
   const audit=await page.evaluate(()=>window.__auditUi());
   await page.screenshot({path:path.join(CHECKPOINT_DIR,`${name}.png`),fullPage:false});
   shotAudits[name]=audit;
   assert.ok(audit.minContrast>=4.5,`${name} 对比度不足：${JSON.stringify(audit.contrasts)}`);
   assert.equal(audit.dlgOverflow,0,`${name} 弹窗横向溢出`);
   assert.equal(audit.barOverflow,0,`${name} 操作条横向溢出`);
   assert.equal(audit.actionsOverflow,0,`${name} 按钮组横向溢出`);
   assert.equal(audit.retryInsideDlg,true,`${name} 一键重试异常按钮超出弹窗范围`);
   assert.equal(audit.exportInsideDlg,true,`${name} 导出异常图按钮超出弹窗范围`);
  };
  await captureView('01-41links-before-light-1440','light',{width:1440,height:880});
  await captureView('02-41links-before-dark-1440','dark',{width:1440,height:880});
  await captureView('03-41links-before-narrow-760','light',{width:760,height:880});
  await page.setViewportSize({width:1440,height:880});
  await page.evaluate(()=>window.__setTheme('light'));

  // 并发双击「一键重试异常（9）」：自动发布开关 ON，验证仅串行执行 9 条（每条 1 次）、0 次串入 30 排队/1 版本变化/1 已发布
  const s1After=await page.evaluate(async()=>{
   const h=window.__h1;
   const dlg=h.shadow.getElementById('dd-replace-dialog');
   const btn=dlg.querySelector('#ddr-retry-exceptions');
   assertAutoOn:if(!dlg.querySelector('#ddr-auto-publish').checked)throw Error('预期默认开启自动发布');
   // 同步连续双击两次，验证防重锁拦截第二次点击
   btn.click();
   btn.click();
   const started=Date.now();
   while(h.ctrl.isRunning()){
    if(Date.now()-started>12000)throw Error('等待批量重试完成超时');
    await new Promise(r=>setTimeout(r,20));
   }
   return {stats:h.getStats(),ui:window.__auditUi()};
  });
  const s1Pids=s1After.stats.takeoverCalls.map(c=>c.pid);
  assert.deepEqual(s1Pids,[
   'wb-572-01','wb-572-02','wb-572-03','wb-572-04','wb-572-05','wb-572-06','wb-572-07','wb-572-08','wb-572-09'
  ],'必须严格按冻结顺序串行执行这 9 条，每条仅 1 次，0 次触发其余 32 条');
  assert.equal(s1After.stats.maxConcurrent,1,'必须严格串行执行，最大并发为 1');
  assert.ok(s1After.stats.takeoverCalls.every(c=>c.autoPublish===true),'自动发布开态下 9 条均须透传 autoPublish=true');
  // 校验局部选区（wb-572-02 仅 2/4 套）与仅配置图（wb-572-03 skuCount=0）不扩大选区、不降级单图
  const call2=s1After.stats.takeoverCalls.find(c=>c.pid==='wb-572-02');
  assert.deepEqual(call2.detailPositions,[3,5],'局部选区第 2 条必须保持原 2 套槽位不扩大选区');
  assert.equal(call2.skuCount,2,'双图任务第 2 条必须保持 SKU 图不降级');
  const call3=s1After.stats.takeoverCalls.find(c=>c.pid==='wb-572-03');
  assert.equal(call3.detailCount,2);
  assert.equal(call3.skuCount,0,'仅配置图任务第 3 条保持原图种');
  assert.equal(s1After.stats.renderCalls.length,9,'渲染次数也必须严格为 9（1 版本变化 + 1 已发布 + 30 待换 0 触发）');
  assert.equal(s1After.ui.retryHidden,true,'9 条全部完成后按钮动态归零隐藏');
  assert.equal(s1After.ui.exportText,'导出本任务异常图（1 条）','仅剩 1 条版本变化异常');
  assert.equal(s1After.stats.job.links[9].status,'blocked','第 10 条版本变化保持 blocked 不受影响');
  assert.equal(s1After.stats.job.links[10].status,'committed','第 11 条已发布保持 committed');
  assert.equal(s1After.stats.job.links.slice(11).every(l=>l.status==='queued'),true,'30 条待换必须全部保持 queued，绝不串队列');
  assert.match(s1After.stats.toasts.at(-1),/本批重试异常已完成（共 9 条）：成功 9 条、仍阻断 0 条、跳过 0 条/);
  await captureView('04-41links-after-light-1440','light',{width:1440,height:880});

  // ==================== 场景 2：41 链 + 缺原 nasVersion 旧异常（42 链）+ 自动发布开关 OFF ====================
  const s2Res=await page.evaluate(async()=>{
   window.__h1.ctrl.dispose();
   const h=window.__h2=await window.__createHarness({includeMissingNasVerLink:true});
   const dlg=h.shadow.getElementById('dd-replace-dialog');
   const initUi=window.__auditUi();
   // 关闭自动发布开关
   const autoCb=dlg.querySelector('#ddr-auto-publish');
   autoCb.checked=false;
   autoCb.dispatchEvent(new Event('change'));
   const badgeText=dlg.querySelector('#ddr-mode-badge').textContent;
   dlg.querySelector('#ddr-retry-exceptions').click();
   const started=Date.now();
   while(h.ctrl.isRunning()){
    if(Date.now()-started>12000)throw Error('等待自动发布关态重试完成超时');
    await new Promise(r=>setTimeout(r,20));
   }
   return {initUi,badgeText,stats:h.getStats(),afterUi:window.__auditUi()};
  });
  assert.equal(s2Res.initUi.retryText,'一键重试异常（9）','加入缺原 nasVersion 异常行后仍只计入 9 条');
  assert.equal(s2Res.badgeText,'手动发布');
  assert.equal(s2Res.stats.takeoverCalls.length,9,'自动发布关态也仅执行 9 条，缺原 nasVersion 行 0 触发');
  assert.ok(s2Res.stats.takeoverCalls.every(c=>c.autoPublish===false),'自动发布关态下 9 条均须透传 autoPublish=false');
  assert.equal(s2Res.stats.job.links[41].status,'blocked','第 42 条缺原 nasVersion 行保持 blocked 未触碰');
  assert.equal(s2Res.stats.job.links.slice(11,41).every(l=>l.status==='queued'),true,'30 条待换保持 queued');

  // ==================== 场景 3：实时逐行复核拦截（运行中变版本/出草稿/写意图/动态新增异常不吸收）+ 单行 CAS 不覆盖他行 ====================
  const s3Res=await page.evaluate(async()=>{
   window.__h2.ctrl.dispose();
   let injected=false;
   const h=window.__h3=await window.__createHarness({
    onTakeoverHook:async(req,{sc,getMemStore,ctrl})=>{
     if(!injected&&req.workbenchProductId==='wb-572-01'){
      injected=true;
      // 1) 运行期间第 2 条工作台配置版本漂移（nasVersion 12 -> 99）
      sc.allConfigs.find(c=>c.productId==='wb-572-02').nasVersion='99';
      // 2) 运行期间第 3 条出现未保存本机草稿
      h.setDirtyIds(['wb-572-03-c1']);
      // 3) 运行期间第 4 条被其他流程写入 commitIntent（防重锁）
      const job=ctrl.getCurrentJob();
      job.links[3].commitIntent={operationId:'external-op-4',doudianProductId:job.links[3].doudianProductId};
      // 4) 运行期间把第 12 条（原 queued）动态改成安全 blocked，验证点击冻结集合绝不动态吸收
      job.links[11].status='blocked';
      job.links[11].blockers=['实际商品规格数量与已绑定的详情配置图数量不一致，请核对'];
      // 5) 模拟另一窗口并发更新存储中第 30 条（queued -> committed），验证单行 CAS 绝不覆盖同任务其他行
      const st=getMemStore('intel');
      const persisted=await st.getJob(job.jobId);
      persisted.links[29].status='committed';
      persisted.links[29].receipt={verifiedAt:Date.now(),mode:'other-window'};
      await st.saveJob(persisted);
     }
     return null;
    }
   });
   const dlg=h.shadow.getElementById('dd-replace-dialog');
   dlg.querySelector('#ddr-retry-exceptions').click();
   const started=Date.now();
   while(h.ctrl.isRunning()){
    if(Date.now()-started>12000)throw Error('等待实时复核场景超时');
    await new Promise(r=>setTimeout(r,20));
   }
   const storedAfter=await h.getMemStore('intel').getJob(h.sc.job.jobId);
   return {stats:h.getStats(),storedRow30Status:storedAfter.links[29].status};
  });
  assert.deepEqual(
   s3Res.stats.takeoverCalls.map(c=>c.pid),
   ['wb-572-01','wb-572-05','wb-572-06','wb-572-07','wb-572-08','wb-572-09'],
   '第 2 条变版本、第 3 条出草稿、第 4 条写意图与运行中新增的第 12 条均须 0 次执行'
  );
  assert.equal(s3Res.stats.job.links[1].status,'blocked','第 2 条配置版本漂移保持 blocked');
  assert.match(s3Res.stats.job.links[1].blockers.join('；'),/版本/);
  assert.equal(s3Res.stats.job.links[2].status,'blocked','第 3 条未保存草稿保持 blocked');
  assert.match(s3Res.stats.job.links[2].blockers.join('；'),/草稿/);
  assert.equal(s3Res.stats.job.links[3].commitIntent?.operationId,'external-op-4','第 4 条 commitIntent 原样保留不得清除');
  assert.equal(s3Res.storedRow30Status,'committed','单行 CAS 保存绝不得覆盖其他窗口已推进的第 30 条');
  assert.match(s3Res.stats.toasts.at(-1),/本批重试异常已完成（共 9 条）：成功 6 条、仍阻断 0 条、跳过 3 条/);

  // ==================== 场景 4：暂停中止、关闭重开零污染、切店/切账号/失权与原有入口回归 ====================
  const s4Res=await page.evaluate(async()=>{
   // 4a. 暂停按钮安全中止冻结集合后续行
   window.__h3.ctrl.dispose();
   const hPause=await window.__createHarness({gateFirstTakeover:true});
   const dlgP=hPause.shadow.getElementById('dd-replace-dialog');
   dlgP.querySelector('#ddr-retry-exceptions').click();
   await hPause.waitTakeoverStart('wb-572-01');
   dlgP.querySelector('#ddr-pause').click();
   hPause.resolveTakeover('wb-572-01');
   const t0=Date.now();
   while(hPause.ctrl.isRunning()){
    if(Date.now()-t0>6000)throw Error('暂停等待超时');
    await new Promise(r=>setTimeout(r,20));
   }
   const pauseStats=hPause.getStats();
   hPause.ctrl.dispose();

   // 4b. 关闭并立即重开新任务：立即中止后续行，旧异步回调绝不污染新任务
   const hClose=await window.__createHarness({gateFirstTakeover:true});
   const dlgC=hClose.shadow.getElementById('dd-replace-dialog');
   dlgC.querySelector('#ddr-retry-exceptions').click();
   await hClose.waitTakeoverStart('wb-572-01');
   dlgC.querySelector('#ddr-close').click();
   const closedOpen=dlgC.open;
   // 重开对话框并切到独立新任务（仅 1 条 queued）
   await hClose.ctrl.openDialog({
    productsList:hClose.sc.productList,
    selectedProductIds:['wb-572-12'],
    fullConfigs:hClose.sc.allConfigs,
    dirtyDraftIds:[]
   });
   const newTaskId=hClose.ctrl.getCurrentJob().jobId;
   // 延迟放行旧第 1 条的 Promise，观察是否污染新任务或继续跑第 2 条
   hClose.resolveTakeover('wb-572-01');
   await new Promise(r=>setTimeout(r,120));
   const closeAfterJobId=hClose.ctrl.getCurrentJob().jobId;
   const closeStats=hClose.getStats();
   hClose.ctrl.dispose();

   // 4c. 切店中止 + 失权禁用与拒绝点击 + 切账号中止
   const hPerm=await window.__createHarness({gateFirstTakeover:true});
   const dlgPerm=hPerm.shadow.getElementById('dd-replace-dialog');
   // 先测试失权状态禁用按钮且强制调用不触发
   hPerm.setAllowed(false);
   // 通过切一次页签触发 renderJob 刷新按钮禁用态
   dlgPerm.querySelector('#ddr-tab-current').click();
   const deniedDisabled=dlgPerm.querySelector('#ddr-retry-exceptions').disabled;
   dlgPerm.querySelector('#ddr-retry-exceptions').disabled=false;
   dlgPerm.querySelector('#ddr-retry-exceptions').click();
   const deniedCalls=hPerm.getStats().takeoverCalls.length;
   // 恢复权限后启动，在第 1 条执行中切账号 -> 后续 8 条必须中止
   hPerm.setAllowed(true);
   dlgPerm.querySelector('#ddr-tab-current').click();
   dlgPerm.querySelector('#ddr-retry-exceptions').click();
   await hPerm.waitTakeoverStart('wb-572-01');
   hPerm.setAccount('tester-b');
   hPerm.resolveTakeover('wb-572-01');
   await new Promise(r=>setTimeout(r,120));
   const accountSwitchCalls=hPerm.getStats().takeoverCalls.length;
   hPerm.ctrl.dispose();

   // 4d. 切店 closeForShopChange 立即中止后续行
   const hShop=await window.__createHarness({gateFirstTakeover:true});
   const dlgS=hShop.shadow.getElementById('dd-replace-dialog');
   dlgS.querySelector('#ddr-retry-exceptions').click();
   await hShop.waitTakeoverStart('wb-572-01');
   hShop.setShop('gigabyte');
   hShop.ctrl.closeForShopChange();
   hShop.resolveTakeover('wb-572-01');
   await new Promise(r=>setTimeout(r,120));
   const shopSwitchCalls=hShop.getStats().takeoverCalls.length;
   const shopAfterJob=hShop.ctrl.getCurrentJob();
   hShop.ctrl.dispose();

   // 4e. 原有入口回归：「导出本任务异常图」导出 10 条、单行「重试」只跑该 1 行、原队列「继续换图」独立可跑队列、「一键重新定位」入口不受影响
   const hOrig=await window.__createHarness();
   const dlgO=hOrig.shadow.getElementById('dd-replace-dialog');
   dlgO.querySelector('#ddr-export-manual-all').click();
   await new Promise(r=>setTimeout(r,60));
   const exportedCount=hOrig.getStats().manualExportCalls[0]?.length||0;
   // 点第 1 行单行「重试」
   const firstRowRetry=[...dlgO.querySelectorAll('#ddr-list > li.dd-replace-row')][0]
    .querySelectorAll('.dd-replace-row-actions button');
   const singleRetryBtn=[...firstRowRetry].find(b=>b.textContent==='重试');
   singleRetryBtn.click();
   const t1=Date.now();
   while(hOrig.getStats().takeoverCalls.length<1||hOrig.ctrl.isRunning()){
    if(Date.now()-t1>6000)throw Error('单行重试超时：'+hOrig.getStats().toasts.join(' | '));
    await new Promise(r=>setTimeout(r,20));
   }
   const afterSingleCalls=hOrig.getStats().takeoverCalls.map(c=>c.pid);
   const afterSingleRetryBtnText=dlgO.querySelector('#ddr-retry-exceptions').textContent;
   // 将第 10 行改成图序变更异常（position_changed），验证「一键重新定位」按钮可见且不被纳入「一键重试异常」计数
   const curJobO=hOrig.ctrl.getCurrentJob();
   curJobO.links[9].blockers=['详情图总数已变更（原 6 张，现 7 张），请去「详情图定位」重新定位'];
   curJobO.links[9].liveDriftSnapshot={
    source:'preflight',
    capturedAt:Date.now(),
    liveDetailItems:[
     {position:1,url:'https://p3-aio.ecombdimg.com/ecom-shop-material/extra_head.png',key:'https://ecombdimg.com/ecom-shop-material/extra_head.png'},
     ...hOrig.sc.records.get('wb-572-10').detail.map((d,i)=>({position:i+2,url:d.url,key:d.url}))
    ]
   };
   // 只留 1 条 queued 链接，验证原队列「继续换图」独立拉起原队列（不串跑其余 8 条 blocked）
   for(let k=12;k<41;k++)curJobO.links[k].status='committed';
   await hOrig.getMemStore('intel').saveJob(curJobO);
   dlgO.querySelector('#ddr-tab-current').click();
   const row10RelocBtn=[...dlgO.querySelectorAll('#ddr-list > li.dd-replace-row')]
    .find(li=>li.dataset.pid==='wb-572-10')
    ?.querySelector('.dd-replace-relocate-btn');
   const hasQuickRelocateBtn=Boolean(row10RelocBtn&&!row10RelocBtn.disabled);
   const retryBtnCountWithReloc=dlgO.querySelector('#ddr-retry-exceptions').textContent;
   // 点原队列「继续换图」(#ddr-run)，应仅跑剩下的第 12 条 queued
   dlgO.querySelector('#ddr-run').click();
   const t2=Date.now();
   while(hOrig.ctrl.isRunning()){
    if(Date.now()-t2>6000)throw Error('原队列继续换图超时');
    await new Promise(r=>setTimeout(r,20));
   }
   const afterRunQueueCalls=hOrig.getStats().takeoverCalls.map(c=>c.pid);
   hOrig.ctrl.dispose();

   return {
    pauseCalls:pauseStats.takeoverCalls.map(c=>c.pid),
    pauseToast:pauseStats.toasts.at(-1)||'',
    pauseRemainingBlocked:pauseStats.job.links.slice(1,9).every(l=>l.status==='blocked'),
    closedOpen,
    newTaskId,
    closeAfterJobId,
    closeCalls:closeStats.takeoverCalls.map(c=>c.pid),
    deniedDisabled,
    deniedCalls,
    accountSwitchCalls,
    shopSwitchCalls,
    shopAfterJob,
    exportedCount,
    afterSingleCalls,
    afterSingleRetryBtnText,
    hasQuickRelocateBtn,
    retryBtnCountWithReloc,
    afterRunQueueCalls
   };
  });

  assert.deepEqual(s4Res.pauseCalls,['wb-572-01'],'暂停后绝不得继续执行第 2..9 条');
  assert.equal(s4Res.pauseRemainingBlocked,true,'未执行的第 2..9 条必须保持 blocked 不混入 queued');
  assert.match(s4Res.pauseToast,/本批重试异常已暂停（共 9 条）：已处理 1 条/);
  assert.equal(s4Res.closedOpen,false,'一键重试异常期间关闭弹窗应直接关闭并中止');
  assert.equal(s4Res.closeAfterJobId,s4Res.newTaskId,'旧异步回调绝不得污染重开的新任务');
  assert.deepEqual(s4Res.closeCalls,['wb-572-01'],'关闭重开后绝不得继续执行第 2..9 条');
  assert.equal(s4Res.deniedDisabled,true,'失权时按钮必须禁用');
  assert.equal(s4Res.deniedCalls,0,'失权时点击不得触发执行器');
  assert.equal(s4Res.accountSwitchCalls,1,'切账号后必须立即中止后续行');
  assert.equal(s4Res.shopSwitchCalls,1,'切店后必须立即中止后续行');
  assert.equal(s4Res.shopAfterJob,null,'切店后旧异步回调不得写回 currentJob');
  assert.equal(s4Res.exportedCount,10,'原有「导出本任务异常图」仍完整导出 10 条异常');
  assert.deepEqual(s4Res.afterSingleCalls,['wb-572-01'],'原有单行「重试」仍只执行该单行');
  assert.equal(s4Res.afterSingleRetryBtnText,'一键重试异常（8）','单行重试成功后动态数量自动更新为 8');
  assert.equal(s4Res.hasQuickRelocateBtn,true,'原有「一键重新定位」按钮在图序变更行上正常可用');
  assert.equal(s4Res.retryBtnCountWithReloc,'一键重试异常（8）','图序变更重定位行绝不计入「一键重试异常」');
  assert.deepEqual(s4Res.afterRunQueueCalls,['wb-572-01','wb-572-12'],'原有「继续换图」独立拉起原队列 queued 项');
  assert.deepEqual(pageErrors,[],'全程不得产生未捕获 pageerror');

  // 写入隔离验收摘要报告到检查点目录
  const report={
   checkedAt:new Date().toISOString(),
   scenario41:{
    autoPublishOn:{
     initialButton:s1Init.retryText,
     executedPids:s1Pids,
     maxConcurrent:s1After.stats.maxConcurrent,
     allAutoPublishTrue:s1After.stats.takeoverCalls.every(c=>c.autoPublish===true),
     queuedUntouchedCount:s1After.stats.job.links.slice(11).filter(l=>l.status==='queued').length,
     summaryToast:s1After.stats.toasts.at(-1)
    },
    autoPublishOff:{
     initialButtonWithMissingNasVer:s2Res.initUi.retryText,
     executedCount:s2Res.stats.takeoverCalls.length,
     allAutoPublishFalse:s2Res.stats.takeoverCalls.every(c=>c.autoPublish===false),
     missingNasVerExcluded:s2Res.stats.job.links[41].status==='blocked'
    }
   },
   reverifyAndCas:{
    executedPids:s3Res.stats.takeoverCalls.map(c=>c.pid),
    storedRow30Preserved:s3Res.storedRow30Status,
    summaryToast:s3Res.stats.toasts.at(-1)
   },
   guards:s4Res,
   screenshots:Object.entries(shotAudits).map(([name,a])=>({
    file:`${name}.png`,
    minContrast:a.minContrast,
    dlgOverflow:a.dlgOverflow,
    barOverflow:a.barOverflow,
    actionsOverflow:a.actionsOverflow
   }))
  };
  fs.writeFileSync(path.join(CHECKPOINT_DIR,'acceptance-report.json'),JSON.stringify(report,null,2)+'\n','utf8');
 }finally{
  await browser?.close();
  server.close();
 }
});

test('实机 Playwright（无头 Edge + 真实 IndexedDB 双窗）· 独验定向返修全量回归：1440×900 双击不误点暂停、跨窗互斥 race、跨任务防重 two/cross、意图读错 fail、晚到意图 late、并发冲突 cas、失权/关窗状态收敛 earlyloss/loss/close 与暂停 earlypause/pause',async()=>{
 fs.mkdirSync(CHECKPOINT_DIR,{recursive:true});
 const {server,baseUrl}=await startStaticServer();
 let browser=null;
 try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  const pageA=await context.newPage();
  const pageB=await context.newPage();
  const pageErrors=[];
  pageA.on('pageerror',err=>pageErrors.push('A:'+String(err?.message||err)));
  pageB.on('pageerror',err=>pageErrors.push('B:'+String(err?.message||err)));
  await installTestPage(pageA,baseUrl);
  await installTestPage(pageB,baseUrl);

  const reworkMatrix={};

  // ==================== 1. 1440×900 真实鼠标 dblclick + 同坐标连击（double / double2），断言 0px 移位且不误点暂停 ====================
  {
   await pageA.setViewportSize({width:1440,height:900});
   const beforeRect=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    window.__hDbl=await window.__createHarness({useIndexedDb:true,gateFirstTakeover:true,jobId:'job-572-dbl'});
    return window.__auditUi();
   });
   assert.equal(beforeRect.retryText,'一键重试异常（9）');
   assert.ok(beforeRect.retryRect&&beforeRect.retryRect.width>=140);

   // 使用 Playwright 真实 dblclick（同坐标连续两次真实鼠标点击）
   await pageA.locator('#ddr-retry-exceptions').dblclick();
   const duringDbl=await pageA.evaluate(async()=>{
    await window.__hDbl.waitTakeoverStart('wb-572-01');
    return {ui:window.__auditUi(),paused:window.__hDbl.ctrl.getCurrentJob()?.paused||false};
   });
   // 截图留证：1440×900 运行中按钮原位禁用，暂停固定在最右侧槽位
   await pageA.screenshot({path:path.join(CHECKPOINT_DIR,'05-1440x900-retrying-in-place.png'),fullPage:false});
   assert.equal(duringDbl.ui.retryHidden,false,'运行中 #ddr-retry-exceptions 必须原位保留');
   assert.equal(duringDbl.ui.retryDisabled,true,'运行中 #ddr-retry-exceptions 必须禁用');
   assert.equal(duringDbl.ui.pauseHidden,false,'运行中 #ddr-pause 必须可见');
   assert.equal(duringDbl.paused,false,'1440×900 真实 dblclick 绝不得误触暂停');
   const dx=Math.abs(duringDbl.ui.retryRect.left-beforeRect.retryRect.left);
   const dy=Math.abs(duringDbl.ui.retryRect.top-beforeRect.retryRect.top);
   assert.ok(dx<=2&&dy<=2,`运行中按钮坐标发生偏移：before=${JSON.stringify(beforeRect.retryRect)}, during=${JSON.stringify(duringDbl.ui.retryRect)}`);
   const clickCenterX=beforeRect.retryRect.left+beforeRect.retryRect.width/2;
   const pauseOverlap=clickCenterX>=duringDbl.ui.pauseRect.left&&clickCenterX<=duringDbl.ui.pauseRect.left+duringDbl.ui.pauseRect.width;
   assert.equal(pauseOverlap,false,'#ddr-pause 绝不可占据 #ddr-retry-exceptions 点击前原坐标');

   // 再用真实鼠标在原坐标补点一次（double2 场景），确认不会命中暂停
   await pageA.mouse.click(clickCenterX,beforeRect.retryRect.top+beforeRect.retryRect.height/2);
   const dblDone=await pageA.evaluate(async()=>{
    const h=window.__hDbl;
    h.resolveTakeover('wb-572-01');
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('dblclick 等待完成超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored=await h.getStore('intel').getJob('job-572-dbl');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {stats,storedStatuses:stored.links.map(l=>l.status)};
   });
   assert.equal(dblDone.stats.takeoverCalls.length,9,'1440×900 双击后 9 条必须全部串行完成');
   assert.equal(dblDone.stats.maxConcurrent,1);
   assert.equal(dblDone.storedStatuses.slice(0,9).every(s=>s==='committed'),true);
   assert.equal(dblDone.storedStatuses.slice(11).every(s=>s==='queued'),true);
   assert.match(dblDone.stats.toasts.at(-1),/本批重试异常已完成（共 9 条）：成功 9 条、仍阻断 0 条、跳过 0 条/);
   reworkMatrix.double1440x900={passed:true,dx,dy,pauseOverlap,takeoverCount:dblDone.stats.takeoverCalls.length};
  }

  // ==================== 2. race：双窗同任务串行互斥（真实 Web Locks + 真实 IndexedDB） ====================
  {
   await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    window.__hRaceA=await window.__createHarness({useIndexedDb:true,seedJob:true,gateFirstTakeover:true,jobId:'job-572-race'});
    window.__hRaceA.shadow.querySelector('#ddr-retry-exceptions').click();
    await window.__hRaceA.waitTakeoverStart('wb-572-01');
   });
   const raceB=await pageB.evaluate(async()=>{
    window.__hRaceB=await window.__createHarness({useIndexedDb:true,seedJob:false,jobId:'job-572-race',openJobId:'job-572-race'});
    window.__hRaceB.shadow.querySelector('#ddr-retry-exceptions').click();
    await new Promise(r=>setTimeout(r,120));
    const stats=window.__hRaceB.getStats();
    const isRunning=window.__hRaceB.ctrl.isRunning();
    window.__hRaceB.ctrl.dispose();
    return {stats,isRunning};
   });
   assert.equal(raceB.isRunning,false,'窗口 B 发现同任务被占用后必须立即退出');
   assert.equal(raceB.stats.renderCalls.length,0,'窗口 B 绝不得渲染');
   assert.equal(raceB.stats.takeoverCalls.length,0,'窗口 B 绝不得发接管');
   assert.equal(raceB.stats.toasts.at(-1),'当前任务正在其他窗口执行重试，请稍后再试');

   const raceA=await pageA.evaluate(async()=>{
    const h=window.__hRaceA;
    h.resolveTakeover('wb-572-01');
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('race 窗口 A 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stats=h.getStats();
    h.ctrl.dispose();
    return stats;
   });
   assert.equal(raceA.takeoverCalls.length,9,'窗口 A 独立串行完成全部 9 条');
   reworkMatrix.race={passed:true,windowBTakeovers:raceB.stats.takeoverCalls.length,windowBToast:raceB.stats.toasts.at(-1),windowATakeovers:raceA.takeoverCalls.length};
  }

  // ==================== 3. two：双窗同店同商品跨任务防重（Task A 与 Task B 共含 wb-572-01） ====================
  {
   await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const scA=window.__build41Scenario({jobId:'job-572-two-a'});
    scA.job.links=scA.job.links.slice(0,3);
    scA.job.createdAt=Date.now()-5000;
    const scB=window.__build41Scenario({jobId:'job-572-two-b'});
    // Task B 含与 Task A 重叠的 wb-572-01 以及独立的 wb-572-04
    scB.job.links=[scB.job.links[0],scB.job.links[3]];
    scB.job.createdAt=Date.now();
    const st=window.__createRealStore('intel');
    await st.saveJob(scA.job);
    await st.saveJob(scB.job);
    window.__hTwoA=await window.__createHarness({useIndexedDb:true,seedJob:false,gateFirstTakeover:true,openJobId:'job-572-two-a'});
    window.__hTwoA.shadow.querySelector('#ddr-retry-exceptions').click();
    await window.__hTwoA.waitTakeoverStart('wb-572-01');
   });
   const twoB=await pageB.evaluate(async()=>{
    window.__hTwoB=await window.__createHarness({useIndexedDb:true,seedJob:false,openJobId:'job-572-two-b'});
    window.__hTwoB.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(window.__hTwoB.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('two 窗口 B 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stats=window.__hTwoB.getStats();
    window.__hTwoB.ctrl.dispose();
    return stats;
   });
   const twoA=await pageA.evaluate(async()=>{
    const h=window.__hTwoA;
    h.resolveTakeover('wb-572-01');
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('two 窗口 A 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stats=h.getStats();
    h.ctrl.dispose();
    return stats;
   });
   assert.deepEqual(twoB.takeoverCalls.map(c=>c.pid),['wb-572-04'],'Task B 必须跳过与 Task A 在途重叠的 wb-572-01，仅跑 wb-572-04');
   assert.equal(twoB.renderCalls.some(c=>c.pid==='wb-572-01'),false,'Task B 对重叠商品 wb-572-01 必须 0 渲染');
   assert.deepEqual(twoA.takeoverCalls.map(c=>c.pid),['wb-572-01','wb-572-02','wb-572-03']);
   reworkMatrix.two={passed:true,taskAPids:twoA.takeoverCalls.map(c=>c.pid),taskBPids:twoB.takeoverCalls.map(c=>c.pid)};
  }

  // ==================== 4. cross：同店他任务已有 unknown_outcome/commitIntent 与 replacing 阻断 ====================
  {
   const crossRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h=await window.__createHarness({useIndexedDb:true,seedJob:true,jobId:'job-572-cross-main',openJobId:'job-572-cross-main'});
    // 打开主任务后，模拟同店另一任务已存在 wb-572-01（unknown_outcome + commitIntent）与 wb-572-02（replacing）
    const scLocked=window.__build41Scenario({jobId:'job-572-cross-other'});
    scLocked.job.links=scLocked.job.links.slice(0,2);
    scLocked.job.links[0].status='unknown_outcome';
    scLocked.job.links[0].commitIntent={operationId:'cross-op-1',doudianProductId:scLocked.job.links[0].doudianProductId};
    scLocked.job.links[1].status='replacing';
    scLocked.job.createdAt=Date.now()-5000;
    await window.__createRealStore('intel').saveJob(scLocked.job);

    h.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('cross 场景超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const otherAfter=await h.getStore('intel').getJob('job-572-cross-other');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {
     takeoverPids:stats.takeoverCalls.map(c=>c.pid),
     renderPids:stats.renderCalls.map(c=>c.pid),
     otherRow0Status:otherAfter.links[0].status,
     otherRow0Intent:otherAfter.links[0].commitIntent?.operationId||'',
     toast:stats.toasts.at(-1)||''
    };
   });
   assert.deepEqual(crossRes.takeoverPids,['wb-572-03','wb-572-04','wb-572-05','wb-572-06','wb-572-07','wb-572-08','wb-572-09']);
   assert.equal(crossRes.renderPids.includes('wb-572-01'),false,'跨任务 unknown_outcome 商品必须 0 渲染 0 接管');
   assert.equal(crossRes.renderPids.includes('wb-572-02'),false,'跨任务 replacing 商品必须 0 渲染 0 接管');
   assert.equal(crossRes.otherRow0Status,'unknown_outcome');
   assert.equal(crossRes.otherRow0Intent,'cross-op-1');
   assert.match(crossRes.toast,/成功 7 条、仍阻断 0 条、跳过 2 条/);
   reworkMatrix.cross={passed:true,executed:crossRes.takeoverPids.length,skippedOverlap:2};
  }

  // ==================== 5. fail：replace-read-intents 抛错 & 格式损坏均立即停批、0 接管、无「已完成」 ====================
  {
   const failRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h1=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-fail-throw',
     onReadIntents:async()=>{throw Error('disk io failure');}
    });
    h1.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h1.ctrl.isRunning()){
     if(Date.now()-t0>6000)throw Error('fail throw 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored1=await h1.getStore('intel').getJob('job-572-fail-throw');
    const s1=h1.getStats();
    h1.ctrl.dispose();

    await window.__resetIndexedDb('intel');
    const h2=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-fail-bad',
     onReadIntents:async()=>({intents:[{workbenchProductId:'',jobId:''}]})
    });
    h2.shadow.querySelector('#ddr-retry-exceptions').click();
    const t1=Date.now();
    while(h2.ctrl.isRunning()){
     if(Date.now()-t1>6000)throw Error('fail bad 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const s2=h2.getStats();
    h2.ctrl.dispose();
    return {
     throwStats:s1,
     throwAllBlocked:stored1.links.slice(0,9).every(l=>l.status==='blocked'),
     badStats:s2
    };
   });
   assert.equal(failRes.throwStats.renderCalls.length,0);
   assert.equal(failRes.throwStats.takeoverCalls.length,0);
   assert.equal(failRes.throwAllBlocked,true);
   assert.ok(failRes.throwStats.toasts.some(t=>t.includes('防重记录读取失败，一键重试异常已停止')));
   assert.equal(failRes.throwStats.toasts.some(t=>t.includes('已完成')),false,'意图读错停批绝不可误报已完成');
   assert.equal(failRes.badStats.renderCalls.length,0);
   assert.equal(failRes.badStats.takeoverCalls.length,0);
   assert.ok(failRes.badStats.toasts.some(t=>t.includes('防重记录读取失败，一键重试异常已停止')));
   assert.equal(failRes.badStats.toasts.some(t=>t.includes('已完成')),false);
   reworkMatrix.fail={passed:true,throwToast:failRes.throwStats.toasts.at(-1),badToast:failRes.badStats.toasts.at(-1)};
  }

  // ==================== 6. late：渲染中注入晚到意图 + 渲染后意图读错，首写前重查拦截 0 接管并清理暂存与回退 blocked ====================
  {
   const lateRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    let lateInjected=false;
    const h1=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-late-intent',
     onRenderHook:async({workbenchProductId})=>{
      if(workbenchProductId==='wb-572-01')lateInjected=true;
     },
     onReadIntents:async()=>{
      if(lateInjected){
       return {intents:[{workbenchProductId:'wb-572-01',doudianProductId:String(3797540741002166401n),jobId:'late-native-op-1'}]};
      }
      return {intents:[]};
     }
    });
    h1.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h1.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('late intent 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored1=await h1.getStore('intel').getJob('job-572-late-intent');
    const s1=h1.getStats();
    h1.ctrl.dispose();

    // Checkpoint 2 意图读错必须立刻停批且回退第 1 行 preflight -> blocked
    await window.__resetIndexedDb('intel');
    let failSecondRead=false;
    const h2=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-late-err',
     onRenderHook:async({workbenchProductId})=>{
      if(workbenchProductId==='wb-572-01')failSecondRead=true;
     },
     onReadIntents:async()=>{
      if(failSecondRead)throw Error('checkpoint2 intent read error');
      return {intents:[]};
     }
    });
    h2.shadow.querySelector('#ddr-retry-exceptions').click();
    const t1=Date.now();
    while(h2.ctrl.isRunning()){
     if(Date.now()-t1>8000)throw Error('late err 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored2=await h2.getStore('intel').getJob('job-572-late-err');
    const s2=h2.getStats();
    h2.ctrl.dispose();
    return {
     latePids:s1.takeoverCalls.map(c=>c.pid),
     lateCleanupCount:s1.cleanupCalls.length,
     lateRow0Status:stored1.links[0].status,
     lateToast:s1.toasts.at(-1)||'',
     errTakeoverCount:s2.takeoverCalls.length,
     errRow0Status:stored2.links[0].status,
     errToasts:s2.toasts
    };
   });
   assert.equal(lateRes.latePids.includes('wb-572-01'),false,'渲染中注入晚到意图必须在首写前拦截，0 接管');
   assert.equal(lateRes.latePids.length,8,'其余 8 条安全行继续串行完成');
   assert.ok(lateRes.lateCleanupCount>=1,'晚到意图拦截后必须清理暂存');
   assert.equal(lateRes.lateRow0Status,'blocked','晚到意图拦截后第 1 行必须回退 blocked，不留假 preflight');
   assert.equal(lateRes.errTakeoverCount,0,'首写前意图读错必须 0 接管停批');
   assert.equal(lateRes.errRow0Status,'blocked','首写前意图读错必须回退 blocked，不留假 preflight');
   assert.ok(lateRes.errToasts.some(t=>t.includes('防重记录读取失败，一键重试异常已停止')));
   assert.equal(lateRes.errToasts.some(t=>t.includes('已完成')),false);
   reworkMatrix.late={passed:true,lateIntercepted:true,lateRemainingDone:lateRes.latePids.length,checkpoint2ReadErrStopped:true};
  }

  // ==================== 7. cas：渲染期间另一连接写入 other-cas 意图 -> 保留不覆盖 + 停批 + 绝不误报「已完成 0/0/0」 ====================
  {
   const casRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-cas',
     onRenderHook:async({workbenchProductId})=>{
      if(workbenchProductId==='wb-572-01'){
       const otherStore=window.__createRealStore('intel');
       const curStored=await otherStore.getJob('job-572-cas');
       curStored.links[0].status='unknown_outcome';
       curStored.links[0].commitIntent={operationId:'other-cas',doudianProductId:curStored.links[0].doudianProductId};
       curStored.links[0].blockers=['其他窗口已发起操作 other-cas'];
       await otherStore.saveJob(curStored);
      }
     }
    });
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('cas 场景超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const storedAfter=await h.getStore('intel').getJob('job-572-cas');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {
     takeoverCount:stats.takeoverCalls.length,
     row0Status:storedAfter.links[0].status,
     row0Intent:storedAfter.links[0].commitIntent?.operationId||'',
     restBlocked:storedAfter.links.slice(1,9).every(l=>l.status==='blocked'),
     toasts:stats.toasts
    };
   });
   assert.equal(casRes.takeoverCount,0,'CAS 冲突必须 0 接管停批');
   assert.equal(casRes.row0Status,'unknown_outcome','必须原样保留并发连接写入的 unknown_outcome');
   assert.equal(casRes.row0Intent,'other-cas','必须原样保留 other-cas 意图绝不覆盖');
   assert.equal(casRes.restBlocked,true);
   assert.ok(casRes.toasts.some(t=>t.includes('单行保存冲突')));
   assert.equal(casRes.toasts.some(t=>t.includes('已完成')),false,'CAS 冲突停批绝不可误报已完成 0/0/0');
   reworkMatrix.cas={passed:true,preservedIntent:casRes.row0Intent,toasts:casRes.toasts};
  }

  // ==================== 8. earlyloss：渲染中（写前未接管）失权 -> 0 接管、回退 blocked 不留 preflight、无「已完成 0/0/0」 ====================
  {
   const earlyLossRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h=await window.__createHarness({useIndexedDb:true,jobId:'job-572-earlyloss',gateFirstRender:true});
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    await h.waitRenderStart('wb-572-01');
    h.setAllowed(false);
    h.resolveRender('wb-572-01');
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('earlyloss 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const storedAfter=await h.getStore('intel').getJob('job-572-earlyloss');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {
     stageCount:stats.stageCalls.length,
     takeoverCount:stats.takeoverCalls.length,
     row0Status:storedAfter.links[0].status,
     allNineBlocked:storedAfter.links.slice(0,9).every(l=>l.status==='blocked'),
     toasts:stats.toasts
    };
   });
   assert.equal(earlyLossRes.stageCount,0,'写前失权绝不得进入暂存');
   assert.equal(earlyLossRes.takeoverCount,0,'写前失权绝不得发出接管');
   assert.equal(earlyLossRes.row0Status,'blocked','写前失权必须回退为 blocked，严禁遗留假运行 preflight');
   assert.equal(earlyLossRes.allNineBlocked,true);
   assert.ok(earlyLossRes.toasts.some(t=>t.includes('当前账号权限已变更，一键重试异常已中止')));
   assert.equal(earlyLossRes.toasts.some(t=>t.includes('已完成')),false,'earlyloss 绝不可误报已完成 0/0/0');
   reworkMatrix.earlyloss={passed:true,row0Status:earlyLossRes.row0Status,toast:earlyLossRes.toasts.at(-1)};
  }

  // ==================== 9. loss：接管在途中失权 -> 收敛 unknown_outcome 不留 replacing/不回退 blocked、无「已完成 0/0/0」、重开为 8 ====================
  {
   const lossRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h=await window.__createHarness({useIndexedDb:true,jobId:'job-572-loss',gateFirstTakeover:true});
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    await h.waitTakeoverStart('wb-572-01');
    h.setAllowed(false);
    h.resolveTakeover('wb-572-01');
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('loss 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const storedAfter=await h.getStore('intel').getJob('job-572-loss');
    const stats=h.getStats();
    // 恢复权限后关闭并重开，验证未留假 replacing 且按钮为 8
    h.setAllowed(true);
    h.shadow.querySelector('#ddr-close').click();
    await h.ctrl.openDialog({productsList:h.sc.productList,fullConfigs:h.sc.allConfigs,dirtyDraftIds:[]});
    const reopenUi=window.__auditUi();
    h.ctrl.dispose();
    return {
     takeoverPids:stats.takeoverCalls.map(c=>c.pid),
     row0Status:storedAfter.links[0].status,
     row0HasIntent:Boolean(storedAfter.links[0].commitIntent),
     row0Blockers:storedAfter.links[0].blockers||[],
     restBlocked:storedAfter.links.slice(1,9).every(l=>l.status==='blocked'),
     toasts:stats.toasts,
     reopenRetryText:reopenUi.retryText
    };
   });
   assert.deepEqual(lossRes.takeoverPids,['wb-572-01'],'接管中失权后绝不得再执行第 2..9 条');
   assert.equal(lossRes.row0Status,'unknown_outcome','接管已发出后失权必须收敛为 unknown_outcome，绝不留 replacing 也绝不回退 blocked');
   assert.equal(lossRes.row0HasIntent,true,'unknown_outcome 必须保留待核 commitIntent 防重传');
   assert.ok(lossRes.row0Blockers.some(b=>b.includes('执行期间权限变化或窗口关闭，无法确认是否已发布，请核验发布状态（不重传）')));
   assert.equal(lossRes.restBlocked,true);
   assert.ok(lossRes.toasts.some(t=>t.includes('当前账号权限已变更，一键重试异常已中止（共 9 条：1 条待核验，8 条未执行）')),`loss 提示必须区分 1 条待核验与 8 条未执行，实际：${JSON.stringify(lossRes.toasts)}`);
   assert.equal(lossRes.toasts.some(t=>t.includes('已处理 0 条')||t.includes('剩余 9 条未执行')||t.includes('已完成')),false,'loss 绝不可误报已处理 0 条 / 剩余 9 条未执行 / 已完成');
   assert.equal(lossRes.reopenRetryText,'一键重试异常（8）','重开后第 1 行处于 unknown_outcome 不计入，动态数量为 8');
   reworkMatrix.loss={passed:true,row0Status:lossRes.row0Status,reopenRetryText:lossRes.reopenRetryText,toast:lossRes.toasts.at(-1)};
  }

  // ==================== 10. close：接管在途中关闭弹窗 -> 立即收敛 unknown_outcome、重开无污染为 8、迟到回调零污染 ====================
  {
   const closeRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    const h=await window.__createHarness({useIndexedDb:true,jobId:'job-572-close',gateFirstTakeover:true});
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    await h.waitTakeoverStart('wb-572-01');
    h.shadow.querySelector('#ddr-close').click();
    // 立即重开同一任务（尚未放行旧 takeover），验证 openDialog 等待收敛落盘完成
    await h.ctrl.openDialog({productsList:h.sc.productList,fullConfigs:h.sc.allConfigs,dirtyDraftIds:[]});
    const reopenUi=window.__auditUi();
    const storedBeforeResolve=await h.getStore('intel').getJob('job-572-close');
    // 现在放行旧 takeover，观察迟到回调绝不污染界面、不跑第 2..9 条、不弹出「已完成」
    h.resolveTakeover('wb-572-01');
    await new Promise(r=>setTimeout(r,150));
    const storedAfterResolve=await h.getStore('intel').getJob('job-572-close');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {
     takeoverPids:stats.takeoverCalls.map(c=>c.pid),
     reopenRetryText:reopenUi.retryText,
     statusBeforeResolve:storedBeforeResolve.links[0].status,
     hasIntentBeforeResolve:Boolean(storedBeforeResolve.links[0].commitIntent),
     blockersBeforeResolve:storedBeforeResolve.links[0].blockers||[],
     statusAfterResolve:storedAfterResolve.links[0].status,
     restBlocked:storedAfterResolve.links.slice(1,9).every(l=>l.status==='blocked'),
     toasts:stats.toasts
    };
   });
   assert.deepEqual(closeRes.takeoverPids,['wb-572-01']);
   assert.equal(closeRes.statusBeforeResolve,'unknown_outcome','关闭弹窗瞬间必须收敛为 unknown_outcome，绝不留 replacing');
   assert.equal(closeRes.hasIntentBeforeResolve,true);
   assert.ok(closeRes.blockersBeforeResolve.some(b=>b.includes('执行期间权限变化或窗口关闭，无法确认是否已发布，请核验发布状态（不重传）')));
   assert.equal(closeRes.statusAfterResolve,'unknown_outcome');
   assert.equal(closeRes.restBlocked,true);
   assert.equal(closeRes.reopenRetryText,'一键重试异常（8）');
   assert.equal(closeRes.toasts.some(t=>t.includes('已完成')),false,'关闭弹窗中止绝不可误报已完成 0/0/0');
   reworkMatrix.close={passed:true,statusBeforeResolve:closeRes.statusBeforeResolve,reopenRetryText:closeRes.reopenRetryText};
  }

  // ==================== 11. earlypause & pause：写前渲染中暂停回退 blocked；接管中暂停完成当前行停后续 ====================
  {
   const pauseRes=await pageA.evaluate(async()=>{
    // 11a. earlypause
    await window.__resetIndexedDb('intel');
    const hE=await window.__createHarness({useIndexedDb:true,jobId:'job-572-earlypause',gateFirstRender:true});
    hE.shadow.querySelector('#ddr-retry-exceptions').click();
    await hE.waitRenderStart('wb-572-01');
    hE.shadow.querySelector('#ddr-pause').click();
    hE.resolveRender('wb-572-01');
    const t0=Date.now();
    while(hE.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('earlypause 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const storedE=await hE.getStore('intel').getJob('job-572-earlypause');
    const uiE=window.__auditUi();
    const sE=hE.getStats();
    hE.ctrl.dispose();

    // 11b. pause（接管中暂停）
    await window.__resetIndexedDb('intel');
    const hP=await window.__createHarness({useIndexedDb:true,jobId:'job-572-pause',gateFirstTakeover:true});
    hP.shadow.querySelector('#ddr-retry-exceptions').click();
    await hP.waitTakeoverStart('wb-572-01');
    hP.shadow.querySelector('#ddr-pause').click();
    hP.resolveTakeover('wb-572-01');
    const t1=Date.now();
    while(hP.ctrl.isRunning()){
     if(Date.now()-t1>8000)throw Error('pause 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const storedP=await hP.getStore('intel').getJob('job-572-pause');
    const uiP=window.__auditUi();
    const sP=hP.getStats();
    hP.ctrl.dispose();
    return {
     earlyStageCount:sE.stageCalls.length,
     earlyTakeoverCount:sE.takeoverCalls.length,
     earlyRow0Status:storedE.links[0].status,
     earlyRetryText:uiE.retryText,
     earlyToasts:sE.toasts,
     pauseTakeoverPids:sP.takeoverCalls.map(c=>c.pid),
     pauseRow0Status:storedP.links[0].status,
     pauseRestBlocked:storedP.links.slice(1,9).every(l=>l.status==='blocked'),
     pauseRetryText:uiP.retryText,
     pauseToasts:sP.toasts
    };
   });
   assert.equal(pauseRes.earlyStageCount,0,'渲染中暂停必须 0 暂存');
   assert.equal(pauseRes.earlyTakeoverCount,0,'渲染中暂停必须 0 接管');
   assert.equal(pauseRes.earlyRow0Status,'blocked','渲染中暂停必须回退 blocked，不留假 preflight 也不混入 queued');
   assert.equal(pauseRes.earlyRetryText,'一键重试异常（9）');
   assert.match(pauseRes.earlyToasts.at(-1),/本批重试异常已暂停（共 9 条）：已处理 0 条.*剩余 9 条未执行/);
   assert.equal(pauseRes.earlyToasts.some(t=>t.includes('已完成')),false);

   assert.deepEqual(pauseRes.pauseTakeoverPids,['wb-572-01']);
   assert.equal(pauseRes.pauseRow0Status,'committed');
   assert.equal(pauseRes.pauseRestBlocked,true);
   assert.equal(pauseRes.pauseRetryText,'一键重试异常（8）');
   assert.match(pauseRes.pauseToasts.at(-1),/本批重试异常已暂停（共 9 条）：已处理 1 条.*剩余 8 条未执行/);
   reworkMatrix.earlypause={passed:true,row0Status:pauseRes.earlyRow0Status,toast:pauseRes.earlyToasts.at(-1)};
   reworkMatrix.pause={passed:true,row0Status:pauseRes.pauseRow0Status,retryText:pauseRes.pauseRetryText,toast:pauseRes.pauseToasts.at(-1)};
  }

  // ==================== 12. doubleNarrow：760×880 窄屏真实 Playwright dblclick 不误触暂停 ====================
  {
   await pageA.setViewportSize({width:760,height:880});
   await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    window.__hNarrowDbl=await window.__createHarness({useIndexedDb:true,jobId:'job-572-dbl-narrow'});
   });
   await pageA.locator('#ddr-retry-exceptions').dblclick();
   const narrowDone=await pageA.evaluate(async()=>{
    const h=window.__hNarrowDbl;
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('doubleNarrow 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stats=h.getStats();
    h.ctrl.dispose();
    return stats;
   });
   assert.equal(narrowDone.takeoverCalls.length,9,'760×880 物理双击必须全部完成 9 条且不误触暂停');
   assert.match(narrowDone.toasts.at(-1),/本批重试异常已完成（共 9 条）：成功 9 条、仍阻断 0 条、跳过 0 条/);
   await pageA.setViewportSize({width:1440,height:900});
   reworkMatrix.doubleNarrow760x880={passed:true,takeoverCount:narrowDone.takeoverCalls.length};
  }

  // ==================== 13. putClose & putClose2：真实 IDB jobs.put(replacing) success 监听器内零延迟关窗，0 接管且回退 blocked ====================
  {
   const putCloseRes=await pageA.evaluate(async()=>{
    const runPutCloseCase=async(jobId,reopenImmediately)=>{
     await window.__resetIndexedDb('intel');
     const origPut=IDBObjectStore.prototype.put;
     let hooked=false;
     const events=[];
     let h=null;
     IDBObjectStore.prototype.put=function(value,key){
      const req=origPut.call(this,value,key);
      if(!hooked&&this.name==='jobs'&&value?.jobId===jobId&&value?.links?.[0]?.status==='replacing'){
       hooked=true;
       events.push('put-replacing');
       req.addEventListener('success',()=>{
        events.push('put-success-click-close');
        h?.shadow?.querySelector('#ddr-close')?.click();
       },{once:true});
      }
      return req;
     };
     try{
      h=await window.__createHarness({useIndexedDb:true,jobId});
      h.shadow.querySelector('#ddr-retry-exceptions').click();
      const t0=Date.now();
      while(!hooked){
       if(Date.now()-t0>8000)throw Error(`${jobId} 未触发 jobs.put(replacing)`);
       await new Promise(r=>setTimeout(r,10));
      }
      if(!reopenImmediately)await new Promise(r=>setTimeout(r,120));
      // 重开同一任务（putClose2 零延迟立即重开），核对未遗留 replacing 且全部 9 条可继续重试
      await h.ctrl.openDialog({productsList:h.sc.productList,fullConfigs:h.sc.allConfigs,dirtyDraftIds:[]});
      const reopenUi=window.__auditUi();
      const storedAfterClose=await window.__createRealStore('intel').getJob(jobId);
      const firstPhaseStats=h.getStats();
      // 手动点击重开后的「一键重试异常（9）」，验证 01..09 全部正常执行完成
      h.shadow.querySelector('#ddr-retry-exceptions').click();
      const t1=Date.now();
      while(h.ctrl.isRunning()){
       if(Date.now()-t1>12000)throw Error(`${jobId} 重开后手动续跑超时`);
       await new Promise(r=>setTimeout(r,20));
      }
      const storedAfterResume=await window.__createRealStore('intel').getJob(jobId);
      const afterResumeStats=h.getStats();
      h.ctrl.dispose();
      return {
       events,
       firstTakeovers:firstPhaseStats.takeoverCalls.map(c=>c.pid),
       firstCleanups:firstPhaseStats.cleanupCalls.length,
       reopenRetryText:reopenUi.retryText,
       row0AfterClose:storedAfterClose.links[0].status,
       row0IntentAfterClose:storedAfterClose.links[0].commitIntent||null,
       resumeTakeovers:afterResumeStats.takeoverCalls.map(c=>c.pid),
       allNineCommitted:storedAfterResume.links.slice(0,9).every(l=>l.status==='committed'),
       queuedUntouched:storedAfterResume.links.slice(11).every(l=>l.status==='queued')
      };
     }finally{
      IDBObjectStore.prototype.put=origPut;
     }
    };
    const case1=await runPutCloseCase('job-572-putclose-1',false);
    const case2=await runPutCloseCase('job-572-putclose-2',true);
    return {case1,case2};
   });
   for(const [label,r] of [['putClose',putCloseRes.case1],['putClose2',putCloseRes.case2]]){
    assert.deepEqual(r.firstTakeovers,[],`${label} 接管前关窗必须 0 接管`);
    assert.ok(r.firstCleanups>=1,`${label} 必须清理暂存`);
    assert.equal(r.row0AfterClose,'blocked',`${label} 关窗后绝不可遗留假运行 replacing，必须回退 blocked`);
    assert.equal(r.row0IntentAfterClose,null);
    assert.equal(r.reopenRetryText,'一键重试异常（9）',`${label} 重开后应恢复 9 条可重试`);
    assert.equal(r.resumeTakeovers.length,9,`${label} 重开后手动续跑应完整执行 01..09`);
    assert.equal(r.allNineCommitted,true);
    assert.equal(r.queuedUntouched,true);
   }
   reworkMatrix.putClose={passed:true,row0AfterClose:putCloseRes.case1.row0AfterClose,resumeCount:putCloseRes.case1.resumeTakeovers.length};
   reworkMatrix.putClose2={passed:true,row0AfterClose:putCloseRes.case2.row0AfterClose,resumeCount:putCloseRes.case2.resumeTakeovers.length};
  }

  // ==================== 14. replaceClose：真实提交 replacing 后延迟 60ms 返回期间点击关闭，0 接管且回退 blocked ====================
  {
   const replaceCloseRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    let delayedOnce=false;
    let h=null;
    h=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-replaceclose',
     wrapStore:base=>({
      ...base,
      saveJob:async(job,opts)=>{
       const res=await base.saveJob(job,opts);
       if(!delayedOnce&&opts?.updateLink&&job?.links?.[0]?.status==='replacing'){
        delayedOnce=true;
        // 真实 IndexedDB 已提交 replacing，延迟 60ms 返回并在期间点击关闭
        setTimeout(()=>{h?.shadow?.querySelector('#ddr-close')?.click();},15);
        await new Promise(r=>setTimeout(r,60));
       }
       return res;
      }
     })
    });
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(!delayedOnce||h.shadow.getElementById('dd-replace-dialog').open){
     if(Date.now()-t0>8000)throw Error('replaceClose 等待关窗超时');
     await new Promise(r=>setTimeout(r,15));
    }
    await h.ctrl.openDialog({productsList:h.sc.productList,fullConfigs:h.sc.allConfigs,dirtyDraftIds:[]});
    const reopenUi=window.__auditUi();
    const storedAfterClose=await window.__createRealStore('intel').getJob('job-572-replaceclose');
    const firstStats=h.getStats();
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    const t1=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t1>12000)throw Error('replaceClose 续跑超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const afterStats=h.getStats();
    h.ctrl.dispose();
    return {
     firstTakeovers:firstStats.takeoverCalls.map(c=>c.pid),
     row0AfterClose:storedAfterClose.links[0].status,
     reopenRetryText:reopenUi.retryText,
     resumeCount:afterStats.takeoverCalls.length
    };
   });
   assert.deepEqual(replaceCloseRes.firstTakeovers,[],'replaceClose 必须 0 接管');
   assert.equal(replaceCloseRes.row0AfterClose,'blocked','replaceClose 必须等待落盘并回退 blocked，绝不遗留 replacing');
   assert.equal(replaceCloseRes.reopenRetryText,'一键重试异常（9）');
   assert.equal(replaceCloseRes.resumeCount,9);
   reworkMatrix.replaceClose={passed:true,row0AfterClose:replaceCloseRes.row0AfterClose,resumeCount:replaceCloseRes.resumeCount};
  }

  // ==================== 15. putIntent & putIntentReadError：IDB jobs.put(replacing) success 内注入未核销意图/读错，0 接管并回退 blocked ====================
  {
   const putIntentRes=await pageA.evaluate(async()=>{
    // 15a. putIntent：jobs.put(replacing) 成功回调内注入同店同商品未核销意图
    await window.__resetIndexedDb('intel');
    const origPut=IDBObjectStore.prototype.put;
    let injected=false;
    IDBObjectStore.prototype.put=function(value,key){
     const req=origPut.call(this,value,key);
     if(!injected&&this.name==='jobs'&&value?.jobId==='job-572-putintent'&&value?.links?.[0]?.status==='replacing'){
      req.addEventListener('success',()=>{injected=true;},{once:true});
     }
     return req;
    };
    let resA=null;
    try{
     const h=await window.__createHarness({
      useIndexedDb:true,
      jobId:'job-572-putintent',
      onReadIntents:async()=>{
       if(injected){
        return {intents:[{
         shopId:'intel',
         workbenchProductId:'wb-572-01',
         doudianProductId:String(3797540741002166401n),
         jobId:'put-intent-op-1'
        }]};
       }
       return {intents:[]};
      }
     });
     h.shadow.querySelector('#ddr-retry-exceptions').click();
     const t0=Date.now();
     while(h.ctrl.isRunning()){
      if(Date.now()-t0>12000)throw Error('putIntent 超时');
      await new Promise(r=>setTimeout(r,20));
     }
     const stored=await window.__createRealStore('intel').getJob('job-572-putintent');
     const stats=h.getStats();
     h.ctrl.dispose();
     resA={
      injected,
      takeoverPids:stats.takeoverCalls.map(c=>c.pid),
      cleanupCount:stats.cleanupCalls.length,
      row0Status:stored.links[0].status,
      toast:stats.toasts.at(-1)||''
     };
    }finally{
     IDBObjectStore.prototype.put=origPut;
    }

    // 15b. putIntentReadError：jobs.put(replacing) 成功后 Checkpoint 3 读取防重意图抛错 -> 0 接管、回退 blocked、立即停批
    await window.__resetIndexedDb('intel');
    let failCheckpoint3=false;
    IDBObjectStore.prototype.put=function(value,key){
     const req=origPut.call(this,value,key);
     if(!failCheckpoint3&&this.name==='jobs'&&value?.jobId==='job-572-putintent-err'&&value?.links?.[0]?.status==='replacing'){
      req.addEventListener('success',()=>{failCheckpoint3=true;},{once:true});
     }
     return req;
    };
    let resB=null;
    try{
     const h2=await window.__createHarness({
      useIndexedDb:true,
      jobId:'job-572-putintent-err',
      onReadIntents:async()=>{
       if(failCheckpoint3)throw Error('checkpoint3 disk read failed');
       return {intents:[]};
      }
     });
     h2.shadow.querySelector('#ddr-retry-exceptions').click();
     const t1=Date.now();
     while(h2.ctrl.isRunning()){
      if(Date.now()-t1>8000)throw Error('putIntentReadError 超时');
      await new Promise(r=>setTimeout(r,20));
     }
     const stored2=await window.__createRealStore('intel').getJob('job-572-putintent-err');
     const stats2=h2.getStats();
     h2.ctrl.dispose();
     resB={
      takeoverCount:stats2.takeoverCalls.length,
      row0Status:stored2.links[0].status,
      toasts:stats2.toasts
     };
    }finally{
     IDBObjectStore.prototype.put=origPut;
    }
    return {resA,resB};
   });
   assert.equal(putIntentRes.resA.injected,true);
   assert.equal(putIntentRes.resA.takeoverPids.includes('wb-572-01'),false,'putIntent 注入的未核销意图必须在接管前拦截，0 接管');
   assert.equal(putIntentRes.resA.takeoverPids.length,8,'跳过 wb-572-01 后 02..09 正常串行完成');
   assert.ok(putIntentRes.resA.cleanupCount>=1);
   assert.equal(putIntentRes.resA.row0Status,'blocked','putIntent 拦截后必须回退 blocked，绝不留 replacing');
   assert.equal(putIntentRes.resB.takeoverCount,0,'Checkpoint 3 意图读错必须 0 接管停批');
   assert.equal(putIntentRes.resB.row0Status,'blocked','Checkpoint 3 意图读错必须回退 blocked，绝不留 replacing');
   assert.ok(putIntentRes.resB.toasts.some(t=>t.includes('防重记录读取失败，一键重试异常已停止')));
   assert.equal(putIntentRes.resB.toasts.some(t=>t.includes('已完成')),false);
   reworkMatrix.putIntent={passed:true,intercepted01:true,remainingExecuted:putIntentRes.resA.takeoverPids.length,checkpoint3ErrStopped:true};
  }

  // ==================== 16. replaceIntent：replacing 真实提交后返回前注入未核销意图与跨任务锁定 -> 均 0 接管并回退 blocked ====================
  {
   const replaceIntentRes=await pageA.evaluate(async()=>{
    await window.__resetIndexedDb('intel');
    let injectedRow0=false;
    let injectedRow1Cross=false;
    const h=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-replaceintent',
     wrapStore:base=>({
      ...base,
      saveJob:async(job,opts)=>{
       const res=await base.saveJob(job,opts);
       if(!injectedRow0&&opts?.updateLink&&job?.links?.[0]?.status==='replacing'){
        // 首行 replacing 真实提交后返回前注入同店同商品原生意图
        injectedRow0=true;
       }
       if(!injectedRow1Cross&&opts?.updateLink&&job?.links?.[1]?.status==='replacing'){
        // 第 2 行 replacing 真实提交后返回前，向同店另一任务写入同商品 unknown_outcome 锁
        injectedRow1Cross=true;
        const scOther=window.__build41Scenario({jobId:'job-572-replaceintent-other'});
        scOther.job.links=[scOther.job.links[1]];
        scOther.job.links[0].status='unknown_outcome';
        scOther.job.links[0].commitIntent={operationId:'replace-cross-op-2',doudianProductId:scOther.job.links[0].doudianProductId};
        await window.__createRealStore('intel').saveJob(scOther.job);
       }
       return res;
      }
     }),
     onReadIntents:async()=>{
      if(injectedRow0){
       return {intents:[{
        shopId:'intel',
        workbenchProductId:'wb-572-01',
        doudianProductId:String(3797540741002166401n),
        jobId:'replace-intent-op-1'
       }]};
      }
      return {intents:[]};
     }
    });
    h.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h.ctrl.isRunning()){
     if(Date.now()-t0>12000)throw Error('replaceIntent 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored=await window.__createRealStore('intel').getJob('job-572-replaceintent');
    const stats=h.getStats();
    h.ctrl.dispose();
    return {
     takeoverPids:stats.takeoverCalls.map(c=>c.pid),
     row0Status:stored.links[0].status,
     row1Status:stored.links[1].status,
     toast:stats.toasts.at(-1)||''
    };
   });
   assert.deepEqual(
    replaceIntentRes.takeoverPids,
    ['wb-572-03','wb-572-04','wb-572-05','wb-572-06','wb-572-07','wb-572-08','wb-572-09'],
    'replaceIntent 注入的原生意图（01）与跨任务锁（02）均须 0 接管拦截，仅 03..09 执行'
   );
   assert.equal(replaceIntentRes.row0Status,'blocked');
   assert.equal(replaceIntentRes.row1Status,'blocked');
   assert.match(replaceIntentRes.toast,/成功 7 条、仍阻断 0 条、跳过 2 条/);
   reworkMatrix.replaceIntent={passed:true,executed:replaceIntentRes.takeoverPids.length,skippedOverlap:2};
  }

  // ==================== 17. lateLoss & lossAfterOneDone：260ms 延迟返回失权与首条成功后第 2 条失权的准确汇总 ====================
  {
   const lateLossRes=await pageA.evaluate(async()=>{
    // 17a. lateLoss：首条 takeover 挂起 260ms，期间失权，返回后收敛 unknown_outcome 并准确提示 1 条待核验、8 条未执行
    await window.__resetIndexedDb('intel');
    let h1=null;
    h1=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-lateloss',
     onTakeoverHook:async(req,{defaultRes})=>{
      if(req.workbenchProductId==='wb-572-01'){
       setTimeout(()=>{h1.setAllowed(false);},40);
       await new Promise(r=>setTimeout(r,260));
       return defaultRes;
      }
      return null;
     }
    });
    h1.shadow.querySelector('#ddr-retry-exceptions').click();
    const t0=Date.now();
    while(h1.ctrl.isRunning()){
     if(Date.now()-t0>8000)throw Error('lateLoss 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored1=await window.__createRealStore('intel').getJob('job-572-lateloss');
    const s1=h1.getStats();
    h1.ctrl.dispose();

    // 17b. lossAfterOneDone：第 1 条成功 committed，第 2 条接管中失权 -> 提示已处理 1 条（成功 1、仍阻断 0、跳过 0），1 条待核验，7 条未执行
    await window.__resetIndexedDb('intel');
    let h2=null;
    h2=await window.__createHarness({
     useIndexedDb:true,
     jobId:'job-572-loss-row2',
     onTakeoverHook:async(req,{defaultRes})=>{
      if(req.workbenchProductId==='wb-572-02'){
       h2.setAllowed(false);
       await new Promise(r=>setTimeout(r,40));
       return defaultRes;
      }
      return null;
     }
    });
    h2.shadow.querySelector('#ddr-retry-exceptions').click();
    const t1=Date.now();
    while(h2.ctrl.isRunning()){
     if(Date.now()-t1>8000)throw Error('lossAfterOneDone 超时');
     await new Promise(r=>setTimeout(r,20));
    }
    const stored2=await window.__createRealStore('intel').getJob('job-572-loss-row2');
    const s2=h2.getStats();
    h2.ctrl.dispose();
    return {
     lateRow0Status:stored1.links[0].status,
     lateTakeovers:s1.takeoverCalls.map(c=>c.pid),
     lateToasts:s1.toasts,
     row2Statuses:[stored2.links[0].status,stored2.links[1].status,stored2.links[2].status],
     row2Takeovers:s2.takeoverCalls.map(c=>c.pid),
     row2Toasts:s2.toasts
    };
   });
   assert.deepEqual(lateLossRes.lateTakeovers,['wb-572-01']);
   assert.equal(lateLossRes.lateRow0Status,'unknown_outcome');
   assert.ok(lateLossRes.lateToasts.some(t=>t.includes('当前账号权限已变更，一键重试异常已中止（共 9 条：1 条待核验，8 条未执行）')));
   assert.equal(lateLossRes.lateToasts.some(t=>t.includes('已处理 0 条')||t.includes('剩余 9 条未执行')||t.includes('已完成')),false);

   assert.deepEqual(lateLossRes.row2Takeovers,['wb-572-01','wb-572-02']);
   assert.deepEqual(lateLossRes.row2Statuses,['committed','unknown_outcome','blocked']);
   assert.ok(lateLossRes.row2Toasts.some(t=>t.includes('当前账号权限已变更，一键重试异常已中止（共 9 条：已处理 1 条（成功 1、仍阻断 0、跳过 0），1 条待核验，7 条未执行）')));
   reworkMatrix.lateLoss={passed:true,toast:lateLossRes.lateToasts.at(-1)};
   reworkMatrix.lossAfterOneDone={passed:true,toast:lateLossRes.row2Toasts.at(-1)};
  }

  assert.deepEqual(pageErrors,[],'双窗独验全量回归全程不得产生未捕获 pageerror');

  // 将独验定向返修结果合并写入 acceptance-report.json
  const reportPath=path.join(CHECKPOINT_DIR,'acceptance-report.json');
  const existing=fs.existsSync(reportPath)?JSON.parse(fs.readFileSync(reportPath,'utf8')):{};
  existing.reworkCheckedAt=new Date().toISOString();
  existing.reworkMatrix=reworkMatrix;
  fs.writeFileSync(reportPath,JSON.stringify(existing,null,2)+'\n','utf8');
 }finally{
  await browser?.close();
  server.close();
 }
});
