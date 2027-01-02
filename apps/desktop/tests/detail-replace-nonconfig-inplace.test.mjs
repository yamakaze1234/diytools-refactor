// 主卡 576：非配置详情图原位更换自动更新定位续换 — 纯函数单测 + 无头 Edge 浏览器全路径隔离验证。
// 零真实业务请求：所有图片、配置、抖店预检（与 eb4340e1 Reader 严格同口径）和 NAS 读写均为本机内存合成数据。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {
 applyManualBindings,inspectDetailShift,plan as planDetailSlots,products,replaceImageKey,validate
} from '../public/workbench/detail-map-model.js';
import {
 automaticShiftDraft,buildFrozenLinkPlan,buildRelocatedRecordDraft,computeRecordVersion,
 createReplaceJob,LINK_STATES,planCasDetailMapUpdate,stableDigest
} from '../public/workbench/detail-replace-model.js';

const SHOP={id:'gigabyte',name:'技嘉旗舰店'};
const BASE_SPU='3000000000000005760';

function makeImageUrl(tag,n,host='p3-aio.ecombdimg.com'){
 return `https://${host}/ecom-shop-material/${tag}-${n}.png`;
}

// 构造纯函数测试用商品、已存定位与实时采集快照（支持多段间隔、跳过项、手工绑定、保护槽与旧版 v1/v2）。
function makeUnitFixture({
 pid='wb-576-u1',
 spu='3000000000000005761',
 total=42,
 start=9,
 bands=[{count:10,gapAfter:1},{count:10,gapAfter:0}],
 skippedCount=0,
 manualBindings=[],
 legacyV2=false,
 legacyMappedOnly=false
}={}){
 const activeCount=bands.reduce((s,b)=>s+b.count,0);
 const rows=Array.from({length:activeCount},(_,i)=>({
  id:`${pid}-c${i+1}`,
  name:`配置${i+1}`,
  version:i<bands[0].count?'标准版':'进阶版',
  shortName:`配置${i+1} · 隔离样例`,
  productId:pid,
  shopId:SHOP.id,
  product:`576 隔离商品 ${spu}`,
  spu,
  workspaceOrder:i,
  skuId:`700576${String(i+1).padStart(6,'0')}`,
  nasVersion:'3'
 }));
 const skippedIds=[];
 for(let k=0;k<skippedCount;k++){
  const sid=`${pid}-skip-${k+1}`;
  skippedIds.push(sid);
  rows.push({
   id:sid,
   name:`颜值升级包${k+1}`,
   version:'标准版',
   shortName:`颜值升级包${k+1}`,
   productId:pid,
   shopId:SHOP.id,
   product:`576 隔离商品 ${spu}`,
   spu,
   workspaceOrder:activeCount+k,
   skuId:'',
   nasVersion:'3'
  });
 }
 const [product]=products(rows,SHOP);
 const rawDetail=Array.from({length:total},(_,i)=>({
  position:i+1,
  url:makeImageUrl(`${pid}_old`,i+1),
  pending:false
 }));
 const skus=rows.filter(r=>r.skuId).map((c,i)=>({
  skuId:c.skuId,
  names:[c.name],
  images:[makeImageUrl(`${pid}_sku`,i+1)]
 }));
 const specs=skus.map((s,i)=>({id:`spec-${i+1}`,group:'配置',name:s.names[0],image:s.images[0]}));
 let detail;
 let finalManual=manualBindings;
 if(legacyV2){
  const counts=[bands[0].count,bands[1]?.count||0];
  detail=planDetailSlots(rawDetail,start,counts).map(slot=>({
   ...slot,
   configId:slot.number?rows[slot.number-1].id:null
  }));
 }else if(manualBindings.length){
  const applied=applyManualBindings(product,rawDetail,start,bands,skippedIds,manualBindings);
  detail=applied.detail;
  finalManual=applied.manualBindings;
 }else{
  detail=planDetailSlots(rawDetail,start,bands).map(slot=>({
   ...slot,
   configId:slot.number?rows[slot.number-1].id:null
  }));
 }
 const baseRecord={
  schema:'doudian.detail-map.v1',
  shopId:SHOP.id,
  shop:SHOP.name,
  workbenchProductId:pid,
  productId:spu,
  doudianProductId:spu,
  spu,
  actualSpu:spu,
  detected:{productId:spu,spu,shop:SHOP.name},
  source:'表单',
  skus,
  specs,
  shared:[],
  warnings:[],
  skuImagesEnabled:true,
  loaded:total,
  pending:false,
  start,
  counts:legacyV2?[bands[0].count,bands[1]?.count||0]:[activeCount,0],
  ...(legacyV2?{}:{layoutBands:bands}),
  skippedConfigIds:skippedIds,
  ...(finalManual.length?{manualBindings:finalManual}:{}),
  bindingConfigs:rows.map(({id})=>({id})),
  detail,
  version:'1',
  nasVersion:'1',
  updatedAt:'2026-12-28T06:30:00Z',
  updatedByName:'离线样例',
  confirmedAt:'2026-12-28T06:30:00Z',
  reviewedDifferences:true
 };
 let saved=validate(product,baseRecord,baseRecord);
 if(legacyMappedOnly){
  saved=structuredClone(saved);
  saved.mappedConfigs=saved.detail
   .filter(r=>r.configId)
   .map(r=>({id:r.configId,position:r.position,number:r.number,role:r.role}));
  for(const r of saved.detail)delete r.configId;
 }
 const makeCapture=urls=>({
  schema:'doudian.detail-map.v1',
  shop:SHOP.name,
  productId:spu,
  spu,
  detected:{productId:spu,spu,shop:SHOP.name},
  source:'表单',
  skus:structuredClone(skus),
  specs:structuredClone(specs),
  shared:[],
  warnings:[],
  skuImagesEnabled:true,
  loaded:urls.length,
  pending:false,
  detail:urls.map((item,i)=>typeof item==='string'
   ? {position:i+1,url:item,pending:false}
   : {position:i+1,pending:false,...item})
 });
 return {product,rows,saved,makeCapture};
}

