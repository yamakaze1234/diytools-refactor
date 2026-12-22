import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {prepareCompanyShipment,readSavedSkuPreview} from '../public/workbench/cq360-saved-preview.js';
import {createNasMainWorkspace} from '../public/workbench/nas-main-workspace.js';
import {createNasApiClient} from '../public/workbench/nas-api-client.js';
import {savedSkuPreviewMarkup,savedSkuAuditMarkup,savedSkuAuditReport} from '../public/workbench/cq360-company-preview-ui.js';

const shops=['intel','gigabyte','jonsbo'];
const workspace='isolated-workspace',actor='isolated-member',deployment='isolated-deployment';
const id='same-config-id',link='same-product-id',spu='000090001';
const sources=shop=>[
 {sourceId:'ram',goodsId:'000051',name:'目录展示',erpName:shop+' ERP 内存原名'},
 {sourceId:'gift',goodsId:'000052',name:'赠品展示',erpName:shop+' ERP 风扇原名'},
 {sourceId:'upgrade',goodsId:'000053',name:'升级内存',erpName:shop+' ERP 升级原名'},
];
function saved(shop,at){
 const parts=[
  {lineId:'r',sourceId:'ram',goodsId:'000051',name:'原展示',displayName:at? '' : shop+' 人工展示',slot:'内存',qty:2},
  {lineId:'g',sourceId:'gift',goodsId:'000052',name:'风扇',slot:'风扇',qty:1},
 ];
 return {id:id+at,shopId:shop,productId:link,spu,skuId:'00001'+at,name:'新配置'+at,shortName:'短名'+at,
  product:'合成链接',layout:'landscape',design:{},price:55,workspaceOrder:at,parts,
  actualParts:[{...parts[0],name:'实际内存',displayName:undefined},{...parts[1],isGift:true}],benefits:[],
  addons:at?[]:[{sourceId:'ram',text:'普通配件加购',mode:'add',items:[{goodsId:'000053',qty:1}],priceCents:0}]};
}
async function fixture(t,{granted=shops,mutate=()=>{},extraRows=()=>[],onDetail=async()=>{}}={}){
 const calls=[],hits=new Map();
 const roles=granted.map(shop=>({shop_id:shop,role:shop==='gigabyte'?'operations':'viewer'}));
 const rows=shop=>[
  ...[0,1].map(index=>({...saved(shop,index),nasVersion:'4'})),
  {...saved(shop,2),productDraft:true,nasVersion:'4'},
  {...saved(shop,3),productCategory:'主机模板',nasVersion:'4'},
  {...saved(shop,4),skuId:'',nasVersion:'4'},
  ...extraRows(shop).map(row=>({...row,nasVersion:'4'})),
 ];
 const catalog=shop=>({shops:[{id:shop}],shopSettings:{[shop]:{addonPacks:[
  {id:'ignored-pack',productId:link,mode:'parts',rules:[]},
 ]}},settingsVersion:shop==='intel'?null:'3',sourceCatalog:sources(shop),
 sourceVersions:{ram:'5',gift:'5',upgrade:'6'},sourceArchives:{},addonPacksSupported:true,
 costSource:[],caseGallery:[],templates:[],logs:[],dataVersion:3});
 let serverError,inFlight=0,maxInFlight=0;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://localhost'),shop=url.searchParams.get('shop_id'),path=url.pathname;
   calls.push({shop,path,method:req.method,owner:req.headers['x-workbench-nas-owner']});
   assert.equal(req.method,'GET');
   assert.equal(req.headers.authorization,undefined);
   const index=path.endsWith('workspace-index'),isCatalog=path.endsWith('workspace-catalog');
   const hitsKey=String(shop)+path,count=(hits.get(hitsKey)??0)+1;
   hits.set(hitsKey,count);
   let data,status=200;
   if(path==='/settings')data={configured:true,main_editor:true,endpoint_id:'http-fixture',deployment_id:deployment};
   else if(path==='/api/v1/me')data={ok:true,uid:actor,workspace_id:workspace,deployment_id:deployment,
    shops:roles,shop_capabilities:Object.fromEntries(granted.map(shop=>[shop,{data_source:shop+'_live'}]))};
   else if(!granted.includes(shop)){status=403;data={ok:false,error:'FORBIDDEN'};}
   else if(index)data={ok:true,data:{revision:shop+'-revision',summaries:rows(shop),shopCoupon:0}};
   else if(isCatalog)data={ok:true,data:catalog(shop)};
   else{
    const match=/^\/api\/v1\/operations\/configurations\/(same-config-id\d+)$/.exec(path);
    assert.ok(match,path);
    const index=Number(match[1].slice(id.length));
    const document=index<=1?saved(shop,index):extraRows(shop).find(row=>row.id===match[1]);
    assert.ok(document,path);
    maxInFlight=Math.max(maxInFlight,++inFlight);
    await onDetail({shop,path});
    await new Promise(resolve=>setTimeout(resolve,2));
    inFlight--;
    data={ok:true,data:{document,version:'4',archived:false,
     dependencies:{sources:{ram:'5',gift:'5'},costs:{}},source_archives:{ram:false,gift:false}}};
   }
   ({data,status}=mutate({shop,path,data,status,count,index,isCatalog})??{data,status});
   res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
  }catch(error){
   serverError=error;
   res.writeHead(500,{'content-type':'application/json'}).end(JSON.stringify({ok:false,error:'FIXTURE_ERROR'}));
  }
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));assert.ifError(serverError);});
 const request=(route,options)=>fetch('http://127.0.0.1:'+server.address().port+route,options);
 const bind=shop=>{
  const client=createNasApiClient({nativeRequest:request,shopId:shop});client.bindIdentity(workspace,actor);return client;
 };
 return {calls,hits,request,bind,maxInFlight:()=>maxInFlight,preview:shop=>readSavedSkuPreview(bind(shop),{shop,productId:link})};
}

