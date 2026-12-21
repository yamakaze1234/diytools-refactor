// 使用隔离的内存 IndexedDB 验证真实事务、跨窗口草稿和版本门槛。
import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory,IDBKeyRange} from 'fake-indexeddb';
import {createNasMainWorkspace} from '../public/workbench/nas-main-workspace.js';
import {createNasDetailCache,clearNasDetailCache} from '../public/workbench/nas-detail-cache.js';
import {createNasDraftStorage} from '../public/workbench/nas-draft-storage.js';
import {NasApiError} from '../public/workbench/nas-api-client.js';

function fixture(count=1){
 const idb={indexedDB:new IDBFactory(),keyRange:IDBKeyRange},cache=createNasDetailCache(idb);
 const f={ids:Array.from({length:count},(_,i)=>'c'+i),user:'u',workspace:'w',endpoint:'e',version:'1',versions:new Map(),rev:'r1',saved:new Map(),
  drafts:createNasDraftStorage(idb),calls:{details:[],me:0,head:0,catalog:0},source:'原加购'};
 const member=()=>({workspace_views:f.views,uid:f.user,workspace_id:f.workspace,shops:['intel','jonsbo'].map(shop_id=>({shop_id,role:'operations'})),
  ...(f.company?{sample_scope:f.sampleScope}:{}),
  shop_capabilities:{intel:{data_source:'intel_live',configuration_writes:true,...f.permissions},jonsbo:{data_source:'jonsbo_live'}}});
 const doc=(id,shop)=>({id,shopId:shop,name:'配置'+id,parts:[],actualParts:[],addons:[{sourceId:'s',text:'旧',followPolicy:'follow'}]});
 const client=shop=>({
  bindIdentity(){},async me(){f.calls.me++;return member();},
  async workspaceRevision(){f.calls.revisions=(f.calls.revisions??0)+1;return {revision:f.rev};},
  async workspaceIndex(){f.calls.head++;return {revision:f.rev,summaries:f.ids.map(id=>({id,shopId:shop,parts:[],nasVersion:f.versions.get(id)??f.version}))};},
  async workspaceCatalog(){f.calls.catalog++;return {shopSettings:{[shop]:{}},
   sourceCatalog:f.archived?[]:[{sourceId:'s',addonText:f.source}],costSource:[],
   ...(f.modern?{costVersions:f.costVersions??{},sourceVersions:{s:f.sourceVersion??'1'},sourceArchives:f.archived?{s:true}:{}}:{})};},
  async detail(id){
   const captured={document:f.saved.get(id)??doc(id,shop),version:f.versions.get(id)??f.version??'1',
    dependencies:{costs:f.costVersions??{},sources:{s:f.sourceVersion??'1'}},effective_addons:[{addon:{text:f.source}}],
    ...(f.modern?{source_archives:{s:!!f.archived}}:{})};
   f.calls.details.push(id);await f.beforeDetail?.(id);
   return captured;
  },
  async resource(){return {version:'1',document:{sourceId:'s',addonText:f.source}};},
  async save(action,id,body){
   assert.equal(action,'replace');assert.equal(body.expected_version,f.version);
   f.saved.set(id,body.document);f.version=String(Number(f.version)+1);
   return {configuration_id:id,shop_id:shop,version:f.version,operation_id:body.operation_id,archived:false};
  },
 });
 const build=(shop='intel',options={})=>createNasMainWorkspace({createClient:({shopId})=>client(shopId??'intel'),
  nativeRequest:async()=>Response.json({configured:true,main_editor:true,endpoint_id:f.endpoint,company_local_edits:f.company===true}),requestedShop:shop,
  draftStorage:f.drafts,storage:{length:0,getItem(){return null;}},planStorage:new Map(),detailCache:cache,...options});
 const load=(workspace,options={})=>workspace.loadPriceDetails(f.ids,{revision:f.rev,...options});
 return {f,build,load,cache,idb,doc};
}
const nextTurn=()=>new Promise(resolve=>setTimeout(resolve,0));
function gate(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}