test('单元 ① · 零位移非配置原位换新正例全覆盖（头图/中间间隔/尾图单多张、多间隔、跳过项、手工绑定保护、旧版 v1/v2、旧 mappedConfigs 及前插位移不退化）',()=>{
 // 1. 头部、中部间隔、尾部单张与多张组合原位换新
 const fx=makeUnitFixture({skippedCount:1});
 const baseUrls=fx.saved.detail.map(r=>r.url);
 const cases=[
  {label:'仅头图单张(#1)',positions:[1]},
  {label:'头图多张(#1,#4,#8)',positions:[1,4,8]},
  {label:'中间间隔图(#19)',positions:[19]},
  {label:'尾图单张(#42)',positions:[42]},
  {label:'尾图多张(#30,#36,#42)',positions:[30,36,42]},
  {label:'头+中+尾组合(#1,#19,#35,#42)',positions:[1,19,35,42]}
 ];
 for(const tc of cases){
  const liveUrls=baseUrls.map((u,i)=>tc.positions.includes(i+1)?makeImageUrl('fresh_noncfg',i+1,'p6-aio.ecombdimg.com'):u);
  const capture=fx.makeCapture(liveUrls);
  const shift=inspectDetailShift(fx.product,fx.saved,capture,fx.saved.skippedConfigIds);
  assert.equal(shift.pure,true,`${tc.label} 应通过零位移非配置判定：${shift.summary}`);
  assert.equal(shift.kind,'nonconfig_inplace');
  assert.equal(shift.shift,0);
  assert.equal(shift.start,fx.saved.start);
  assert.deepEqual(shift.changedNonConfigPositions,tc.positions);
  assert.deepEqual(shift.bands,fx.saved.layoutBands);

  const auto=automaticShiftDraft(fx.product,fx.saved,capture);
  assert.ok(auto,'automaticShiftDraft 应返回有效草稿');
  assert.equal(auto.shift.shift,0);
  assert.equal(auto.draft.start,fx.saved.start);
  assert.equal(auto.draft.detail.length,fx.saved.detail.length);
  assert.equal(auto.draft.reviewedDifferences,false);
  assert.deepEqual(auto.draft.skippedConfigIds,fx.saved.skippedConfigIds);
  assert.deepEqual(auto.draft.layoutBands,fx.saved.layoutBands);
  // 校验新非配置图已被完整吸收，且所有配置槽位与间隔角色丝毫未变
  for(const pos of tc.positions){
   assert.equal(replaceImageKey(auto.draft.detail[pos-1].url),replaceImageKey(liveUrls[pos-1]));
   assert.equal(auto.draft.detail[pos-1].configId??null,null);
  }
  assert.equal(auto.draft.detail[18].role,'gap');
  assert.deepEqual(
   auto.draft.detail.map(r=>r.configId??null),
   fx.saved.detail.map(r=>r.configId??null)
  );
  assert.equal(inspectDetailShift(fx.product,fx.saved,capture,fx.saved.skippedConfigIds,auto.draft).pure,true);
 }

 // 2. 多段多间隔 layoutBands（3 段 2 处不同宽度间隔）
 {
  const multi=makeUnitFixture({
   pid:'wb-576-multi',
   total:20,
   start:3,
   bands:[{count:3,gapAfter:2},{count:3,gapAfter:1},{count:3,gapAfter:0}]
  });
  // 槽位布局：#1-#2 头，#3-#5 配置1-3，#6-#7 间隔，#8-#10 配置4-6，#11 间隔，#12-#14 配置7-9，#15-#20 尾
  const urls=multi.saved.detail.map(r=>r.url);
  for(const pos of [2,6,7,11,18])urls[pos-1]=makeImageUrl('multi_fresh',pos);
  const auto=automaticShiftDraft(multi.product,multi.saved,multi.makeCapture(urls));
  assert.equal(auto.shift.shift,0);
  assert.deepEqual(auto.shift.changedNonConfigPositions,[2,6,7,11,18]);
  assert.equal(auto.draft.detail[5].role,'gap');
  assert.equal(auto.draft.detail[6].role,'gap');
  assert.equal(auto.draft.detail[10].role,'gap');
  assert.deepEqual(auto.draft.layoutBands,multi.saved.layoutBands);
 }

 // 3. 含手工绑定（config + protect + unassigned）时，非配置原图与未绑定位换新放行，手绑与保护原样保留
 {
  const mbFx=makeUnitFixture({
   pid:'wb-576-mb',
   total:20,
   start:5,
   bands:[{count:4,gapAfter:1},{count:4,gapAfter:0}],
   manualBindings:[
    {position:3,mode:'config',configId:'wb-576-mb-c1'},
    {position:15,mode:'protect'},
    {position:17,mode:'unassigned'}
   ]
  });
  // #3 为手工配置 c1，#5 自动位因 c1 移走退化为 original，#9 为间隔，#15 为保护，#17 为 unassigned，#20 为尾图
  const urls=mbFx.saved.detail.map(r=>r.url);
  for(const pos of [1,5,9,17,20])urls[pos-1]=makeImageUrl('mb_fresh',pos);
  const auto=automaticShiftDraft(mbFx.product,mbFx.saved,mbFx.makeCapture(urls));
  assert.equal(auto.shift.shift,0);
  assert.deepEqual(auto.shift.changedNonConfigPositions,[1,5,9,17,20]);
  assert.equal(auto.draft.detail[2].configId,'wb-576-mb-c1');
  assert.equal(auto.draft.detail[2].manualBinding,'config');
  assert.equal(auto.draft.detail[14].protected,true);
  assert.equal(auto.draft.detail[16].manualBinding,'unassigned');
  assert.equal(auto.draft.manualBindings.length,3);
 }

 // 4. 旧版 v1/v2 两版记录（无 layoutBands，含 role: 'v2'）与旧 mappedConfigs-only 记录
 for(const extra of [{legacyV2:true},{legacyMappedOnly:true}]){
  const leg=makeUnitFixture({pid:'wb-576-leg',total:30,start:5,bands:[{count:6,gapAfter:1},{count:6,gapAfter:0}],...extra});
  const urls=leg.saved.detail.map(r=>r.url);
  urls[0]=makeImageUrl('leg_head',1);
  urls[10]=makeImageUrl('leg_gap',11);
  urls[29]=makeImageUrl('leg_tail',30);
  const auto=automaticShiftDraft(leg.product,leg.saved,leg.makeCapture(urls));
  assert.equal(auto.shift.shift,0);
  assert.deepEqual(auto.shift.changedNonConfigPositions,[1,11,30]);
  assert.equal(auto.draft.detail[10].role,'gap');
  assert.equal(auto.draft.detail.filter(r=>r.configId).length,12);
 }

 // 5. 无实质变更（含同素材仅转码/CDN 域名变化）返回 stationary 且 automaticShiftDraft 返回 null（0 写入）
 {
  const sameUrls=baseUrls.map(u=>u.replace('p3-aio.ecombdimg.com','p6-aio.ecombdimg.com')+'~tplv-abc.jpeg');
  const cap=fx.makeCapture(sameUrls);
  const sh=inspectDetailShift(fx.product,fx.saved,cap,fx.saved.skippedConfigIds);
  assert.equal(sh.pure,false);
  assert.equal(sh.stationary,true);
  assert.equal(automaticShiftDraft(fx.product,fx.saved,cap),null);
 }

 // 6. 原有前插位移（shift > 0）完全不退化
 {
  const extra=Array.from({length:5},(_,i)=>makeImageUrl('promo_insert',i+1));
  const shiftedUrls=[baseUrls[0],...extra,...baseUrls.slice(1)];
  const auto=automaticShiftDraft(fx.product,fx.saved,fx.makeCapture(shiftedUrls));
  assert.equal(auto.shift.shift,5);
  assert.equal(auto.draft.start,14);
  assert.equal(auto.draft.detail.length,47);
  assert.equal(auto.draft.detail[23].role,'gap');
 }
});