for(const shop of shops)test('原生适配入口读取 '+shop+' 两个已保存 SKU，隔离同 ID、赠品、普通加购和空值',async t=>{
 const {request,calls}=await fixture(t);
 const app=createNasMainWorkspace({nativeRequest:request,requestedShop:shop,detailCache:null,
  planStorage:{},storage:{getItem:()=>null,setItem(){},removeItem(){}}});
 await app.initialize();
 calls.length=0;
 const result=await app.savedSkuPreview(link);
 assert.equal(result.status,'ready',JSON.stringify(result));
 assert.equal(result.shop,shop);
 assert.equal(result.spu,spu);
 assert.equal(result.settingsVersion,shop==='intel'?null:'3');
 assert.equal(result.skipped.length,3);
 assert.deepEqual(result.skus.map(row=>[row.sku,row.version]),[['000010','4'],['000011','4']]);
 const [ram,gift]=result.skus[0].value.SKU明细;
 assert.equal(ram.展示名称,shop+' 人工展示');
 assert.equal(ram.商品名称,shop+' ERP 内存原名');
 assert.equal(ram.n,2);
 assert.equal(gift.是否赠品,true);
 assert.ok(!Object.hasOwn(ram,'升级项'));
 assert.ok(!Object.hasOwn(ram,'是否赠品'));
 assert.equal(result.skus[1].value.SKU明细[0].展示名称,'原展示');
 assert.ok(!Object.hasOwn(result.skus[1].value.SKU明细[0],'升级项'));
 assert.ok(!Object.hasOwn(result.skus[1].value,'当前ERP利润'));
 const html=savedSkuPreviewMarkup(result,shop,value=>String(value));
 assert.match(html,/公司商品、SKU 差异与利润未知/);
 assert.match(html,/已保存的实际出货/);
 assert.equal(calls.filter(call=>call.path.endsWith('workspace-index')).length,2);
 assert.equal(calls.filter(call=>call.path.endsWith('workspace-catalog')).length,2);
 assert.ok(calls.every(call=>call.method==='GET'));
 assert.ok(calls.filter(call=>call.shop!==null).every(call=>call.shop===shop&&
  JSON.parse(decodeURIComponent(call.owner)).join('/')===workspace+'/'+actor));
});

