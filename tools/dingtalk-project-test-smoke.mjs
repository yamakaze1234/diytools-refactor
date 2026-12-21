// 回归通过包内 HTTPS 核对扫码、权限、库存和三店业务。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFile,mkdtemp} from 'node:fs/promises';
import {request} from 'node:https';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {companyMe,people,shops,workbenchRights} from '../services/nas-api/tools/cq360-test-contract.mjs';
import {companyDifference} from '../services/nas-api/tools/cq360-company-preview.mjs';
import {planSharedCostSync,sharedCostGoods} from '../apps/desktop/public/workbench/nas-cost-overlay.js';
import {createCompanyInventory,companyStockRows} from '../apps/desktop/public/workbench/cq360-inventory.js';
const {PGlite}=createRequire(new URL('../services/nas-api/package.json',import.meta.url))('@electric-sql/pglite');

const fixture=resolve(process.argv[2]);
const evidence=await mkdtemp(join(resolve(process.argv[3]),'service-check-'));
const secret=randomUUID();
const ca=await readFile(join(fixture,'test-ca.pem'));
let service,origin;
async function start(short=false){
  const runner=process.argv[4]??fileURLToPath(new URL('../services/nas-api/tools/dingtalk-project-acceptance.mjs',import.meta.url));
  service=spawn(process.argv[5]??process.execPath,[runner,fixture,evidence,...short?['--short-test-timeout']:[]],
    {env:{...process.env,DIYTOOLS_ACCEPTANCE_TOKEN:secret},stdio:['pipe','pipe','inherit']});
  const line=createInterface({input:service.stdout});
  origin=await Promise.race([once(line,'line').then(([url])=>url),once(service,'exit').then(([code])=>{throw Error('服务启动失败 '+code);})]);
  assert.match(origin,/^https:\/\/127\.0\.0\.1:\d+$/);
}
async function stop(){
  if(service.exitCode===null){service.stdin.end();await once(service,'exit');}
}
function call(path,{token,body,method=body===undefined?'GET':'POST',headers={}}={}){
  return new Promise((resolve,reject)=>{
    const req=request(origin+path,{method,ca,headers:{'x-workbench-deployment':'intel-production-dingtalk-test',
      ...(token?{authorization:'Bearer '+token,...token===secret?{}:{apikey:'cq360-local-demo'}}:{}),...(body===undefined?{}:{'content-type':'application/json'}),...headers}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',x=>text+=x);
      res.on('end',()=>resolve({code:res.statusCode,body:JSON.parse(text),headers:res.headers}));
    });
    req.on('error',reject);
    req.end(body===undefined?undefined:JSON.stringify(body));
  });
}
const auth=(path,body,token)=>call('/api/v1/auth/'+path,{token,body});
const command=(path,body={},token=secret)=>call('/api/v1/dingtalk-test/'+path,{token,body});
async function startScan(){
 const reply=check(await command('start'),200);
 assert.equal(reply.status,'waiting');
 assert.ok(reply.qr.size>=29&&reply.qr.path.startsWith('M'));
 assert.equal(reply.url,undefined);
 return reply;
}
async function confirm(attempt,employee){
 const {id}=attempt;
 assert.equal(check(await command('scan',{id,employee}),200).status,'scanned');
 return command('confirm',{id});
}
const exchange=(personalKey,header='x-personal-key')=>call('/functions/v1/get-key/exchange',{method:'POST',headers:{[header]:personalKey}});
async function signed(reply){
 const issued=check(reply,200);
 assert.equal(issued.status,'verified');
 assert.equal(issued.tokens,undefined);
 assert.ok(/^staff_[A-Za-z0-9_-]{43}$/.test(issued.personal_key),'模拟签发未提供格式正确的员工密钥');
 const session=check(await exchange(issued.personal_key),200);
 assert.equal(session.refresh_token,undefined);
 assert.equal(session.personal_key,undefined);
 assert.equal(session.access_token.split('.').length,3);
 return {...session,personal_key:issued.personal_key};
}
const inventory=(token,shop='intel')=>createCompanyInventory(async({after,goodsId,group})=>{
 const query=new URLSearchParams({order:'goods_id',limit:'1000'});
 if(after||goodsId)query.set('goods_id',after?'gt.'+after:'eq.'+goodsId);
 const result=await call('/rest/v1/'+encodeURIComponent('库存视图')+'?'+query,{
  token,headers:{apikey:'cq360-local-demo','x-workbench-test-shop':shop,...group?{'x-project-group':encodeURIComponent(group)}:{}}
 });
 return {status:result.code,body:JSON.stringify(result.code===200?{rows:result.body,range:result.headers['content-range'],
  revision:result.headers['x-workbench-inventory-snapshot']}:result.body)};
});
const route=(path,shop)=>'/api/v1/operations/'+path+'?shop_id='+shop;
const preview=(shop,ids)=>route('workspace/company-preview',shop)+'&products='+encodeURIComponent(JSON.stringify(ids));
const rpc=(token,apikey)=>call('/rest/v1/rpc/me',{token,body:{},headers:{apikey,'content-profile':'api'}});
const check=(response,code)=>{assert.equal(response.code,code,typeof response.body?.error==='string'?response.body.error:undefined);return response.body;};
// 前导零属于编号本身。重复 SPU、SKU 和异店归属分别阻止含糊的字段比较。
const sample={productId:'probe',spu:'0001',skuId:'0002',name:'测试规格',price:0,parts:[]};
const companySample={店铺ID:91001,SPU编码:'0001',SPU名称:'测试商品',类型:'整机',SKU信息:{'0002':{SKU名称:'测试规格',到手价:null}}};
const compare=(rows,company)=>companyDifference({shop:'intel',productIds:['probe'],rows,company,revision:'test'}).products[0];
assert.equal(compare([sample],[companySample]).skus[0].fields.find(field=>field.name==='到手价').after,0);
assert.match(compare([sample,sample],[companySample]).warnings.join(' '),/重复 SKU/);
assert.match(compare([sample,{...sample,productId:'other'}],[companySample]).warnings.join(' '),/相同 SPU/);
assert.match(compare([sample],[companySample,companySample]).warnings.join(' '),/公司端存在重复 SPU/);
assert.deepEqual(compare([sample],[{...companySample,店铺ID:91002}]).skus,[]);
// 让第二页重复上一页游标，校验重复页会丢弃结果且至多整批重读一次。
let duplicateReads=0;
const duplicateClient=createCompanyInventory(async({after})=>{
 duplicateReads++;
 const rows=after?[{goods_id:'1000'}]:Array.from({length:1000},(_,index)=>({goods_id:String(index+1)}));
 return {status:200,body:JSON.stringify({rows,range:after?'0-0/1':'0-999/1001',revision:'same'})};
});
assert.match((await duplicateClient.query('intel')).error,/重复/);
assert.equal(duplicateReads,4);
try{
  await start();
  assert.equal((await call('/healthz')).code,200);
  assert.equal((await call('/api/v1/me')).code,401);
  assert.match(check(await command('certificate'),200).validUntil,/^20\d\d-/);
  const desktop=check(await command('start',{channel:'desktop-demo'}),200);
  assert.equal(desktop.status,'desktop-confirm');
  assert.equal(desktop.qr,undefined);
  assert.equal(desktop.tokens,undefined);
  assert.equal((await command('scan',{id:desktop.id,employee:'viewer'})).code,409);
  const desktopTokens=await signed(await command('confirm',{id:desktop.id}));
  assert.equal(check(await command('permissions',{},desktopTokens.access_token),200).employeeId,'operator');
  assert.equal(check(await command('confirm',{id:desktop.id}),200).status,'used');
  const oldDesktop=check(await command('start',{channel:'desktop-demo'}),200);
  assert.equal(check(await command('cancel',{id:oldDesktop.id}),200).status,'cancelled');
  assert.equal(check(await command('confirm',{id:oldDesktop.id}),200).status,'cancelled');
  const cancel=await startScan();
  assert.equal((await command('confirm',{id:cancel.id})).code,409);
  assert.equal((await command('cancel',{id:cancel.id})).body.status,'cancelled');
  assert.equal((await command('scan',{id:cancel.id,employee:'operator'})).body.status,'cancelled');
  assert.equal((await command('fail',{id:(await startScan()).id})).body.status,'failed');
  assert.equal((await confirm(await startScan(),'disabled')).body.status,'disabled');
  const noShop=(await signed(await confirm(await startScan(),'no_access'))).access_token;
  assert.deepEqual(check(await command('permissions',{},noShop),200).shops,{});
  assert.equal((await call('/api/v1/me',{token:noShop})).code,403);
  const operatorAttempt=await startScan();
  const op=await signed(await confirm(operatorAttempt,'operator'));
  assert.equal((await command('confirm',{id:operatorAttempt.id})).body.status,'used');
  assert.equal((await command('confirm',{id:operatorAttempt.id})).body.personal_key,undefined);
  for(const shop of shops){
   const client=inventory(op.access_token,shop),snapshot=await client.query(shop);
   assert.ok(snapshot.rows.size>1000,snapshot.error);
   assert.equal(client.read(snapshot,'000051').available,0);
   assert.equal(client.read(snapshot,'000051').accounting,0);
   assert.equal(client.read(snapshot,'51').available,17);
   assert.match(client.read(snapshot,'000052').reason,/过期/);
   assert.match(client.read(snapshot,'000053').reason,/未返回/);
   assert.match(client.read(snapshot,'000054').reason,/未找到/);
   const matches=await client.query(shop,undefined,'000051');
   assert.deepEqual([...matches.rows.keys()],['000051']);
   assert.equal(matches.rows.get('000051').sku,snapshot.rows.get('51').sku);
   assert.throws(()=>client.forErp(snapshot,['000051','51'],{strict:true}),/重复编码/);
   assert.equal(client.forErp(snapshot,['000051'],{strict:true}).rows[0].erp,0);
   const projected=companyStockRows(client,snapshot,[{goodsId:'000051',erp:876,tax:888,nasManualTax:true}]);
   assert.deepEqual([projected[0].stockAvailable,projected[0].erp,projected[0].tax],[0,876,888]);
   assert.match((await client.query(shop,'组外项目组（模拟）')).error,/项目组库存权限/);
  }
  for(const [mode,expected] of [['partial',/部分返回/],['drift',/分页期间刷新/],['timeout',/超时/]]){
   check(await command('scenario',{kind:'inventory',mode}),200);
   assert.match((await inventory(op.access_token).query('intel')).error,expected);
  }
  check(await command('scenario',{kind:'inventory',mode:'empty'}),200);
  {
   const client=inventory(op.access_token),empty=await client.query('intel');
   assert.equal(empty.rows.size,0);
   assert.throws(()=>client.forErp(empty,[],{strict:true}),/保留原库存/);
  }
  check(await command('scenario',{kind:'inventory',mode:'no-name'}),200);
  {
   const client=inventory(op.access_token),snapshot=await client.query('intel');
   assert.equal(client.read(snapshot,'000051').available,0);
   assert.throws(()=>client.forErp(snapshot,['000051'],{strict:true}),/缺完整名称/);
  }
  check(await command('scenario',{kind:'inventory',mode:'normal'}),200);
  assert.equal((await inventory(noShop).query('intel')).denied,true);
  const user=op.access_token;
  const perms=check(await command('permissions',{},user),200);
  assert.equal(perms.uid,'demo-cq360:'+people.operator.id);
  assert.deepEqual(Object.keys(perms.shops),shops);
  const syncSnapshot=()=>call('/api/v1/operations/workspace/costs/sync-preview?shop_id=intel',{token:user})
    .then(result=>check(result,200).data);
  const oldCosts=await syncSnapshot();
  const companyStock=inventory(user),incoming=await companyStock.query('intel');
  const {rows:erpRows}=companyStock.forErp(incoming,sharedCostGoods(oldCosts),{strict:true});
  const {changes:syncChanges}=planSharedCostSync(oldCosts,erpRows,'erp','intel');
  assert.ok(syncChanges.length);
  // 复用正式事务，确认本机测试库三个店的 ERP 成本改变，原核算价不被公司价格覆盖。
  check(await call('/api/v1/operations/workspace/costs?shop_id=intel',{token:user,
    body:{operation_id:randomUUID(),changes:syncChanges.slice(0,2)}}),200);
  const savedCosts=await syncSnapshot();
  for(const change of syncChanges.slice(0,2))for(const shop of shops){
    assert.equal(savedCosts.stores[shop][change.id].erp,change.fields.erp);
    assert.equal(savedCosts.stores[shop][change.id].tax,oldCosts.stores[shop][change.id]?.tax);
  }
  const exchanged=check(await call('/functions/v1/get-key/exchange',{method:'POST',headers:{'x-personal-key':op.personal_key}}),200);
  assert.equal(exchanged.user.id,people.operator.id);
  assert.deepEqual(check(await rpc(exchanged.access_token,exchanged.apikey),200).permissions,exchanged.permissions);
  check(await call('/functions/v1/get-key/exchange',{method:'POST',headers:{'x-personal-key':'placeholder'}}),401);
  check(await rpc(exchanged.access_token,'invalid'),401);
  const limitedCompany=companyMe({...people.operator,writeStores:[exchanged.permissions.store_ids[1]]},exchanged.permissions.project_group_ids);
  assert.deepEqual(shops.filter(shop=>workbenchRights(people.operator,limitedCompany,shop).includes('edit')),['gigabyte']);
  assert.equal((await command('trace',{},user)).code,403);
  const me=check(await call('/api/v1/me',{token:user}),200);
  assert.deepEqual(me.shops.map(row=>[row.shop_id,row.role]),shops.map(shop=>[shop,'operations']));
  const viewer=(await signed(await confirm(await startScan(),'viewer'))).access_token;
  assert.deepEqual(check(await call('/api/v1/me',{token:viewer}),200).shops.map(row=>row.role),['viewer','viewer','viewer']);
  assert.equal((await call(route('workspace/configurations','gigabyte'),{token:viewer,body:{}})).code,403);
  assert.equal((await command('capability',{shop:'gigabyte',right:'export'},viewer)).code,200);
  assert.ok(check(await call(route('workspace-export-snapshot','gigabyte'),{token:viewer}),200).data.configs.length);
  assert.equal((await command('capability',{shop:'gigabyte',right:'sync'},viewer)).code,403);
  assert.equal((await call(route('workspace/profit/start','gigabyte'),{token:viewer,body:{}})).code,403);
  const limited=check(await call(route('workspace-catalog','gigabyte'),{token:viewer}),200);
  assert.ok(limited.data.costSource.length);
  assert.ok(limited.data.costSource.every(row=>!Object.hasOwn(row,'erp')&&!Object.hasOwn(row,'tax')));
  assert.equal((await call(route('catalog/shared-sources','intel'),{token:user,body:{}})).code,403);
  const previews=[];
  for(const shop of shops){
    const snap=()=>call(route('workspace-export-snapshot',shop)+'&include=configs',{token:user}).then(res=>check(res,200).data);
    const source=(await snap()).configs.find(row=>row.spu&&row.skuId);
    assert.ok(source,shop+' 须有一条可对应的 SPU');
    const path=route('configurations/'+encodeURIComponent(source.id),shop);
    const detail=check(await call(path,{token:user}),200).data;
    // 保留完整真实配置，只改名称及到手价，随后通过实际版本确认写入。
    const result=await call(path,{token:user,method:'PUT',
      body:{operation_id:randomUUID(),expected_version:detail.version,dependencies:detail.dependencies,
        document:{...detail.document,name:detail.document.name+' [权限测试]',price:(detail.document.price??6000)+3}}});
    check(result,200);
    assert.match(check(await call(path,{token:user}),200).data.document.name,/\[权限测试\]$/);
    const baseline=await snap();
    const status=async()=>check(await call(route('workspace-catalog',shop),{token:user}),200).data.pendingImageFreezes;
    const originals=await status();
    const url=preview(shop,[source.productId]);
    const compared=check(await call(url,{token:user}),200).data;
    const sku=compared.products[0].skus;
    assert.equal(compared.products[0].spu,source.spu);
    assert.equal(compared.status,'preview-only');
    assert.equal(compared.basis,'nas-saved');
    for(const expected of ['new','changed','unchanged','company-only'])assert.ok(sku.some(row=>row.state===expected),JSON.stringify(sku.map(row=>row.state)));
    assert.ok(!/123456\.78|当前ERP利润|核算利润|公司内部备注|模拟公司字段保留|sourceText/.test(JSON.stringify(compared)));
    assert.deepEqual(check(await call(url,{token:user}),200).data,compared);
    assert.deepEqual(await snap(),baseline);
    assert.deepEqual(await status(),originals);
    check(await call(url,{token:user,method:'POST',body:{}}),405);
    check(await call(url,{token:viewer}),403);
    check(await call(url,{token:noShop}),403);
    check(await call(preview(shop,[source.productId,source.productId]),{token:user}),400);
    previews.push({shop,path,url,productId:source.productId,states:sku.map(row=>row.state)});
  }
  const mismatch=check(await call(preview('intel',[previews[1].productId]),{token:user}),200).data.products[0];
  assert.equal(mismatch.status,'conflict');
  assert.equal(mismatch.spu,null);
  const jonsbo=check(await call(route('workspace-export-snapshot','jonsbo')+'&include=configs',{token:user}),200).data;
  const missing=jonsbo.configs.find(row=>!row.skuId);
  assert.match(check(await call(preview('jonsbo',[missing.productId]),{token:user}),200).data.products[0].warnings[0],/缺少有效 SKU/);
  // 三店写操作必须同时通过 API 权限和数据库角色校验。
  const crossShop={operation_id:randomUUID(),changes:[{id:'101095',action:'global_tax',expected_version:null,expected_versions:{intel:null,gigabyte:null,jonsbo:null},fields:{tax:888}}]};
  check(await call(route('workspace/costs','intel'),{token:user,body:crossShop}),403);
  check(await command('scenario',{kind:'revoke',employee:'operator',shop:'intel',enabled:true}),200);
  assert.equal((await call(route('workspace-index','intel'),{token:user})).code,403);
  assert.deepEqual(Object.keys(check(await command('permissions',{},user),200).shops),['gigabyte','jonsbo']);
  check(await command('scenario',{kind:'fault',enabled:true}),200);
  assert.equal((await call(route('workspace-index','gigabyte'),{token:user})).code,503);
  check(await command('scenario',{kind:'fault',enabled:false}),200);
  const admin=(await signed(await confirm(await startScan(),'admin'))).access_token;
  assert.equal(check(await command('trace',{},admin),200).employees.length,6);
  const colleague=await signed(await confirm(await startScan(),'collaborator'));
  {
   const client=inventory(colleague.access_token,'gigabyte'),snapshot=await client.query('gigabyte');
   assert.equal(client.read(snapshot,'000051').available,0);
   assert.equal(client.read(snapshot,'000051').accounting,null);
   assert.equal(client.read(snapshot,'000051').erp,null);
   assert.throws(()=>client.forErp(snapshot,['000051'],{strict:true}),/单价成本/);
  }
  const editor=colleague.access_token;
  check(await call(route('workspace-export-snapshot','gigabyte'),{token:editor}),403);
  check(await command('capability',{shop:'gigabyte',right:'export'},editor),403);
  const giga=check(await call(route('workspace-index','gigabyte'),{token:editor}),200).data.summaries;
  const configPath=route('configurations/'+encodeURIComponent(giga[0].id),'gigabyte');
  const ownerDetail=async()=>check(await call(configPath,{token:admin}),200).data;
  const editorDetail=async()=>check(await call(configPath,{token:editor}),200).data;
  const saveEditor=async(detail,document,dependencies=detail.dependencies)=>check(await call(configPath,{
    token:editor,method:'PUT',body:{operation_id:randomUUID(),expected_version:detail.version,dependencies,document},
  }),200);
  let before=await ownerDetail();
  const wpsImport={...(before.document.wpsImport??{}),sourceText:'核算利润 998877'};
  check(await call(configPath,{token:admin,method:'PUT',body:{operation_id:randomUUID(),expected_version:before.version,
    dependencies:before.dependencies,document:{...before.document,wpsImport}}}),200);
  before=await ownerDetail();
  const redacted=await editorDetail();
  assert.ok(Object.keys(redacted.dependencies.costs).length);
  assert.equal(redacted.document.wpsImport.sourceText,undefined);
  const price=redacted.document.price??6000;
  await saveEditor(redacted,{...redacted.document,price:price+101});
  const after=await ownerDetail();
  assert.equal(after.document.price,price+101);
  assert.equal(after.document.wpsImport.sourceText,wpsImport.sourceText);
  for(const list of ['parts','actualParts']){
    assert.deepEqual(after.document[list].map(row=>[row.lineId,row.erp,row.tax]),before.document[list].map(row=>[row.lineId,row.erp,row.tax]));
  }
  const candidateCosts=check(await call(route('workspace-catalog','gigabyte'),{token:admin}),200).data;
  const target=(await editorDetail()).document.actualParts.find(row=>row.goodsId);
  const replacement=candidateCosts.costSource.find(row=>row.goodsId!==target.goodsId&&typeof row.erp==='number'&&typeof row.tax==='number');
  assert.ok(replacement);
  const editable=await editorDetail();
  const {sourceId,...targetFields}=target;
  const actualParts=editable.document.actualParts.map(row=>row.lineId===target.lineId?
    {...targetFields,goodsId:replacement.goodsId,name:replacement.name||'审核换件样本'}:row);
  const dependencies={...editable.dependencies,costs:{...editable.dependencies.costs,[replacement.goodsId]:candidateCosts.costVersions[replacement.goodsId]}};
  await saveEditor(editable,{...editable.document,actualParts},dependencies);
  const changed=(await ownerDetail()).document.actualParts.find(row=>row.lineId===target.lineId);
  assert.equal(changed.erp,replacement.erp);assert.equal(changed.tax,replacement.tax);
  assert.equal((await command('employee-status',{employee:'collaborator',enabled:false},user)).code,403);
  check(await command('employee-status',{employee:'collaborator',enabled:false},admin),200);
  assert.equal((await exchange(colleague.personal_key)).code,401);
  assert.equal((await confirm(await startScan(),'collaborator')).body.status,'disabled');
  check(await command('employee-status',{employee:'collaborator',enabled:true},admin),200);
  assert.equal((await confirm(await startScan(),'collaborator')).body.status,'verified');
  const group=exchanged.permissions.project_group_ids[0];
  check(await command('scenario',{kind:'group',employee:'operator',group,enabled:true}),200);
  assert.deepEqual(check(await rpc(exchanged.access_token,exchanged.apikey),200).permissions.project_group_ids,[]);
  for(const {url} of previews)check(await call(url,{token:user}),403);
  assert.equal((await inventory(user).query('intel')).denied,true);
  await stop();
  const db=new PGlite({dataDir:join(evidence,'pg'),database:'diy_workbench'});
  try{
    const roles=(await db.query("SELECT shop_id,role FROM (SELECT * FROM intel_access.shop_roles UNION ALL SELECT * FROM gigabyte_access.shop_roles UNION ALL SELECT * FROM jonsbo_access.shop_roles) a WHERE uid=$1",[perms.uid])).rows;
    assert.deepEqual(roles,[]);
    await db.exec('SET ROLE diy_api_intel_production');
    await assert.rejects(db.query("SELECT workbench_sources.global_tax('intel','workbench-main',$1,'101095',$2::jsonb,$3::jsonb,$4,$5)",
      [perms.uid,JSON.stringify(crossShop.changes[0].expected_versions),JSON.stringify(crossShop.changes[0].fields),crossShop.operation_id,randomUUID()]),/FORBIDDEN/);
  }finally{await db.close();}
  await start(true);
  assert.equal((await auth('refresh',{refresh_token:op.personal_key})).code,401);
  // 同一把先前签发并用旧头登录的演练密钥，重启后使用公司新版头部兑换及续票。
  const renewed=check(await exchange(op.personal_key,'x-access-key'),200).access_token;
  const renewedAgain=check(await exchange(op.personal_key,'x-access-key'),200);
  assert.notEqual(renewedAgain.access_token,renewed);
  assert.equal(renewedAgain.user.id,people.operator.id);
  check(await call('/functions/v1/get-key/exchange',{method:'POST',headers:{'x-access-key':op.personal_key,'x-personal-key':op.personal_key}}),400);
  assert.deepEqual(check(await command('permissions',{},renewed),200).shops,{});
  check(await command('scenario',{kind:'group',employee:'operator',group,enabled:false}),200);
  assert.deepEqual(Object.keys(check(await command('permissions',{},renewed),200).shops),['gigabyte','jonsbo']);
  check(await call(route('workspace-index','intel'),{token:renewed}),403);
  check(await command('scenario',{kind:'revoke',employee:'operator',shop:'intel',enabled:false}),200);
  const persisted=check(await call(previews[0].path,{token:renewed}),200).data;
  assert.match((persisted.document??persisted).name,/\[权限测试\]$/);
  check(await command('scenario',{kind:'expire',employee:'operator'}),200);
  assert.equal((await exchange(op.personal_key)).code,401);
  assert.equal((await call(route('workspace-index','intel'),{token:renewed})).code,401);
  const timedOut=await startScan();
  assert.equal((await command('scan',{id:timedOut.id,employee:'operator'})).body.status,'scanned');
  await new Promise(resolve=>setTimeout(resolve,650));
  const refreshed=await startScan();
  assert.notEqual(timedOut.qr.path,refreshed.qr.path);
  assert.equal((await command('confirm',{id:timedOut.id})).body.status,'authorization-timeout');
  console.log(JSON.stringify({passed:true,evidence,previews,checks:['desktop-demo-explicit-confirm','desktop-demo-replay','desktop-demo-cancel','scan-confirm','scan-replay','stock-cursor-pages','stock-exact-id','stock-duplicate-code','stock-partial','stock-drift','stock-duplicate-page-retry','stock-timeout','stock-stale','stock-zero','stock-empty','stock-no-name','stock-no-cost','stock-revoke','stock-preserve-tax','three-shop-stock-sync-readback','cancel','fail','disabled','no-access',
    'shop-role','export-permit-deny','cost-import-redaction','cost-preserved','changed-part-cost','cross-shop-api-and-db-denied',
    'sync-denied','shared-denied','three-shop-save','group-and-shop-revoke-persistence','fail-closed','admin-trace','admin-disable','reopen',
    'session-expiry','authorization-timeout','offline-scan','certificate','sdk-exchange-and-me','existing-key-with-new-header','preview-missing-and-shop-conflict',
    'preview-duplicate-identity-and-leading-zero','preview-zero-writes']}));
}finally{
  if(service)await stop();
}