test('成功回执的版本下限按五维隔离，乱序回执、旧原文和清缓存均不能降版',async()=>{
 const {cache,idb,doc}=fixture(),other=createNasDetailCache(idb),scope=['e','w','u','intel'];
 const row=version=>({version,document:doc('c0','intel'),dependencies:{costs:{},sources:{}}});
 await cache.putMany(scope,[['c0',row('1')]],cache.epoch(),()=>true);
 await Promise.all([cache.confirmVersions(scope,[['c0','3']]),other.confirmVersions(scope,[['c0','2']])]);
 await other.putMany(scope,[['c0',row('2')]],other.epoch(),()=>true);
 assert.equal(await other.get(scope,'c0'),undefined);
 assert.equal((await other.currentDetailVersion(scope,'c0')).confirmed,'3');
 await cache.clear(scope);
 assert.equal((await other.currentDetailVersion(scope,'c0')).version,'3');
 const isolated=[['other','w','u','intel'],['e','other','u','intel'],['e','w','other','intel'],['e','w','u','jonsbo']];
 for(const key of isolated)assert.equal((await other.currentDetailVersion(key,'c0')).version,undefined);
 assert.equal((await other.currentDetailVersion(scope,'c1')).version,undefined);
});

test('跨窗旧详情不能覆写已观察到的目录和配置版本，重开按新来源归档与成本版本回源',async()=>{
 const {f,build,load,cache,idb,doc}=fixture(2),scope=['e','w','u','intel'];
 f.modern=true;
 f.saved.set('c0',{...doc('c0','intel'),actualParts:[{goodsId:'10001'}]});
 const a=build(),b=build('intel',{detailCache:createNasDetailCache(idb)});
 await a.request('/api/workspace/index');
 const began=gate(),late=gate();
 f.beforeDetail=async()=>{began.resolve();await late.promise;};
 const old=a.loadSavedPriceDetails(['c0'],{revision:f.rev,onRow:()=>{}});
 await began.promise;
 f.beforeDetail=null;f.sourceVersion='2';f.archived=true;f.costVersions={'10001':'1'};
 await b.request('/api/workspace/index');
 await b.loadSavedPriceDetails(['c0'],{revision:f.rev,onRow:()=>{}});
 late.resolve();await old;
 const current=await cache.get(scope,'c0');
 assert.deepEqual(current.dependencies,{sources:{s:'2'},costs:{'10001':'1'}});
 assert.deepEqual(current.source_archives,{s:true});
 const key='diy-nas-draft:'+JSON.stringify(['e:main','w','u'])+':"c0"';
 const base=doc('c0','intel'),draft={format:1,id:'c0',version:'1',base,document:{...base,name:'本机草稿'},
  pending:null,dependencies:{sources:{s:'1'},costs:{}}};
 await f.drafts.setNow(key,JSON.stringify(draft));
 f.sourceVersion='3';f.archived=false;f.costVersions={'10001':'2'};
 const restarted=build();
 await restarted.request('/api/workspace/index');
 assert.equal(await cache.get(scope,'c0'),undefined);
 await load(restarted,{onRow(raw){restarted.attach(raw);}});
 assert.deepEqual(JSON.parse(await f.drafts.getFresh(key)),draft);
 assert.equal(restarted.drafts()[0].name,'本机草稿');
 assert.equal((await cache.get(scope,'c0')).dependencies.costs['10001'],'2');
});

test('缺少读取票据时保留已接受序号，拒绝更早的目录对账',async()=>{
 const {cache}=fixture(0),scope=['e','w','u','intel'];
 const first=await cache.beginCatalogRead(scope),latest=await cache.beginCatalogRead(scope);
 const valid=()=>true;
 assert.ok(await cache.reconcile(scope,'catalog',valid,valid,latest,'current'));
 for(const signature of ['catalog','changed']){
  const token=await cache.reconcile(scope,signature,valid,valid,undefined,'current');
  assert.ok(token);
  assert.equal(await cache.reconcile(scope,'stale',valid,valid,first,'old'),null);
 }
});