const changeDetail=(payload,edit)=>payload.path.endsWith(id+'1')&&edit(payload.data.data);
for(const [name,edit,reason] of [
 ['缺实际 BOM',row=>delete row.document.actualParts,/实际 BOM/],
 ['显式空实际 BOM',row=>{row.document.actualParts=[];},/出货行/],
 ['混用店铺',row=>{row.document.shopId='gigabyte';},/SPU\/SKU/],
 ['错配置 ID',row=>{row.document.id='other';},/配置 ID/],
 ['错 SKU',row=>{row.document.skuId='000099';},/SPU\/SKU/],
 ['错 SPU',row=>{row.document.spu='000099';},/SPU\/SKU/],
 ['旧保存版本',row=>{row.version='3';},/保存版本/],
 ['旧来源版本',row=>{row.dependencies.sources.ram='4';},/输出源/],
 ['缺来源标识',row=>{delete row.dependencies.sources.ram;},/输出源/],
 ['赠品歧义',row=>{row.document.actualParts[0].gift=false;row.document.actualParts[0].isGift=true;},/赠品/],
 ['未知到手价',row=>{row.document.price=null;},/到手价/],
 ['分期异常',row=>{row.document.installment=4;},/分期/],
]){
 test(name+'时阻断整个 SPU，其他 SKU 不返回明细',async t=>{
  const f=await fixture(t,{mutate:payload=>{changeDetail(payload,edit);}});
  const result=await f.preview('intel');
  assert.equal(result.status,'blocked');
  assert.ok(result.skus.every(row=>!Object.hasOwn(row,'value')));
  assert.match(result.skus[1].issues[0].message,reason);
 });
}

for(const [name,mutate,expected] of [
 ['中途保存',({index,count,data})=>{if(index&&count===2)data.data.revision+='-changed';},'CQ360_SNAPSHOT_CHANGED'],
 ['中途改店铺设置',({isCatalog,count,data})=>{if(isCatalog&&count===2)data.data.shopSettings.intel.serviceText='已变化';},'CQ360_SNAPSHOT_CHANGED'],
 ['中途改来源',({isCatalog,count,data})=>{if(isCatalog&&count===2)data.data.sourceCatalog[0].erpName='已变化';},'CQ360_SNAPSHOT_CHANGED'],
 ['目录缺设置',({isCatalog,data})=>{if(isCatalog)delete data.data.shopSettings;},'CQ360_CATALOG_INCOMPLETE'],
 ['账号切换',({path,count,data})=>{if(path==='/api/v1/me'&&count===2)data.uid='other-member';},'MEMBER_CHANGED'],
 ['店铺权限撤销',({path,count,data})=>{if(path==='/api/v1/me'&&count===2)data.shops=[];},'FORBIDDEN'],
 ['单套无读取权',({path})=>{if(path.endsWith(id+'1'))return {status:403,data:{ok:false,error:'FORBIDDEN'}};},'FORBIDDEN'],
]){
 test(name+'时拒绝交付整批结果',async t=>{
  const f=await fixture(t,{mutate});
  await assert.rejects(f.preview('intel'),{code:expected});
 });
}

test('缺少本店权限或实例时不回退他店和其他账号',async t=>{
 const f=await fixture(t,{granted:['intel']});
 await assert.rejects(f.preview('gigabyte'),{code:'FORBIDDEN'});
 assert.equal(f.calls.length,1);
 const unavailable=createNasApiClient({nativeRequest:async()=>new Response(
  JSON.stringify({ok:false,error:'UNAUTHENTICATED'}),{status:401}),shopId:'intel'});
 await assert.rejects(readSavedSkuPreview(unavailable,{shop:'intel',productId:link}),{code:'UNAUTHENTICATED'});
});

const otherLink='second-product',otherSpu='000090002';
function auditRows(shop){
 return [
  ...[5,6].map(index=>({...saved(shop,index),productId:otherLink,spu:otherSpu})),
  {...saved(shop,7),productId:'third-empty',spu:'000090003',skuId:''},
 ];
}