test('单元 ② · 零位移非配置原位换新反例全量 fail-closed 拦截（配置图变/保护图变/换位复用/新图重复/张数增减/真错序/缺损源冲突/身份草稿草改）',()=>{
 const fx=makeUnitFixture({
  pid:'wb-576-neg',
  total:24,
  start:5,
  bands:[{count:5,gapAfter:1},{count:5,gapAfter:0}],
  manualBindings:[
   {position:5,mode:'config',configId:'wb-576-neg-c1'},
   {position:18,mode:'protect'}
  ]
 });
 const baseUrls=fx.saved.detail.map(r=>r.url);
 // 槽位：#1-#4 头，#5-#9 配置1-5（#5手绑），#10 间隔，#11-#15 配置6-10，#16-#17 尾，#18 保护，#19-#24 尾
 const assertBlocked=(name,capture,overrideProduct=fx.product,overrideSaved=fx.saved,overrideDraft=null)=>{
  const res=inspectDetailShift(overrideProduct,overrideSaved,capture,overrideSaved.skippedConfigIds||[],overrideDraft);
  assert.equal(res.pure,false,`反例「${name}」inspectDetailShift 必须拦截，但返回了 pure:true`);
  if(!overrideDraft){
   assert.throws(()=>automaticShiftDraft(overrideProduct,overrideSaved,capture),`反例「${name}」automaticShiftDraft 必须抛错拦截`);
  }
 };

 // 1. 任一配置图原位换新（包含手绑配置 #5、普通配置 #6、第二段未选配置 #15）
 for(const pos of [5,6,15]){
  const urls=[...baseUrls];
  urls[pos-1]=makeImageUrl('bad_cfg',pos);
  assertBlocked(`配置槽 #${pos} 原位换新`,fx.makeCapture(urls));
 }

 // 2. 保护图 #18 原位换新
 {
  const urls=[...baseUrls];
  urls[17]=makeImageUrl('bad_protect',18);
  assertBlocked('固定保护槽 #18 原位换新',fx.makeCapture(urls));
 }

 // 3. 两张非配置图互换位置（头↔尾、头↔头、头↔间隔）
 for(const [a,b] of [[1,24],[1,2],[1,10],[10,20]]){
  const urls=[...baseUrls];
  [urls[a-1],urls[b-1]]=[urls[b-1],urls[a-1]];
  assertBlocked(`非配置位 #${a} 与 #${b} 互换位置`,fx.makeCapture(urls));
 }

 // 4. 把已知配置图或已知非配置图复制到另一非配置位
 {
  const u1=[...baseUrls];
  u1[0]=baseUrls[5]; // 把配置 #6 复制到头图 #1
  assertBlocked('把配置图复制到头图位',fx.makeCapture(u1));

  const u2=[...baseUrls];
  u2[0]=baseUrls[1]; // 把头图 #2 复制到头图 #1
  assertBlocked('把已知非配置图复制到另一非配置位',fx.makeCapture(u2));

  const u3=[...baseUrls];
  u3[0]=makeImageUrl('shift_head',1);
  u3[1]=baseUrls[0]; // 头插新图并把原 #1 挤到 #2，同时删除原 #2
  assertBlocked('头部插删移位伪装等长换新',fx.makeCapture(u3));
 }

 // 5. 两个变化非配置槽写入同一张新图（歧义重复新图）
 {
  const urls=[...baseUrls];
  const dupNew=makeImageUrl('dup_new',99);
  urls[0]=dupNew;
  urls[23]=dupNew;
  assertBlocked('两处非配置位换为同一张新图造成歧义',fx.makeCapture(urls));
 }

 // 6. 非纯前插的总张数增减（尾部删图、尾部加图、中间插图、中间删图）
 assertBlocked('尾部删图(24→23)',fx.makeCapture(baseUrls.slice(0,-1)));
 assertBlocked('尾部加图(24→25)',fx.makeCapture([...baseUrls,makeImageUrl('tail_add',25)]));
 assertBlocked('中间插图(24→25)',fx.makeCapture([...baseUrls.slice(0,7),makeImageUrl('mid_add',8),...baseUrls.slice(7)]));
 assertBlocked('中间删图(24→23)',fx.makeCapture([...baseUrls.slice(0,9),...baseUrls.slice(10)]));

 // 7. 真错序（两个配置槽互换、工作台配置顺序调整）
 {
  const urls=[...baseUrls];
  [urls[5],urls[6]]=[urls[6],urls[5]];
  assertBlocked('配置图 #6 与 #7 真错序互换',fx.makeCapture(urls));
 }
 {
  const reordered={...fx.product,configs:[...fx.product.configs]};
  [reordered.configs[1],reordered.configs[2]]=[reordered.configs[2],reordered.configs[1]];
  const urls=[...baseUrls];
  urls[0]=makeImageUrl('valid_head',1);
  assertBlocked('工作台配置顺序变化',fx.makeCapture(urls),reordered);
 }

 // 8. 变化非配置位空图/破损/sourceConflict/key不符/人工校正标记/异常警告
 {
  const validHead=[...baseUrls];
  validHead[0]=makeImageUrl('ok_head',1);
  const badItems=[
   {name:'空图URL',mutate:c=>{c.detail[0].url='';}},
   {name:'sourceConflict=true',mutate:c=>{c.detail[0].sourceConflict=true;}},
   {name:'pending=true',mutate:c=>{c.detail[0].pending=true;}},
   {name:'key与url不符',mutate:c=>{c.detail[0].key=makeImageUrl('other_key',99);}},
   {name:'manual=true',mutate:c=>{c.manual=true;}},
   {name:'warnings含未加载',mutate:c=>{c.warnings=['存在未加载占位图'];}},
   {name:'skuImageSwitchConflict',mutate:c=>{c.skuImageSwitchConflict=true;}}
  ];
  for(const item of badItems){
   const cap=fx.makeCapture(validHead);
   item.mutate(cap);
   if(item.name==='skuImageSwitchConflict'){
    assert.throws(()=>automaticShiftDraft(fx.product,fx.saved,cap),`反例「${item.name}」必须拦截`);
   }else{
    assertBlocked(item.name,cap);
   }
  }
 }

 // 9. 商品身份变化、配置增删、草稿篡改
 {
  const urls=[...baseUrls];
  urls[0]=makeImageUrl('id_head',1);
  const cap=fx.makeCapture(urls);
  assertBlocked('商品 productId 不符',{...cap,productId:'3000000000000009999'});
  assertBlocked('店铺名不符',{...cap,shop:'英特尔官方旗舰店'});
  assertBlocked('工作台新增配置导致 bindingDiff 报错',cap,{...fx.product,configs:[...fx.product.configs,{id:'added-cfg',name:'新增配置',version:'标准版',skuId:'700999999999'}]});

  // 草稿篡改：首图偏移、删掉保护标记或把新头图改回旧图均须拦截
  const goodDraft=automaticShiftDraft(fx.product,fx.saved,cap).draft;
  assertBlocked('草稿篡改首图 start',cap,fx.product,fx.saved,{...goodDraft,start:6});
  const badSlotDraft=structuredClone(goodDraft);
  badSlotDraft.detail[17].protected=false;
  assertBlocked('草稿篡改保护位标记',cap,fx.product,fx.saved,badSlotDraft);
  const badUrlDraft=structuredClone(goodDraft);
  badUrlDraft.detail[0].url=baseUrls[0];
  assertBlocked('草稿未吸收新非配置图',cap,fx.product,fx.saved,badUrlDraft);
 }
});

// ======================== 无头 Edge 浏览器隔离测试基础设施 ========================

function buildBrowserLink({
 pid='wb-576-main',
 spu='3000000000000005761',
 name='576 隔离商品',
 total=42,
 start=9,
 bands=[{count:10,gapAfter:1},{count:10,gapAfter:0}],
 skippedCount=0,
 manualBindings=[],
 nasVersion='3'
}={}){
 const activeCount=bands.reduce((s,b)=>s+b.count,0);
 const rows=Array.from({length:activeCount},(_,i)=>({
  id:`${pid}-c${i+1}`,
  name:`配置${i+1}`,
  version:i<bands[0].count?'标准版':'进阶版',
  shortName:`配置${i+1} · 隔离样例`,
  productId:pid,
  shopId:SHOP.id,
  product:`${name} ${spu}`,
  spu,
  workspaceOrder:i,
  skuId:`700${spu.slice(-6)}${String(i+1).padStart(2,'0')}`,
  nasVersion
 }));
 const skippedIds=[];
 for(let k=0;k<skippedCount;k++){
  const sid=`${pid}-skip-${k+1}`;
  skippedIds.push(sid);
  rows.push({
   id:sid,
   name:`颜值升级包${k+1}`,
   version:'标准版',
   shortName:`颜值升级包${k+1}`,
   productId:pid,
   shopId:SHOP.id,
   product:`${name} ${spu}`,
   spu,
   workspaceOrder:activeCount+k,
   skuId:'',
   nasVersion
  });
 }
 const [product]=products(rows,SHOP);
 const rawDetail=Array.from({length:total},(_,i)=>({
  position:i+1,
  url:makeImageUrl(`${pid}_old`,i+1),
  pending:false
 }));
 const skus=rows.filter(r=>r.skuId).map((c,i)=>({
  skuId:c.skuId,
  names:[c.name],
  images:[makeImageUrl(`${pid}_sku`,i+1)]
 }));
 const specs=skus.map((s,i)=>({id:`${pid}-v${i+1}`,group:'配置',name:s.names[0],image:s.images[0]}));
 const applied=manualBindings.length
  ? applyManualBindings(product,rawDetail,start,bands,skippedIds,manualBindings)
  : null;
 const detail=applied
  ? applied.detail
  : planDetailSlots(rawDetail,start,bands).map(slot=>({...slot,configId:slot.number?rows[slot.number-1].id:null}));
 const finalManual=applied?applied.manualBindings:[];
 const record={
  schema:'doudian.detail-map.v1',
  shopId:SHOP.id,
  shop:SHOP.name,
  workbenchProductId:pid,
  productId:spu,
  doudianProductId:spu,
  spu,
  actualSpu:spu,
  detected:{productId:spu,spu,shop:SHOP.name},
  source:'表单',
  skus,
  specs,
  shared:[],
  warnings:[],
  skuImagesEnabled:true,
  loaded:total,
  pending:false,
  start,
  counts:[activeCount,0],
  layoutBands:bands,
  skippedConfigIds:skippedIds,
  ...(finalManual.length?{manualBindings:finalManual}:{}),
  bindingConfigs:rows.map(({id})=>({id})),
  detail,
  version:'1',
  nasVersion:'1',
  updatedAt:'2026-12-28T06:30:00Z',
  updatedByName:'离线样例',
  confirmedAt:'2026-12-28T06:30:00Z',
  reviewedDifferences:true
 };
 // liveOnline 代表线上抖店当前真实详情图与规格图状态，严格复刻 eb4340e1 WorkbenchReader.cs 预检逻辑。
 const liveOnline={
  urls:detail.map(r=>r.url),
  skus:structuredClone(skus),
  specs:structuredClone(specs),
  skuImagesEnabled:true,
  skuImageSwitchConflict:false,
  extraHardBlockers:[]
 };
 return {pid,spu,rows,record,liveOnline};
}