test('同员工、同店、同配置版本的项目组隔离详情、草稿和旧页面',async()=>{
 const {f,build,load,cache,doc}=fixture(),id='c0',a='a'.repeat(64),b='b'.repeat(64);
 f.company=true;f.version='2';f.sampleScope=a;
 const groupA=build(),groupB=build();
 const read=async workbench=>{
  const visible=[];
  await workbench.request('/api/workspace/index');
  await load(workbench,{onRow(raw){visible.push(raw.name);workbench.attach(raw);}});
  return visible;
 };
 const set=name=>f.saved.set(id,{...doc(id,'intel'),name});
 set('A 保存');assert.deepEqual(await read(groupA),['A 保存']);
 groupA.stage({...doc(id,'intel'),name:'A 草稿'});await groupA.flushDrafts();
 f.sampleScope=b;set('B 保存');assert.deepEqual(await read(groupB),['B 保存']);
 assert.deepEqual(groupB.drafts(),[]);
 groupB.stage({...doc(id,'intel'),name:'B 草稿'});await groupB.flushDrafts();
 assert.notEqual(groupA.serverDisplayScope(),groupB.serverDisplayScope());
 assert.equal((await cache.get(['e:'+a,'w','u','intel'],id)).document.name,'A 保存');
 assert.equal((await cache.get(['e:'+b,'w','u','intel'],id)).document.name,'B 保存');
 await assert.rejects(groupA.verifySalesActor(),{code:'MEMBER_CHANGED'});
 groupA.close();groupB.close();
 f.sampleScope=a;set('A 保存');const reopened=build();
 assert.deepEqual(await read(reopened),['A 草稿']);reopened.close();
 f.sampleScope=undefined;await assert.rejects(build().initialize(),{code:'FORBIDDEN'});
});

test('六路完成即补，优先级变化可插队；逐套恢复仅对有草稿的键读取并保留原版本',async t=>{
 const {f,build,load,doc,idb}=fixture(15),main=build();
 f.version='2';
 await main.request('/api/workspace/index');
 const list=t.mock.method(f.drafts,'listFresh'),get=t.mock.method(f.drafts,'getFresh');
 const key='diy-nas-draft:'+JSON.stringify(['e:main','w','u'])+':"c8"';
 const base=doc('c8','intel'),draft={format:1,id:'c8',version:'1',base,document:{...base,name:'本机未保存'},
  pending:null,dependencies:{costs:{},sources:{}}};
 const other=createNasDraftStorage(idb);await other.setNow(key,JSON.stringify(draft));
 const barrier=gate(),first=gate(),slow=gate(),visible=new Map();
 f.beforeDetail=async id=>{
  if(f.calls.details.length===6)barrier.resolve();
  if(id==='c2')await first.promise;
  else if(['c0','c1','c3','c4','c5'].includes(id))await slow.promise;
 };
 let urgent=null,rankCalls=0;
 const priority=id=>{rankCalls++;return Number(id===urgent);};
 priority.version=()=>urgent;
 const seen=gate(),loading=load(main,{priority,onRow:(raw,id)=>{
  visible.set(id,raw);main.attach(raw);if(id==='c14')seen.resolve();
 }});
 await barrier.promise;assert.deepEqual(f.calls.details.slice(0,6),f.ids.slice(0,6));urgent='c14';
 first.resolve();await seen.promise;assert.equal(f.calls.details[6],'c14');
 slow.resolve();await loading;
 assert.equal(f.calls.me,2);assert.equal(list.mock.callCount(),1);assert.equal(get.mock.callCount(),1);
 assert.ok(rankCalls<=30);assert.equal(visible.size,15);assert.equal(visible.get('c8').name,'本机未保存');assert.equal(main.conflict('c8'),true);
 assert.deepEqual(main.drafts().map(d=>d.id),['c8']);
 await other.setNow(key,JSON.stringify({...draft,document:{...base,name:'另一窗口'}}));
 main.stage({...visible.get('c8'),name:'当前窗口'});await assert.rejects(main.flushDrafts());
 assert.equal(JSON.parse(await other.getFresh(key)).document.name,'另一窗口');
});

test('重开命中五维隔离的原文缓存，刷新目录重算跟随加购，版本变化和摘要缺失只读网络',async()=>{
 const {f,build,load,cache}=fixture(2),scope=['e','w','u','intel'];
 const cold=build();await cold.request('/api/workspace/index');await load(cold);
 assert.deepEqual(Object.keys(await cache.get(scope,'c0')).sort(),['dependencies','document','effective_addons','version']);
 cold.close();
 f.source='最新加购';const warm=build();await warm.request('/api/workspace/index');const visible=[];
 await load(warm,{onRow(raw){visible.push(warm.editorAddons(raw.id,raw.addons)[0].text);}});
 assert.deepEqual(visible,['最新加购','最新加购']);assert.equal(f.calls.details.length,2);assert.equal(f.calls.catalog,2);
 const snap=await warm.maintenanceSnapshot();assert.equal(snap.configs.length,2);assert.equal(f.calls.details.length,2);
 const countBefore=f.calls.details.length;f.version='2';f.ids=['c1'];f.rev='r2';
 await warm.request('/api/workspace/index');await load(warm);
 assert.equal(f.calls.details.length,countBefore+1);assert.equal(await cache.get(scope,'c0'),undefined);
 f.version=undefined;await warm.request('/api/workspace/index');await load(warm);await load(warm);
 assert.equal(f.calls.details.length,countBefore+3);
 f.version='2';
 for(const [field,value,shop] of [['workspace','other','intel'],['user','someone','intel'],['endpoint','other','intel'],['endpoint','e','jonsbo']]){
  const before=f.calls.details.length,prev=f[field];f[field]=value;
  const separate=build(shop);await separate.request('/api/workspace/index');await load(separate);
  assert.equal(f.calls.details.length,before+1);separate.close();f[field]=prev;
 }
});