async function auditWorkspace(f,shop='intel'){
 const workspace=createNasMainWorkspace({nativeRequest:f.request,requestedShop:shop,detailCache:null,
  planStorage:{},storage:{getItem:()=>null,setItem(){},removeItem(){}}});
 await workspace.initialize();
 f.calls.length=0;
 f.hits.clear();
 return workspace;
}

test('一次正常原生入口核对三店多 SPU，逐店通过和阻断，原因按 SPU 去重',async t=>{
 const f=await fixture(t,{extraRows:auditRows,mutate:payload=>{
  if(payload.path.endsWith(id+'0'))delete payload.data.data.document.addons;
  if(payload.path.endsWith(id+'1'))payload.data.data.document.addons=[{items:'损坏',mode:'parts'}];
  if(payload.isCatalog){delete payload.data.data.addonPacksSupported;delete payload.data.data.shopSettings[payload.shop].addonPacks;}
  if(payload.path.endsWith(id+'5')||payload.path.endsWith(id+'6'))delete payload.data.data.document.actualParts;
 }});
 const app=await auditWorkspace(f);
 const report=await app.savedSkuAudit();
 assert.equal(report.format,'diy-saved-sku-audit-v1');
 assert.deepEqual(report.shops.map(row=>row.shop),shops);
 for(const row of report.shops){
  assert.equal(row.status,'checked');
  assert.equal(row.coverage.links,3);
  assert.equal(row.coverage.configurations,8);
  assert.equal(row.coverage.uniqueSpus,3);
  assert.equal(row.coverage.uniqueSpuSkuPairs,4);
  assert.equal(row.results.readySpus,1);
  assert.equal(row.results.readySkuPairs,2);
  assert.equal(row.results.blockedSpus,1);
  assert.equal(row.results.blockedSkuPairs,2);
  assert.equal(row.results.skippedSpus,1);
  assert.equal(row.blocked[0].spu,otherSpu);
  assert.equal(row.reasons.length,1);
  assert.equal(row.reasons[0].affectedSpus,1);
  assert.match(row.reasons[0].message,/缺少实际 BOM/);
  assert.equal(f.calls.filter(call=>call.shop===row.shop&&call.path.endsWith('workspace-index')).length,2);
  assert.equal(f.calls.filter(call=>call.shop===row.shop&&call.path.endsWith('workspace-catalog')).length,2);
  assert.equal(f.calls.filter(call=>call.shop===row.shop&&call.path.includes('/configurations/')).length,4);
 }
 assert.equal(f.calls.filter(call=>call.path==='/api/v1/me').length,2);
 assert.ok(f.calls.every(call=>call.method==='GET'));
 assert.ok(f.calls.filter(call=>call.shop!==null).every(call=>
  JSON.parse(decodeURIComponent(call.owner)).join('/')===workspace+'/'+actor));
 const exported=savedSkuAuditReport(report);
 assert.deepEqual(exported.shops.map(row=>row.status),['export_forbidden','checked','export_forbidden']);
 assert.ok(!Object.hasOwn(exported.shops[0],'coverage'));
 assert.match(savedSkuAuditMarkup(report,shop=>shop,String),/去重后的阻断原因 1 项/);
});

test('独立核对的原生只读标记关闭运营编辑能力，三店保留实际授权与 JSON',async t=>{
 const f=await fixture(t,{extraRows:auditRows,mutate:({path,data})=>{
  if(path==='/settings')data.saved_sku_audit_read_only=true;
  if(path==='/api/v1/me')for(const capability of Object.values(data.shop_capabilities))
   Object.assign(capability,{configuration_writes:true,workspace_writes:true,catalog_writes:true,image_upload:true});
 }});
 // 使用本来具备写权限的技嘉运营成员进入，另外两店的 viewer 保持现有服务端范围。
 const app=await auditWorkspace(f,'gigabyte');
 assert.equal(app.savedSkuAuditReadOnly(),true);
 assert.equal(app.isViewer(),true);
 assert.equal(app.canWrite(),false);
 assert.equal(app.canPlan(),false);
 assert.equal(app.canUpload(),false);
 const data=await app.savedSkuAudit();
 assert.deepEqual(data.shops.map(row=>row.status),['checked','checked','checked']);
 assert.equal(savedSkuAuditReport(data).shops[1].status,'checked');
 assert.ok(f.calls.every(call=>call.method==='GET'));
});