async function openHarness(browser,linksSpec){
 const links=linksSpec.map(spec=>buildBrowserLink(spec));
 const rows=links.flatMap(l=>l.rows);
 const records=Object.fromEntries(links.map(l=>[l.pid,l.record]));
 const onlineByPid=Object.fromEntries(links.map(l=>[l.pid,l.liveOnline]));
 const primaryPid=links[0].pid;

 const page=await browser.newPage({viewport:{width:1440,height:900}});
 page.setDefaultTimeout(8000);
 await page.route('**/*',route=>{
  const u=new URL(route.request().url());
  if(u.origin==='https://fixture.invalid'){
   if(u.pathname==='/'){
    return route.fulfill({
     contentType:'text/html',
     body:'<!doctype html><meta charset="utf-8"><div class="product-heading"><button id="edit-product"></button></div><div id="workspace-tools"><nav class="nav"><button id="global-batch-open"></button></nav></div>'
    });
   }
   if(/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(u.pathname)){
    return route.fulfill({path:fileURLToPath(new URL('../public'+u.pathname,import.meta.url))});
   }
  }
  if(u.hostname.endsWith('ecombdimg.com')){
   return route.fulfill({
    contentType:'image/svg+xml',
    body:'<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#2d5a88"/></svg>'
   });
  }
  return route.abort();
 });
 await page.goto('https://fixture.invalid');

 await page.evaluate(async init=>{
  const {install}=await import('/workbench/detail-map-ui.js');
  const {replaceImageKey}=await import('/workbench/detail-replace-model.js');
  const x=window.fx={
   shop:init.shop,
   primaryPid:init.primaryPid,
   rows:init.rows,
   remoteRows:null,
   relations:[],
   records:init.records,
   onlineByPid:init.onlineByPid,
   dirtyIds:[],
   intents:[],
   calls:[],
   allowed:true,
   actor:'tester-576',
   failWritePids:{},
   staleReadPids:{},
   taskConflictPid:'',
   repeatDriftOnce:{},
   toast:'',
   store:null,
   jobId:''
  };

  install({
   product:()=>x.primaryPid,
   shop:()=>x.shop,
   account:()=>x.actor,
   allowed:()=>x.allowed,
   readFullConfigs:()=>structuredClone(x.rows),
   readDirtyDraftIds:()=>[...x.dirtyIds],
   renderReplaceAssets:async({workbenchProductId,targets,batchId})=>{
    const assets=new Map();
    const rec=x.records[workbenchProductId]||x.records[x.primaryPid];
    for(const t of targets){
     for(const kind of ['detail','sku']){
      const isDetail=kind==='detail';
      if(isDetail?!t.wantDetail:!t.wantSku)continue;
      const hash=(isDetail?'a':'b').repeat(64);
      assets.set(`${kind}:${t.configId}`,{
       kind,
       width:isDetail?1000:1400,
       height:isDetail?1396:1400,
       bytes:2048,
       mime:'image/png',
       sha256:hash,
       base64:'YWJj',
       fileName:`${kind}_${t.position}_${t.configId}.png`,
       ...(batchId?{batchId,shopId:x.shop.id,productId:workbenchProductId,spu:rec?.spu||'',configId:t.configId,skuId:t.skuId||''}:{})
      });
     }
    }
    return assets;
   },
   readIndex:async(_,options)=>{
    const src=(options?.forceFresh&&x.remoteRows)?x.remoteRows:x.rows;
    return {summaries:structuredClone(src)};
   },
   toast:s=>{x.toast=s;},
   cooldownMs:0,
   invoke:async req=>{
    x.calls.push(structuredClone(req));
    const pid=req.workbenchProductId;
    const rec=x.records[pid];
    const online=x.onlineByPid[pid];
    switch(req.action){
     case 'runtime-info':
      return {mode:'formal-local-beta',storage:'nas',acceptance:false,appVersion:'0.2.98'};
     case 'relations':
      return structuredClone(x.relations);
     case 'read-preset':
      return null;
     case 'replace-read-intents':
      return {intents:structuredClone(x.intents)};
     case 'read-many':
      return {records:structuredClone(x.records)};
     case 'read':
      return structuredClone(typeof x.staleReadPids[pid]==='object'&&x.staleReadPids[pid]?x.staleReadPids[pid]:rec);
     case 'replace-stage-asset':
      return {ok:true,fileName:req.fileName,sha256:req.sha256};
     case 'replace-cleanup-staging':
     case 'replace-clear-intent':
      return {ok:true};
     case 'probe-login':
      return {logged:true,shop:x.shop.name,hasProfile:true};
     case 'open-reader-batch':
      return {batchId:'batch-576'};
     case 'close-reader-batch':
      return {closed:true};
     case 'background':{
      if(!online)throw Error('缺少模拟线上数据 '+pid);
      if(x.onBackgroundHook)x.onBackgroundHook(pid);
      return {
       schema:'doudian.detail-map.v1',
       shop:x.shop.name,
       productId:rec.productId,
       spu:rec.spu,
       detected:{productId:rec.productId,spu:rec.spu,shop:x.shop.name},
       source:'表单',
       skus:structuredClone(online.skus),
       specs:structuredClone(online.specs),
       shared:[],
       warnings:[],
       skuImagesEnabled:online.skuImagesEnabled,
       skuImageSwitchConflict:Boolean(online.skuImageSwitchConflict),
       loaded:online.urls.length,
       pending:false,
       detail:online.urls.map((url,i)=>({position:i+1,url,pending:false}))
      };
     }
     case 'replace-takeover':{
      // 100% 复刻 eb4340e1 WorkbenchReader.cs 预检逻辑（含仅 SKU 时不返回 driftCandidate）
      const detailOps=req.detailOps||[];
      const skuOps=req.skuOps||[];
      const expectedKeys=(req.expectedDetailKeys||[]).map(replaceImageKey);
      const liveUrls=online.urls;
      const liveKeys=liveUrls.map(replaceImageKey);
      const blockers=[...(online.extraHardBlockers||[])];
      let otherBlockersCount=blockers.length;
      let detailKeyMismatchOnly=false;

      if(detailOps.length>0||skuOps.length>0){
       if(expectedKeys.length===0||liveKeys.length!==expectedKeys.length){
        blockers.push(`详情图总数已变更（原 ${expectedKeys.length} 张，现 ${liveKeys.length} 张），请去「详情图定位」重新定位`);
        otherBlockersCount++;
       }else{
        let reported=false;
        for(let i=0;i<liveKeys.length;i++){
         if(liveKeys[i]!==expectedKeys[i]&&!reported){
          blockers.push(`详情图第 ${i+1} 张与本地定位不一致（图序已变动），请先重新定位`);
          detailKeyMismatchOnly=true;
          reported=true;
         }
        }
       }
      }
      if(blockers.length>0){
       const canEmitDrift=detailOps.length>0&&detailKeyMismatchOnly&&otherBlockersCount===0&&
        liveKeys.length>0&&liveKeys.length===expectedKeys.length;
       const out={status:'blocked',stage:'preflight',blockers};
       if(canEmitDrift){
        out.driftCandidate={
         liveDetailItems:liveUrls.map((url,i)=>({position:i+1,url,key:liveKeys[i],sourceConflict:false}))
        };
       }
       // 若开启二次漂移模拟，第一次阻断后在下次预检前再改一张非配置图，用于验证 shiftAttempted 不死循环。
       if(x.repeatDriftOnce[pid]&&!online._repeatedOnce){
        online._repeatedOnce=true;
        online._nextRepeatUrl=liveUrls[0].replace('.png','-repeat2.png');
       }
       if(x.onPreflightBlockHook)x.onPreflightBlockHook(pid);
       return out;
      }

      // 执行写入：仅替换本次 detailOps 指定的配置槽位与 skuOps 指定的规格槽位，绝不碰任何非配置槽！
      const beforeDetailKeys=[...liveKeys];
      const nextUrls=[...liveUrls];
      const detailReplaced=detailOps.map(op=>{
       const newUrl=`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_replaced_slot${op.position}.png`;
       nextUrls[op.position-1]=newUrl;
       return {position:op.position,oldKey:beforeDetailKeys[op.position-1],newUrl,newKey:replaceImageKey(newUrl)};
      });
      const expectedSkus=online.skus.map((s,i)=>({skuId:s.skuId,specDetailIds:[online.specs[i].id]}));
      const skuReplaced=skuOps.map(op=>{
       const spec=online.specs[op.specIndex];
       const oldImgKey=replaceImageKey(spec.image);
       const newImgUrl=`https://p3-aio.ecombdimg.com/ecom-shop-material/${pid}_replaced_sku_${op.specIndex}.png`;
       const newImgKey=replaceImageKey(newImgUrl);
       spec.image=newImgUrl;
       online.skus[op.specIndex].images=[newImgUrl];
       return {skuId:expectedSkus[op.specIndex].skuId,specValueId:spec.id,oldImgKey,newImgKey};
      });
      online.urls=nextUrls;
      online.lastCommit={urls:nextUrls,expectedSkus,skuReplaced};
      return {
       status:'submitted_by_user',
       exposedToUser:true,
       beforeDetailKeys,
       afterDetailKeys:nextUrls.map(replaceImageKey),
       detailReplaced,
       skuReplaced,
       expectedSkus,
       expectedSkuIds:expectedSkus.map(s=>s.skuId)
      };
     }
     case 'replace-reconcile':{
      const {urls,expectedSkus}=online.lastCommit;
      const groups=[{
       name:'配置',
       values:online.specs.map(sp=>({id:sp.id,name:sp.name,hasImg:true,imgKey:replaceImageKey(sp.image)}))
      }];
      return {
       ready:true,
       shop:x.shop.name,
       routeId:rec.productId,
       originProductId:rec.productId,
       auditStatus:'normal',
       formCleanliness:{readable:true,modifiedFields:[],errorFields:[]},
       liveDescEqualsOrigin:true,
       detailItems:urls.map(url=>({url})),
       originSpecGroups:groups,
       formSpecGroups:groups,
       originSkus:expectedSkus,
       formSkus:expectedSkus
      };
     }
     case 'save':{
      if(x.staleReadPids[pid]===true)x.staleReadPids[pid]=structuredClone(rec);
      if(req.expectedVersion!==rec.nasVersion||x.failWritePids[pid]){
       throw Error('{"code":"VERSION_CONFLICT","status":409}');
      }
      const nextVer=String(Number(req.expectedVersion)+1);
      const stored={
       ...structuredClone(req.map),
       version:nextVer,
       nasVersion:nextVer,
       updatedByName:'离线样例',
       updatedAt:'2026-12-30T08:00:00Z'
      };
      if(x.taskConflictPid===pid&&req.sourceKind==='auto_realign'&&x.store&&x.jobId){
       const curJob=await x.store.getJob(x.jobId);
       const targetRow=curJob.links.find(l=>l.workbenchProductId===pid);
       if(targetRow)targetRow.receipt={concurrentProtected:true};
       await x.store.saveJob(curJob);
      }
      x.records[pid]=stored;
      // 若模拟二次漂移：auto_realign 刚保存完，线上又变了 1 张非配置图
      if(req.sourceKind==='auto_realign'&&online._nextRepeatUrl){
       online.urls[0]=online._nextRepeatUrl;
       delete online._nextRepeatUrl;
      }
      return {
       stored:structuredClone(stored),
       backfill:{urlUpdated:false,spuUpdated:false,urlSkipped:'local-only',spuSkipped:'local-only'}
      };
     }
     default:
      throw Error('未授权模拟请求：'+req.action);
    }
   }
  });
  x.el=id=>[...document.querySelectorAll('div')].find(d=>d.shadowRoot).shadowRoot.getElementById(id);
  await document.getElementById('doudian-detail-map-open').onclick();
 },{shop:SHOP,primaryPid,rows,records,onlineByPid});

 return page;
}