test('取消、清理、权限失效及成员变更会丢弃在途结果，清理后的旧写入不能复活',async()=>{
 for(const action of ['abort','clear','denied','close']){
  const {f,build,load,cache,idb}=fixture(10),main=build(),signal=new AbortController(),began=gate(),release=gate();
  f.beforeDetail=async id=>{
   if(f.calls.details.length===6)began.resolve();await release.promise;
   if(action==='denied'&&id==='c0')throw new NasApiError('FORBIDDEN',403);
  };
  await main.request('/api/workspace/index');let delivered=0;
  const loading=load(main,{signal:signal.signal,onRow(){delivered++;}});
  await began.promise;
  if(action==='clear')await clearNasDetailCache(idb);
  if(action==='abort')signal.abort();
  if(action==='close')main.close();
  release.resolve();await assert.rejects(loading);await nextTurn();
  assert.equal(delivered,0);assert.equal(f.calls.details.length,6);
  assert.equal(await cache.get(['e','w','u','intel'],'c0'),undefined);
 }
 const {f,build,load}=fixture(),main=build();await main.request('/api/workspace/index');f.user='new';
 await assert.rejects(load(main),{code:'MEMBER_CHANGED'});assert.equal(f.calls.details.length,0);
});

test('维护表复用磁盘原文，仍在最后重查整个索引版本',async()=>{
 const {f,build,load}=fixture(),main=build();await main.request('/api/workspace/index');await load(main);
 const reopened=build();await reopened.request('/api/workspace/index');
 const saved=await reopened.maintenanceSnapshot();assert.equal(saved.configs[0].id,'c0');assert.equal(f.calls.details.length,1);
 f.version='2';f.beforeDetail=()=>{f.rev='changed';};
 await assert.rejects(reopened.maintenanceSnapshot(),{code:'VERSION_CONFLICT'});
});

test('保存回执已确认时，仍持旧索引的加载必须从网络核实新版本',async()=>{
 const {f,build,load}=fixture(),main=build();await main.request('/api/workspace/index');
 let current;
 const open=()=>load(main,{onRow(raw){current=raw;main.attach(raw);}});
 await open();current.name='回执确认的新名称';main.stage(current);await main.flushDrafts();
 const receipt=await main.submit(current);assert.equal(receipt.version,'2');
 await open();assert.equal(current.name,'回执确认的新名称');assert.equal(f.calls.details.length,2);
 await main.request('/api/workspace/index');await open();assert.equal(f.calls.details.length,3);
 await open();assert.equal(f.calls.details.length,3);
});

test('同一成员仍是本店运营但写权限被撤回时终止旧批次，原先只读的成员可正常读取',async()=>{
 for(const key of ['workspace_writes','configuration_writes','catalog_writes','image_upload','shared_sources']){
  const {f,build,load}=fixture(),main=build();f.permissions={[key]:true};
  await main.request('/api/workspace/index');f.permissions={[key]:false};
  await assert.rejects(load(main),{code:'FORBIDDEN'});assert.equal(f.calls.details.length,0);assert.equal(main.canWrite(),false);
 }
 const {f,build,load}=fixture(),main=build();f.permissions={configuration_writes:false,workspace_writes:false};
 await main.request('/api/workspace/index');await load(main);assert.equal(f.calls.details.length,1);assert.equal(main.canWrite(),false);
});