test('重复跨链接 SPU 及 SKU 只计一次并阻断，未知 SPU 单列',async t=>{
 const f=await fixture(t,{extraRows:shop=>[
  {...saved(shop,5),productId:otherLink,skuId:saved(shop,0).skuId},
  {...saved(shop,6),productId:'unknown-spu',spu:'bad'},
 ]});
 const app=await auditWorkspace(f);
 const report=await app.savedSkuAudit();
 const [store]=report.shops;
 assert.equal(store.coverage.uniqueSpus,1);
 assert.equal(store.coverage.uniqueSpuSkuPairs,2);
 assert.equal(store.coverage.duplicateSkuOccurrences,1);
 assert.equal(store.results.readySpus,0);
 assert.equal(store.results.blockedSpus,1);
 assert.equal(store.results.unidentifiedBlockedLinks,1);
 assert.equal(store.blocked[0].productIds.length,2);
 assert.equal(store.reasons.find(row=>/多条链接/.test(row.message)).affectedSpus,1);
 assert.ok(!f.calls.some(call=>call.path.includes('/configurations/')));
});

test('无权店保留显式状态，只向可读店发业务请求',async t=>{
 const f=await fixture(t,{granted:['intel','jonsbo'],extraRows:auditRows});
 const app=await auditWorkspace(f);
 const result=await app.savedSkuAudit();
 assert.deepEqual(result.shops.map(row=>row.status),['checked','forbidden','checked']);
 assert.ok(!f.calls.some(call=>call.shop==='gigabyte'));
});

for(const [name,mutate,code] of [
 ['后读店扫描期间首店 revision 变化',({index,shop,count,data})=>{
  if(index&&shop==='intel'&&count===2)data.data.revision+='-changed';
 },'CQ360_SNAPSHOT_CHANGED'],
 ['后读店扫描期间来源版本变化',({isCatalog,shop,count,data})=>{
  if(isCatalog&&shop==='intel'&&count===2)data.data.sourceVersions.ram='8';
 },'CQ360_SNAPSHOT_CHANGED'],
 ['后读店扫描期间授权店改变',({path,count,data})=>{
  if(path==='/api/v1/me'&&count===2)data.shops=data.shops.filter(row=>row.shop_id!=='gigabyte');
 },'MEMBER_CHANGED'],
 ['异店明细请求被服务拒绝',({path,shop})=>{
  if(shop==='gigabyte'&&path.endsWith(id+'0'))return {status:403,data:{ok:false,error:'FORBIDDEN'}};
 },'FORBIDDEN'],
 ['无登录状态',({path,count})=>{
  if(path==='/api/v1/me'&&count===1)return {status:401,data:{ok:false,error:'UNAUTHENTICATED'}};
 },'UNAUTHENTICATED'],
]){
 test('三店 '+name+'，拒绝交付部分结果',async t=>{
  let running=false;
  const f=await fixture(t,{extraRows:auditRows,mutate:payload=>running?mutate(payload):undefined});
  const app=await auditWorkspace(f);
  running=true;
  await assert.rejects(app.savedSkuAudit(),{code});
  if(code==='UNAUTHENTICATED')assert.equal(f.calls.length,1);
  if(name.startsWith('后读店扫描期间首店'))
   assert.ok(f.calls.findIndex(call=>call.shop==='jonsbo'&&call.path.includes('/configurations/'))<
    f.calls.findLastIndex(call=>call.shop==='intel'&&call.path.endsWith('workspace-index')));
 });
}