async function createAndOpenReplaceJob(page,{linkPlansSpec,autoPublish=true,batchId=null}){
 await page.evaluate(()=>window.fx.el('dd-close-foot').onclick());
 await page.evaluate(async({linkPlansSpec,autoPublish,batchId})=>{
  const x=window.fx;
  const {products}=await import('/workbench/detail-map-model.js');
  const {buildFrozenLinkPlan,createReplaceJob,stableDigest}=await import('/workbench/detail-replace-model.js');
  const {createReplaceStore}=await import('/workbench/detail-replace-store.js');

  const prods=products(x.rows,x.shop);
  const plans=[];
  for(const spec of linkPlansSpec){
   const prod=prods.find(p=>p.workbenchProductId===spec.pid);
   const rec=x.records[spec.pid];
   const cfgs=x.rows.filter(r=>r.productId===spec.pid);
   const plan=buildFrozenLinkPlan({
    product:prod,
    fullConfigs:cfgs,
    savedRecord:rec,
    candidate:{allConfigs:false,configIds:spec.configIds},
    wantDetail:spec.wantDetail,
    wantSku:spec.wantSku
   });
   if(!plan.eligible)throw Error(`建任务失败(${spec.pid}): ${plan.blockedReasons.join('；')}`);
   if(spec.corruptMissingNasVersion){
    plan.frozenBasis.configOrder[0].nasVersion='';
    plan.frozenDigest=stableDigest(plan.frozenBasis);
   }
   plans.push(plan);
  }
  const job=createReplaceJob({
   shopId:x.shop.id,
   shop:x.shop.name,
   mode:'phase2-grayscale',
   plans,
   wantDetail:linkPlansSpec.some(s=>s.wantDetail),
   wantSku:linkPlansSpec.some(s=>s.wantSku),
   title:'576 隔离验收任务'
  });
  if(batchId)job.batchId=batchId;
  for(let i=0;i<linkPlansSpec.length;i++){
   const spec=linkPlansSpec[i];
   if(spec.batchProof){
    job.links[i].batchProof=job.links[i].targets.map(t=>({
     configId:t.configId,skuId:t.skuId,detail:'a'.repeat(64),sku:'b'.repeat(64)
    }));
   }
   if(spec.initialStatus)job.links[i].status=spec.initialStatus;
   if(spec.initialBlockers)job.links[i].blockers=spec.initialBlockers;
   if(spec.initialLiveDriftSnapshot)job.links[i].liveDriftSnapshot=spec.initialLiveDriftSnapshot;
   if(spec.initialShiftAttempted)job.links[i].shiftAttempted=true;
   if(spec.initialCommitIntent)job.links[i].commitIntent=spec.initialCommitIntent;
  }
  x.store=createReplaceStore(x.shop.id);
  x.jobId=job.jobId;
  await x.store.saveJob(job);
  await window.openDoudianReplaceTasks([]);
  const cb=x.el('ddr-auto-publish');
  if(cb.checked!==autoPublish){
   cb.checked=autoPublish;
   cb.dispatchEvent(new Event('change'));
  }
 },{linkPlansSpec,autoPublish,batchId});
}