test('冷批次不读已知空键，网络先送达、合并落盘后才完成；立刻重开只补变更的配置',async t=>{
 const {f,build,load,cache,idb}=fixture(65),main=build(),disk=gate(),delivered=gate();
 const putMany=cache.putMany.bind(cache),writes=[];
 t.mock.method(cache,'putMany',async(...args)=>{writes.push(args[1].length);await disk.promise;return putMany(...args);});
 const get=t.mock.method(cache,'get');
 await main.request('/api/workspace/index');let rows=0,finished=false;
 const task=load(main,{onRow(){if(++rows===65)delivered.resolve();}}).then(()=>{finished=true;});
 await delivered.promise;assert.equal(finished,false);assert.equal(get.mock.callCount(),0);
 disk.resolve();await task;assert.deepEqual(writes,[32,32,1]);main.close();
 const reopened=build('intel',{detailCache:createNasDetailCache(idb)});
 // 升版一套，另外 64 套沿用各自当前索引版本。
 f.versions.set('c5','2');f.rev='r2';await reopened.request('/api/workspace/index');f.calls.details=[];
 await load(reopened);assert.deepEqual(f.calls.details,['c5']);
});

test('跨实例全量清理或取消排队写入后不复活；写失败仍展示远端，下次重开可重拉',async t=>{
 for(const action of ['abort','clear','failure']){
  const {f,build,load,cache,idb}=fixture(33),main=build(),disk=gate(),writing=gate(),signal=new AbortController();
  const original=cache.putMany.bind(cache);
  t.mock.method(cache,'putMany',async(...args)=>{
   writing.resolve();await disk.promise;
   if(action==='failure')throw Error('模拟磁盘不可写');
   return original(...args);
  });
  await main.request('/api/workspace/index');let shown=0;
  const task=load(main,{signal:signal.signal,onRow(){shown++;}});
  await writing.promise;
  if(action==='clear')await clearNasDetailCache(idb);
  if(action==='abort')signal.abort();
  disk.resolve();
  if(action==='failure'){await task;assert.equal(shown,33);}else await assert.rejects(task,{name:'AbortError'});
  main.close();const nextCache=createNasDetailCache(idb);
  assert.equal(await nextCache.get(['e','w','u','intel'],'c0'),undefined);
  const next=build('intel',{detailCache:nextCache});await next.request('/api/workspace/index');f.calls.details=[];
  await load(next);assert.equal(f.calls.details.length,33);
 }
});

test('三次并发打开同一套按领取顺序恢复，同版保留已附着的显示投影，新版本替换旧显示',async()=>{
 const {f,build,load}=fixture(),main=build('intel',{detailCache:null}),entered=gate(),release=gate();
 let current=0,maximum=0,first=true;
 f.beforeDetail=async()=>{
  maximum=Math.max(maximum,++current);
  if(first){first=false;entered.resolve();await release.promise;}
  await nextTurn();current--;
 };
 await main.request('/api/workspace/index');
 let original;const replaced=[];
 const deliver=(raw,id,replace)=>{
  replaced.push(replace);
  if(!original){original={...raw,name:'只用于界面的名称'};main.attach(original);}
 };
 const loads=[load(main,{onRow:deliver})];
 await entered.promise;loads.push(load(main,{onRow:deliver}),load(main,{onRow:deliver}));await nextTurn();
 release.resolve();await Promise.all(loads);
 assert.equal(maximum,1);assert.deepEqual(replaced,[false,false,false]);assert.equal(main.priceDetailReady('c0'),true);
 assert.equal(main.documentFor(original).name,'配置c0');
 f.versions.set('c0','2');f.rev='r2';await main.request('/api/workspace/index');
 assert.equal(main.priceDetailReady('c0'),false);
 await load(main,{onRow:deliver});assert.equal(replaced.at(-1),true);
 assert.equal(main.priceDetailReady('c0'),false);
});

test('新服务维护表只读一次完整索引，结束前仍会发现版本变化',async()=>{
 const {f,build}=fixture();f.views=1;
 const main=build();await main.request('/api/workspace/index');
 const initial=f.calls.head;
 const saved=await main.maintenanceSnapshot();
 assert.equal(saved.configs[0].id,'c0');
 assert.deepEqual([f.calls.head-initial,f.calls.revisions],[1,1]);
 f.version='2';f.beforeDetail=()=>{f.rev='changed';};
 await assert.rejects(main.maintenanceSnapshot(),{code:'VERSION_CONFLICT'});
 assert.equal(f.calls.revisions,2);
});