test('取消会阻止链接后继批次，单次最多六条详情',async t=>{
 const f=await fixture(t,{extraRows:shop=>Array.from({length:14},(_,i)=>({
  ...saved(shop,i+10),productId:'third-many',spu:'000090004'
 }))});
 const app=await auditWorkspace(f);
 const controller=new AbortController();
 let wasCancelled=false,progress=0;
 await assert.rejects(app.savedSkuAudit({signal:controller.signal,onProgress:({shop})=>{
  progress++;
  if(shop==='intel'){controller.abort();wasCancelled=true;}
 }}),{name:'AbortError'});
 assert.equal(wasCancelled,true);
 assert.equal(progress,1);
 assert.equal(f.calls.filter(call=>call.path.includes('/configurations/')).length,2);
 assert.equal(f.calls.filter(call=>call.path.endsWith('workspace-index')).length,3);
 f.calls.length=0;f.hits.clear();
 const report=await app.savedSkuAudit();
 assert.equal(report.shops[0].results.readySpus,2);
 assert.equal(report.shops[0].results.readySkuPairs,16);
 assert.ok(f.maxInFlight()<=6);
});

test('取消六条正在读取的详情后不会启动下一波或做尾部复核',async t=>{
 let release,started;
 const sixStarted=new Promise(resolve=>{started=resolve;});
 const gate=new Promise(resolve=>{release=resolve;});
 let count=0;
 const f=await fixture(t,{
  extraRows:shop=>Array.from({length:9},(_,i)=>({...saved(shop,i+10),productId:'many',spu:'000090004'})),
  onDetail:async({shop,path})=>{
   if(shop!=='intel'||!path.includes(id+'1')||path.endsWith(id+'1'))return;
   if(++count===6)started();
   await gate;
  }
 });
 const app=await auditWorkspace(f);
 const controller=new AbortController();
 const read=app.savedSkuAudit({signal:controller.signal});
 const rejected=assert.rejects(read,{name:'AbortError'});
 try{
  await sixStarted;
  controller.abort();
  await rejected;
  assert.equal(count,6);
  assert.equal(f.calls.filter(call=>call.path.endsWith('workspace-index')).length,3);
 }finally{
  release();
 }
});

test('三店保存正文同步按精确货号补查，拒绝过期的待同步版本',async t=>{
 const f=await fixture(t,{mutate:({isCatalog,data})=>{
  if(isCatalog)delete data.data.sourceCatalog[0].erpName;
 }});
 for(const shop of shops){
  const client=f.bind(shop),members=Array.from({length:5},(_,i)=>({id:id+i,version:'4'}));
  const options={shop,productId:link,members,lookupName:async(store,goods)=>{
   assert.equal(store,shop);assert.equal(goods,'000051');return '精确原名';
  }};
  const product=await prepareCompanyShipment(client,options);
  assert.equal(product.SPU编码,spu);
  assert.equal(Object.keys(product.SKU信息).length,2);
  assert.equal(product.SKU信息['000010'].SKU明细[0].商品名称,'精确原名');
  assert.equal(product.SKU信息['000010'].SKU明细[0].n,2);
  // 正式入口必须另验 NAS 运营身份；只读用户不调用提交桥。
  const app=createNasMainWorkspace({nativeRequest:async(route,opt)=>{
   if(route==='/settings')return Response.json({configured:true,main_editor:true,endpoint_id:'http-fixture',deployment_id:deployment,company_nas:true,shipment_sync:true});
   return f.request(route,opt);
  },requestedShop:shop,detailCache:null,planStorage:{},storage:{getItem:()=>null,setItem(){},removeItem(){}}});
  await app.initialize();
  let sent=0;
  const run=()=>app.syncSavedShipment({product_id:link,members},async req=>{
   assert.equal(req.shop,shop);
   if(req.input.lookup)return {name:'精确原名'};
   assert.deepEqual(req.input,product);
   sent++;return {verified:spu};
  });
  if(shop==='gigabyte'){assert.equal((await run()).verified,spu);assert.equal(sent,1);}
  else {await assert.rejects(run(),/权限/);assert.equal(sent,0);}
  members[0].version='3';
  await assert.rejects(prepareCompanyShipment(client,options),{code:'VERSION_CONFLICT'});
 }
});