test('实机 Playwright ① · 三种图种（仅详情 / 仅 SKU / 详情+SKU）× 自动发布开/关两态，非配置原位换新自动更新定位并零覆盖续换',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());

 const matrix=[
  {name:'仅详情图 · 自动发布开',wantDetail:true,wantSku:false,autoPublish:true,changedPos:[1,19,42]},
  {name:'仅详情图 · 自动发布关',wantDetail:true,wantSku:false,autoPublish:false,changedPos:[2,19]},
  {name:'仅 SKU 图 · 自动发布开（eb4340e1 无 driftCandidate）',wantDetail:false,wantSku:true,autoPublish:true,changedPos:[1,42]},
  {name:'仅 SKU 图 · 自动发布关（eb4340e1 无 driftCandidate）',wantDetail:false,wantSku:true,autoPublish:false,changedPos:[19,35]},
  {name:'详情+SKU 组合（含 batchProof）· 自动发布开',wantDetail:true,wantSku:true,autoPublish:true,changedPos:[1,19,42],withProof:true},
  {name:'详情+SKU 组合（含 batchProof）· 自动发布关',wantDetail:true,wantSku:true,autoPublish:false,changedPos:[3,41],withProof:true}
 ];

 for(const sc of matrix){
  await t.test(sc.name,async t=>{
   const page=await openHarness(browser,[{pid:'wb-kind',spu:'3000000000000005762',skippedCount:1}]);
   t.after(()=>page.close());
   // 模拟线上仅非配置槽位原位换新，全部配置槽（含未选配置）原位未变
   await page.evaluate(({changedPos})=>{
    const online=window.fx.onlineByPid['wb-kind'];
    for(const pos of changedPos){
     online.urls[pos-1]=`https://p6-aio.ecombdimg.com/ecom-shop-material/live_noncfg_${pos}.png`;
    }
   },{changedPos:sc.changedPos});

   await createAndOpenReplaceJob(page,{
    autoPublish:sc.autoPublish,
    batchId:sc.withProof?'batch:gigabyte:576':null,
    linkPlansSpec:[{
     pid:'wb-kind',
     configIds:['wb-kind-c1','wb-kind-c11'],
     wantDetail:sc.wantDetail,
     wantSku:sc.wantSku,
     batchProof:Boolean(sc.withProof)
    }]
   });

   await page.locator('#ddr-run').click();
   await page.waitForFunction(()=>!window.detailMapReplaceRunning());

   const res=await page.evaluate(async()=>{
    const x=window.fx;
    const job=await x.store.getJob(x.jobId);
    const link=job.links[0];
    const takeovers=x.calls.filter(c=>c.action==='replace-takeover');
    const saves=x.calls.filter(c=>c.action==='save').map(c=>c.sourceKind);
    const bgCalls=x.calls.filter(c=>c.action==='background').length;
    return {
     status:link.status,
     shiftAttempted:link.shiftAttempted,
     wantDetail:link.wantDetail,
     wantSku:link.wantSku,
     requestedConfigIds:link.requestedConfigIds,
     batchProofLen:link.batchProof?.length||0,
     takeovers:takeovers.map(c=>({
      autoPublish:c.autoPublish,
      detailPos:c.detailOps.map(o=>o.position),
      skuSpecIdx:c.skuOps.map(o=>o.specIndex)
     })),
     saves,
     bgCalls,
     record:x.records['wb-kind'],
     onlineUrls:x.onlineByPid['wb-kind'].urls
    };
   });

   assert.equal(res.status,LINK_STATES.committed,JSON.stringify(res));
   assert.equal(res.shiftAttempted,true);
   assert.equal(res.wantDetail,sc.wantDetail);
   assert.equal(res.wantSku,sc.wantSku);
   assert.deepEqual(res.requestedConfigIds,['wb-kind-c1','wb-kind-c11']);
   if(sc.withProof)assert.equal(res.batchProofLen,2);
   assert.equal(res.bgCalls,1,'仅应补采 1 次');
   assert.deepEqual(res.saves,sc.wantDetail?['auto_realign','replace_commit']:['auto_realign']);
   assert.equal(res.takeovers.length,2,'第 1 次预检拦截，自动更新定位后第 2 次续换成功');
   for(const tk of res.takeovers){
    assert.equal(tk.autoPublish,sc.autoPublish,'自动发布开关状态必须严格沿用');
    assert.deepEqual(tk.detailPos,sc.wantDetail?[9,20]:[]);
    assert.deepEqual(tk.skuSpecIdx,sc.wantSku?[0,10]:[]);
   }
   // 核验新非配置图 0 覆盖：线上与最新定位记录均完整保留线上新非配置图，选中的配置槽按图种正确更新
   for(const pos of sc.changedPos){
    const expectedKey=replaceImageKey(`https://p6-aio.ecombdimg.com/ecom-shop-material/live_noncfg_${pos}.png`);
    assert.equal(replaceImageKey(res.onlineUrls[pos-1]),expectedKey,`线上第 ${pos} 张新非配置图绝不可被覆盖`);
    assert.equal(replaceImageKey(res.record.detail[pos-1].url),expectedKey,`定位记录第 ${pos} 张应已更新为线上新非配置图`);
   }
   if(sc.wantDetail){
    assert.match(res.onlineUrls[8],/replaced_slot9/);
    assert.match(res.onlineUrls[19],/replaced_slot20/);
    assert.match(res.onlineUrls[9],/wb-kind_old-10/,'未选配置 c2 不得被改动');
   }else{
    assert.match(res.onlineUrls[8],/wb-kind_old-9/,'仅 SKU 任务不得改动任何详情图');
   }
  });
 }
});

test('实机 Playwright ② · 旧已阻断任务续跑与单条重试（原预检文案 / 带 liveDriftSnapshot 历史文案 / 仅 SKU 旧任务）',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());

 const oldCases=[
  {
   name:'旧任务（原预检阻断文案）· 底部继续换图',
   wantDetail:true,wantSku:true,trigger:'continue',
   blockers:['详情图第 1 张与本地定位不一致（图序已变动），请先重新定位'],
   withSnapshot:false
  },
  {
   name:'旧任务（非配置图变更文案 + liveDriftSnapshot）· 单条行内重试',
   wantDetail:true,wantSku:false,trigger:'row-retry',
   blockers:['非配置图位置已变更（第 1 张（头图）），已拦截；请去「详情图定位」重新定位'],
   withSnapshot:true
  },
  {
   name:'旧任务（仅 SKU 原预检阻断文案）· 单条行内重试',
   wantDetail:false,wantSku:true,trigger:'row-retry',
   blockers:['详情图第 42 张与本地定位不一致（图序已变动），请先重新定位'],
   withSnapshot:false
  }
 ];

 for(const oc of oldCases){
  await t.test(oc.name,async t=>{
   const page=await openHarness(browser,[{pid:'wb-old',spu:'3000000000000005763'}]);
   t.after(()=>page.close());
   const snapshotItems=await page.evaluate(()=>{
    const online=window.fx.onlineByPid['wb-old'];
    online.urls[0]='https://p6-aio.ecombdimg.com/ecom-shop-material/old_task_head1.png';
    online.urls[41]='https://p6-aio.ecombdimg.com/ecom-shop-material/old_task_tail42.png';
    return online.urls.map((url,i)=>({position:i+1,url,sourceConflict:false}));
   });

   await createAndOpenReplaceJob(page,{
    autoPublish:true,
    linkPlansSpec:[{
     pid:'wb-old',
     configIds:['wb-old-c2'],
     wantDetail:oc.wantDetail,
     wantSku:oc.wantSku,
     initialStatus:LINK_STATES.blocked,
     initialBlockers:oc.blockers,
     ...(oc.withSnapshot?{initialLiveDriftSnapshot:{source:'preflight',capturedAt:Date.now(),liveDetailItems:snapshotItems}}:{})
    }]
   });

   if(oc.trigger==='continue'){
    assert.equal(await page.locator('#ddr-run').innerText(),'继续换图');
    await page.locator('#ddr-run').click();
   }else{
    await page.locator('.dd-replace-act-btn').filter({hasText:/^重试$/}).first().click();
   }
   await page.waitForFunction(()=>!window.detailMapReplaceRunning());

   const res=await page.evaluate(async()=>{
    const x=window.fx;
    const job=await x.store.getJob(x.jobId);
    return {
     status:job.links[0].status,
     saves:x.calls.filter(c=>c.action==='save').map(c=>c.sourceKind),
     takeovers:x.calls.filter(c=>c.action==='replace-takeover').length,
     headUrl:x.records['wb-old'].detail[0].url,
     tailUrl:x.records['wb-old'].detail[41].url
    };
   });
   assert.equal(res.status,LINK_STATES.committed,JSON.stringify(res));
   assert.equal(res.takeovers,2);
   assert.deepEqual(res.saves,oc.wantDetail?['auto_realign','replace_commit']:['auto_realign']);
   assert.match(res.headUrl,/old_task_head1/);
   assert.match(res.tailUrl,/old_task_tail42/);
  });
 }
});