// 用真实工作台入口验证批内复用，表格改价及草稿不能反向改变已保存的出货数据。
test('写表后复用同批保存正文，逐件重验授权、目录和版本，批次之间不串用',async t=>{
 const shop='gigabyte',rev='a'.repeat(64);
 let revision=rev,changeCatalog=false;
 const f=await fixture(t,{mutate:({index,isCatalog,data,path})=>{
  if(path==='/api/v1/me')data.workspace_views=1;
  if(index){data.data.revision=rev;data.data.summaries=data.data.summaries.slice(0,2);}
  if(changeCatalog&&isCatalog)data.data.settingsVersion='8';
 }});
 let revisions=0;
 const app=createNasMainWorkspace({requestedShop:shop,detailCache:null,planStorage:{},storage:{getItem:()=>null,setItem(){},removeItem(){}},
  nativeRequest:async(route,opt)=>{
   if(route==='/settings')return Response.json({configured:true,main_editor:true,endpoint_id:'http-fixture',deployment_id:deployment,company_nas:true,shipment_sync:true});
   if(route.includes('workspace_view=revision')){revisions++;return Response.json({ok:true,data:{revision}});}
   return f.request(route,opt);
  }});
 await app.initialize();
 await app.request('/api/workspace/index');const snapshot=await app.maintenanceSnapshot();
 snapshot.configs[0].actualParts[0].qty=100;
 const proof={product_id:link,members:snapshot.configs.map(c=>({id:c.id,version:c.nasVersion}))};
 let sent=0;
 const run=cache=>app.syncSavedShipment(proof,async({input})=>{
  assert.equal(input.SKU信息['000010'].SKU明细[0].n,2);
  sent++;return {verified:spu};
 },cache,snapshot.shipmentToken);
 const batch=new Map();
 revisions=0;f.calls.length=0;
 await Promise.all([run(batch),run(batch)]);
 assert.equal(revisions,2);
 assert.equal(f.calls.filter(c=>c.path.includes('configurations/')).length,0);
 assert.equal(f.calls.filter(c=>c.path.endsWith('workspace-index')).length,1);
 await run(new Map());
 assert.equal(f.calls.filter(c=>c.path.endsWith('workspace-index')).length,2);
 revision='b'.repeat(64);
 await assert.rejects(run(batch),{code:'CQ360_SNAPSHOT_CHANGED'});
 revision=rev;await run(batch);
 changeCatalog=true;
 await assert.rejects(run(batch),{code:'CQ360_SNAPSHOT_CHANGED'});
 assert.equal(sent,4);
});

// 第一件异常后，不再取第四件，也不允许准备中的其他商品开始提交。
test('公司三路失败收齐在途结果，停止派发且不自动重试',async()=>{
 const {runShipmentBatch,checkShipmentBatch}=await import('../public/workbench/cq360-saved-preview.js');
 const batch=new Map(),started=[],finished=[];
 await assert.rejects(runShipmentBatch([1,2,3,4,5],batch,async id=>{
  started.push(id);
  if(id===1)throw Error('会员变化');
  await new Promise(resolve=>setTimeout(resolve,5));
  if(id===2)checkShipmentBatch(batch);
  finished.push(id);
 }),/会员变化.*同批其他商品异常.*未开始 2 件/);
 assert.deepEqual(started,[1,2,3]);
 assert.deepEqual(finished,[3]);
});

test('本机按部署、店铺、SPU 和上传正文跳过已确认项，结果未知、模拟、变动和回退均须重查',async()=>{
 const {shipmentReceipt}=await import('../public/workbench/cq360-saved-preview.js');
 const data=new Map(),store={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
 const original={店铺名称:'甲',SPU编码:'00001234567891234567',SKU信息:{a:{到手价:0,SKU明细:[{n:1}]}}};
 const peek=(p=original,ns='prod')=>shipmentReceipt(ns,p,store);
 const ok={verified:original.SPU编码};
 (await peek()).confirm({...ok,pilot:true});
 (await peek()).confirm({verified:'其他'});
 assert.equal(data.size,0);
 (await peek()).confirm(ok);
 assert.equal((await peek({...original,SKU信息:{a:{SKU明细:[{n:1}],到手价:0}}})).skipped,ok.verified);
 assert.equal((await peek(original,'其他部署')).skipped,undefined);
 assert.equal((await peek({...original,店铺名称:'乙'})).skipped,undefined);
 assert.equal((await peek({...original,SPU编码:'其他'})).skipped,undefined);
 assert.equal((await peek({...original,SKU信息:{a:{到手价:0,SKU明细:[{n:2}]}}})).skipped,undefined);
 assert.equal((await peek()).skipped,undefined);
});

test('108 件首次批量核对 9 次，原样复用不查，变动只留下对应 SPU',async()=>{
 const {shipmentReceipt,compareShipmentGroup}=await import('../public/workbench/cq360-saved-preview.js');
 const db=new Map(),store={getItem:k=>db.get(k)??null,setItem:(k,v)=>db.set(k,v),removeItem:k=>db.delete(k)};
 const items=Array.from({length:108},(_,i)=>({店铺名称:'甲',SPU编码:String(i+1),SKU信息:{a:{到手价:9}}}));
 let calls=0;
 async function run(){
  const pending=[];
  for(let i=0;i<108;i+=12){
   const group=await Promise.all(items.slice(i,i+12).map(async product=>({key:product.SPU编码,product,local:await shipmentReceipt('prod',product,store)})));
   const hits=await compareShipmentGroup(group,async({compare})=>{
    calls++;assert.ok(compare.length<=12);
    return {verifiedIds:compare.map(row=>row.SPU编码)};
   });
   pending.push(...group.filter(x=>!hits.has(x.key)).map(x=>x.key));
  }
  return pending;
 }
 assert.deepEqual(await run(),[]);assert.equal(calls,9);
 calls=0;assert.deepEqual(await run(),[]);assert.equal(calls,0);
 items[19].SKU信息.a.到手价=10;
 assert.deepEqual(await run(),['20']);assert.equal(calls,0);
 const group=[{key:'20',product:items[19],local:await shipmentReceipt('prod',items[19],store)}];
 await assert.rejects(compareShipmentGroup(group,async()=>({verifiedIds:['123']})),/核对/);
 assert.equal((await compareShipmentGroup(group,async()=>({verifiedIds:[]}))).size,0);
});

test('真实工作台入口首次走批量对照，二次零请求，版本变化拦截',async t=>{
 const shop='gigabyte',rev='a'.repeat(64);
 let revision=rev,changeCatalog=false;
 const f=await fixture(t,{mutate:({index,isCatalog,data,path})=>{
  if(path==='/api/v1/me')data.workspace_views=1;
  if(index){data.data.revision=rev;data.data.summaries=data.data.summaries.slice(0,2);}
  if(changeCatalog&&isCatalog)data.data.settingsVersion='8';
 }});
 let revisions=0;
 const app=createNasMainWorkspace({requestedShop:shop,detailCache:null,planStorage:{},storage:{getItem:()=>null,setItem(){},removeItem(){}},
  nativeRequest:async(route,opt)=>{
   if(route==='/settings')return Response.json({configured:true,main_editor:true,endpoint_id:'http-fixture',deployment_id:deployment,company_nas:true,shipment_sync:true,company_erp:true});
   if(route.includes('workspace_view=revision')){revisions++;return Response.json({ok:true,data:{revision}});}
   return f.request(route,opt);
  }});
 await app.initialize();
 await app.request('/api/workspace/index');const snapshot=await app.maintenanceSnapshot();
 snapshot.configs[0].actualParts[0].qty=100;
 const proof={product_id:link,members:snapshot.configs.map(c=>({id:c.id,version:c.nasVersion}))};

 const data=new Map(),saved=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
  getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}});
 t.after(()=>{if(saved)Object.defineProperty(globalThis,'localStorage',saved);else delete globalThis.localStorage;});
 let calls=0;
 const run=()=>app.syncSavedShipment([proof],async({input})=>{
  calls++;assert.equal(input.compare.length,1);assert.equal(input.compare[0].SPU编码,spu);
  return {verifiedIds:[spu]};
 },new Map(),snapshot.shipmentToken);
 assert.equal((await run()).get(link).verified,spu);
 assert.equal((await run()).get(link).skipped,spu);
 revision='b'.repeat(64);
 await assert.rejects(run(),{code:'CQ360_SNAPSHOT_CHANGED'});
 assert.equal(calls,1);
});