test('实机 Playwright ③ · 批量多链混排队列（正常链 + 非配置原位换新链 + 仅 SKU 非配置换新链 + 前插位移链 + 真异常链）互不阻塞且二次运行零重复',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await openHarness(browser,[
  {pid:'q-normal',spu:'3000000000000005770',name:'正常链'},
  {pid:'q-inplace',spu:'3000000000000005771',name:'非配置原位换新链',skippedCount:1,manualBindings:[{position:9,mode:'config',configId:'q-inplace-c1'},{position:32,mode:'protect'}]},
  {pid:'q-sku-inplace',spu:'3000000000000005772',name:'仅SKU非配置换新链'},
  {pid:'q-shift',spu:'3000000000000005773',name:'前插位移链'},
  {pid:'q-bad',spu:'3000000000000005774',name:'真异常链'}
 ]);
 t.after(()=>page.close());

 await page.evaluate(()=>{
  const on=window.fx.onlineByPid;
  // q-inplace: 头图 #1 + 中间间隔 #19 + 尾图 #42 换新（全部配置与保护槽 #32 未变）
  on['q-inplace'].urls[0]='https://p6-aio.ecombdimg.com/ecom-shop-material/q_inplace_head1.png';
  on['q-inplace'].urls[18]='https://p6-aio.ecombdimg.com/ecom-shop-material/q_inplace_gap19.png';
  on['q-inplace'].urls[41]='https://p6-aio.ecombdimg.com/ecom-shop-material/q_inplace_tail42.png';
  // q-sku-inplace: 尾图 #42 换新
  on['q-sku-inplace'].urls[41]='https://p6-aio.ecombdimg.com/ecom-shop-material/q_sku_tail42.png';
  // q-shift: 头部插入 7 张活动图（42 → 49，整段后移 +7）
  const baseShift=on['q-shift'].urls;
  const extras=Array.from({length:7},(_,i)=>`https://p6-aio.ecombdimg.com/ecom-shop-material/q_shift_add_${i+1}.png`);
  on['q-shift'].urls=[baseShift[0],...extras,...baseShift.slice(1)];
  // q-bad: 1 张未选配置图 c5 (#13) 换新 → 真异常必须拦截
  on['q-bad'].urls[12]='https://p6-aio.ecombdimg.com/ecom-shop-material/q_bad_cfg5_changed.png';
 });

 await createAndOpenReplaceJob(page,{
  autoPublish:true,
  linkPlansSpec:[
   {pid:'q-normal',configIds:['q-normal-c1'],wantDetail:true,wantSku:true},
   {pid:'q-inplace',configIds:['q-inplace-c1','q-inplace-c11'],wantDetail:true,wantSku:true},
   {pid:'q-sku-inplace',configIds:['q-sku-inplace-c2'],wantDetail:false,wantSku:true},
   {pid:'q-shift',configIds:['q-shift-c1','q-shift-c11'],wantDetail:true,wantSku:true},
   {pid:'q-bad',configIds:['q-bad-c1'],wantDetail:true,wantSku:true}
  ]
 });

 await page.locator('#ddr-run').click();
 await page.waitForFunction(()=>!window.detailMapReplaceRunning(),null,{timeout:20000});

 const firstPass=await page.evaluate(async()=>{
  const x=window.fx;
  const job=await x.store.getJob(x.jobId);
  const byPid=pid=>({
   status:job.links.find(l=>l.workbenchProductId===pid).status,
   shiftAttempted:Boolean(job.links.find(l=>l.workbenchProductId===pid).shiftAttempted),
   saves:x.calls.filter(c=>c.action==='save'&&c.workbenchProductId===pid).map(c=>c.sourceKind),
   takeovers:x.calls.filter(c=>c.action==='replace-takeover'&&c.workbenchProductId===pid).map(c=>({
    detailPos:c.detailOps.map(o=>o.position),
    skuIdx:c.skuOps.map(o=>o.specIndex)
   }))
  });
  return {
   normal:byPid('q-normal'),
   inplace:byPid('q-inplace'),
   skuInplace:byPid('q-sku-inplace'),
   shift:byPid('q-shift'),
   bad:byPid('q-bad'),
   inplaceOnline:x.onlineByPid['q-inplace'].urls,
   inplaceRecord:x.records['q-inplace'],
   shiftStart:x.records['q-shift'].start,
   totalCalls:x.calls.length
  };
 });

 assert.equal(firstPass.normal.status,LINK_STATES.committed);
 assert.deepEqual(firstPass.normal.saves,['replace_commit']);
 assert.deepEqual(firstPass.normal.takeovers,[{detailPos:[9],skuIdx:[0]}]);

 assert.equal(firstPass.inplace.status,LINK_STATES.committed);
 assert.equal(firstPass.inplace.shiftAttempted,true);
 assert.deepEqual(firstPass.inplace.saves,['auto_realign','replace_commit']);
 assert.deepEqual(firstPass.inplace.takeovers,[
  {detailPos:[9,20],skuIdx:[0,10]},
  {detailPos:[9,20],skuIdx:[0,10]}
 ]);
 assert.match(firstPass.inplaceOnline[0],/q_inplace_head1/);
 assert.match(firstPass.inplaceOnline[18],/q_inplace_gap19/);
 assert.match(firstPass.inplaceOnline[41],/q_inplace_tail42/);
 assert.equal(firstPass.inplaceRecord.detail[31].protected,true,'手工保护位完整保留');

 assert.equal(firstPass.skuInplace.status,LINK_STATES.committed);
 assert.equal(firstPass.skuInplace.shiftAttempted,true);
 assert.deepEqual(firstPass.skuInplace.saves,['auto_realign']);
 assert.deepEqual(firstPass.skuInplace.takeovers,[
  {detailPos:[],skuIdx:[1]},
  {detailPos:[],skuIdx:[1]}
 ]);

 assert.equal(firstPass.shift.status,LINK_STATES.committed);
 assert.equal(firstPass.shift.shiftAttempted,true);
 assert.equal(firstPass.shiftStart,16);
 assert.deepEqual(firstPass.shift.saves,['auto_realign','replace_commit']);
 assert.deepEqual(firstPass.shift.takeovers,[
  {detailPos:[9,20],skuIdx:[0,10]},
  {detailPos:[16,27],skuIdx:[0,10]}
 ]);

 assert.equal(firstPass.bad.status,LINK_STATES.blocked);
 assert.equal(firstPass.bad.shiftAttempted,true);
 assert.deepEqual(firstPass.bad.saves,[],'真异常链 0 定位写入');
 assert.equal(firstPass.bad.takeovers.length,1,'真异常链仅执行 1 次写前预检，0 换图写入');

 // 再次点击「继续换图」：4 条已发布链零重传，真异常链（shiftAttempted: true）零补采、零定位写入、零换图写入
 const beforeSecond=await page.evaluate(()=>({
  takeovers:window.fx.calls.filter(c=>c.action==='replace-takeover').length,
  backgrounds:window.fx.calls.filter(c=>c.action==='background').length,
  saves:window.fx.calls.filter(c=>c.action==='save').length
 }));
 await page.locator('#ddr-run').click();
 await page.waitForFunction(()=>!window.detailMapReplaceRunning());
 const afterSecond=await page.evaluate(()=>({
  takeovers:window.fx.calls.filter(c=>c.action==='replace-takeover').length,
  backgrounds:window.fx.calls.filter(c=>c.action==='background').length,
  saves:window.fx.calls.filter(c=>c.action==='save').length
 }));
 assert.deepEqual(afterSecond,beforeSecond,'二次点击继续换图严禁重传已发布链或对已尝试链死循环');
});

test('实机 Playwright ④ · 全部反例端到端拦截（0 定位写入、0 换图写入、二次漂移不循环、防重/并发/版本/草稿/审核硬拦）',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());

 const negativeScenarios=[
  'unselected_config_changed',
  'nonconfig_swapped',
  'config_copied_to_nonconfig',
  'tail_deleted',
  'config_version_changed',
  'mid_realign_config_version_changed',
  'missing_config_nas_version',
  'missing_record_nas_version',
  'dirty_draft',
  'relation_changed',
  'extra_hard_blocker_review',
  'cas_conflict_409',
  'stale_readback',
  'concurrent_task_conflict',
  'disk_commit_intent_lock',
  'cross_task_active_lock',
  'repeat_drift_no_loop'
 ];

 for(const kind of negativeScenarios){
  await t.test(kind,async t=>{
   const linksInit=[
    {pid:'wb-neg',spu:'3000000000000005780',nasVersion:kind==='missing_config_nas_version'?'':'3'},
    ...(kind==='relation_changed'?[{pid:'wb-orig-rel',spu:'3000000000000005999',name:'主链原品'}]:[])
   ];
   const page=await openHarness(browser,linksInit);
   t.after(()=>page.close());

   await page.evaluate(kind=>{
    const x=window.fx;
    const on=x.onlineByPid['wb-neg'];
    // 默认先制造合法的头图换新，再叠加对应反例触发条件
    on.urls[0]='https://p6-aio.ecombdimg.com/ecom-shop-material/neg_head1.png';
    if(kind==='unselected_config_changed'){
     on.urls[0]=x.records['wb-neg'].detail[0].url;
     on.urls[13]='https://p6-aio.ecombdimg.com/ecom-shop-material/neg_unselected_c6.png';
    }
    if(kind==='nonconfig_swapped'){
     on.urls[0]=x.records['wb-neg'].detail[41].url;
     on.urls[41]=x.records['wb-neg'].detail[0].url;
    }
    if(kind==='config_copied_to_nonconfig'){
     on.urls[0]=x.records['wb-neg'].detail[8].url;
    }
    if(kind==='tail_deleted'){
     on.urls[0]=x.records['wb-neg'].detail[0].url;
     on.urls.pop();
    }
    if(kind==='missing_record_nas_version'){
     delete x.records['wb-neg'].nasVersion;
    }
    if(kind==='extra_hard_blocker_review'){
     on.extraHardBlockers=['当前商品审核状态为 under_review，禁止叠加自动换图'];
    }
    if(kind==='cas_conflict_409'){
     x.failWritePids['wb-neg']=true;
    }
    if(kind==='stale_readback'){
     x.staleReadPids['wb-neg']=true;
    }
    if(kind==='concurrent_task_conflict'){
     x.taskConflictPid='wb-neg';
    }
    if(kind==='disk_commit_intent_lock'){
     // 在预检拦截后、进入自动更新定位前注入晚到的未核销防重记录，验证 checkShiftLocks 零写入停队
     x.onPreflightBlockHook=pid=>{
      x.intents=[{workbenchProductId:pid,doudianProductId:'3000000000000005780',jobId:'other-job'}];
     };
    }
    if(kind==='mid_realign_config_version_changed'){
     // 补采期间远端配置版本升级，验证 realignBeforeRetry 复核拦截 0 写入
     x.onBackgroundHook=()=>{
      x.remoteRows=structuredClone(x.rows).map(r=>r.id==='wb-neg-c2'?{...r,nasVersion:'4'}:r);
     };
    }
    if(kind==='repeat_drift_no_loop'){
     x.repeatDriftOnce['wb-neg']=true;
    }
   },kind);

   await createAndOpenReplaceJob(page,{
    autoPublish:true,
    linkPlansSpec:[{
     pid:'wb-neg',
     configIds:['wb-neg-c1'],
     wantDetail:true,
     wantSku:true
    }]
   });

   // 建任务后再模拟远端配置版本变化、未保存草稿、主备关系变化或跨任务在途锁
   await page.evaluate(async kind=>{
    const x=window.fx;
    if(kind==='config_version_changed'){
     x.remoteRows=structuredClone(x.rows).map(r=>r.id==='wb-neg-c2'?{...r,nasVersion:'4'}:r);
    }
    if(kind==='dirty_draft'){
     x.dirtyIds=['wb-neg-c1'];
    }
    if(kind==='relation_changed'){
     x.relations=[{shopId:x.shop.id,backupKey:'wb-neg',originalKey:'wb-orig-rel',productId:'3000000000000005780',originalSpu:'3000000000000005999'}];
    }
    if(kind==='cross_task_active_lock'){
     const otherJob=await x.store.getJob(x.jobId);
     otherJob.id=otherJob.jobId='other-active-job-576';
     otherJob.links[0].status='under_review';
     otherJob.links[0].commitIntent={operationId:'op-other'};
     await x.store.saveJob(otherJob);
    }
   },kind);

   await page.locator('#ddr-run').click();
   await page.waitForFunction(()=>!window.detailMapReplaceRunning());

   const res=await page.evaluate(async()=>{
    const x=window.fx;
    const job=await x.store.getJob(x.jobId);
    const link=job.links[0];
    return {
     status:link.status,
     shiftAttempted:Boolean(link.shiftAttempted),
     blockers:link.blockers,
     receipt:link.receipt,
     paused:Boolean(job.paused),
     saves:x.calls.filter(c=>c.action==='save').map(c=>c.sourceKind),
     bgCalls:x.calls.filter(c=>c.action==='background').length,
     takeovers:x.calls.filter(c=>c.action==='replace-takeover').length,
     reconciles:x.calls.filter(c=>c.action==='replace-reconcile').length,
     recordVersion:x.records['wb-neg'].nasVersion
    };
   });

   // 全部反例：0 换图写入（0 reconcile）
   assert.equal(res.reconciles,0,`反例 ${kind} 严禁进入真实换图提交`);
   if(kind==='concurrent_task_conflict'){
    assert.equal(res.receipt?.concurrentProtected,true,'单行 CAS 必须保护并发写入的任务行不被覆盖');
    return;
   }
   assert.equal(res.status,LINK_STATES.blocked,`反例 ${kind} 必须停留在 blocked`);
   if(kind==='repeat_drift_no_loop'){
    // 第 1 次更新定位后再次漂移：仅做 1 次 background + 1 次 auto_realign，绝不循环第 2 次更新
    assert.equal(res.bgCalls,1);
    assert.deepEqual(res.saves,['auto_realign']);
    assert.equal(res.takeovers,2);
    assert.equal(res.shiftAttempted,true);
    return;
   }
   if(kind==='cas_conflict_409'||kind==='stale_readback'){
    assert.deepEqual(res.saves,['auto_realign']);
    assert.equal(res.takeovers,1);
    if(kind==='cas_conflict_409')assert.equal(res.recordVersion,'1','CAS 冲突后版本不得递增');
    return;
   }
   // 其余全部反例：0 定位写入（saves 严格为空）
   assert.deepEqual(res.saves,[],`反例 ${kind} 必须 0 定位写入`);
   if(kind==='extra_hard_blocker_review'||kind==='disk_commit_intent_lock'||kind==='cross_task_active_lock'){
    assert.equal(res.bgCalls,0,`反例 ${kind} 不得触发补采`);
   }
   if(kind==='disk_commit_intent_lock'||kind==='cross_task_active_lock')assert.equal(res.paused,true);
   if(kind==='missing_config_nas_version'){
    assert.match(res.blockers.join('；'),/缺少完整配置版本/);
   }
  });
 }
});

test('实机 Playwright ⑤ · 全店总览「一键更新定位」共用零位移非配置原位换新口径且保护真异常',async t=>{
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge',headless:true}:{headless:true});
 t.after(()=>browser.close());
 const page=await openHarness(browser,[
  {pid:'ov-inplace',spu:'3000000000000005791',name:'总览非配置换新'},
  {pid:'ov-shift',spu:'3000000000000005792',name:'总览前插位移'},
  {pid:'ov-bad',spu:'3000000000000005793',name:'总览配置改动'}
 ]);
 t.after(()=>page.close());

 await page.evaluate(()=>{
  const on=window.fx.onlineByPid;
  on['ov-inplace'].urls[0]='https://p6-aio.ecombdimg.com/ecom-shop-material/ov_head_new.png';
  on['ov-inplace'].urls[18]='https://p6-aio.ecombdimg.com/ecom-shop-material/ov_gap_new.png';
  const base=on['ov-shift'].urls;
  on['ov-shift'].urls=[base[0],'https://p6-aio.ecombdimg.com/ecom-shop-material/ov_add_1.png','https://p6-aio.ecombdimg.com/ecom-shop-material/ov_add_2.png',...base.slice(1)];
  on['ov-bad'].urls[9]='https://p6-aio.ecombdimg.com/ecom-shop-material/ov_bad_cfg2.png';
 });

 await page.locator('#tab-overview').click();
 const btn=page.locator('#dd-overview-update');
 await btn.click();
 await page.waitForFunction(()=>!window.fx.el('dd-overview-update').disabled);
 const status1=await page.locator('#dd-update-status').textContent();
 assert.match(status1,/已更新 2/);
 assert.match(status1,/待核对 1/);

 // 再次点击一键更新定位：已更新的 2 条全部判定未变，0 新增保存
 await btn.click();
 await page.waitForFunction(()=>!window.fx.el('dd-overview-update').disabled);
 const status2=await page.locator('#dd-update-status').textContent();
 assert.match(status2,/未变 2/);
 assert.match(status2,/待核对 1/);

 const res=await page.evaluate(()=>({
  inplaceStart:window.fx.records['ov-inplace'].start,
  inplaceHead:window.fx.records['ov-inplace'].detail[0].url,
  inplaceGapRole:window.fx.records['ov-inplace'].detail[18].role,
  shiftStart:window.fx.records['ov-shift'].start,
  badVer:window.fx.records['ov-bad'].nasVersion,
  saves:window.fx.calls.filter(c=>c.action==='save').map(c=>[c.workbenchProductId,c.sourceKind])
 }));
 assert.equal(res.inplaceStart,9);
 assert.match(res.inplaceHead,/ov_head_new/);
 assert.equal(res.inplaceGapRole,'gap');
 assert.equal(res.shiftStart,11);
 assert.equal(res.badVer,'1');
 assert.deepEqual(res.saves,[['ov-inplace','auto_realign'],['ov-shift','auto_realign']]);
});
