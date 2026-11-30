// 合成三店库验证持平同步、历史和原有全局恢复。浏览与预览不会写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startSourceAcceptance,fixtureActor,fixtureWorkspace,fixtureDeployment} from '../tools/shared-sources-acceptance.mjs';
import {createNasApiClient,nasShopIds} from '../../../apps/desktop/public/workbench/nas-api-client.js';
import {planNasErpRows,planSharedCostSync} from '../../../apps/desktop/public/workbench/nas-cost-overlay.js';

const fixture=process.argv[2];
if(!fixture)throw Error('请指定合成三店 SQL fixture');
test('确认同步才解除持平手动价，单店与三店均准确清理覆盖并保留独立核算价',async()=>{
 const root=await mkdtemp(join(tmpdir(),'diy-v24-tax-follow-'));
 const api=await startSourceAcceptance({fixture,root,authenticate:async authorization=>({uid:authorization.slice(7),workspaceId:fixtureWorkspace})});
 const client=(shopId,uid=fixtureActor)=>createNasApiClient({shopId,nativeRequest:(path,options)=>
  fetch(api.url+path,{...options,headers:{...options.headers,authorization:'Bearer '+uid,'x-workbench-deployment':fixtureDeployment}})});
 const shops=Object.fromEntries(nasShopIds.map(id=>[id,client(id)])),single=client('intel','fixture_legacy03'),id='100001';
 const read=(shop,goods=id)=>shops[shop].resource('costs',goods);
 const submit=(owner,changes,operationId=randomUUID())=>owner.workspaceWrite('costs',{operation_id:operationId,changes});
 const row=(cost,tax,action='tax_file')=>({id:cost.document.goodsId,action,expected_version:cost.version,fields:{tax}});
 const setManual=async(shop,tax,goods=id)=>{
  await submit(shops[shop],[row(await read(shop,goods),tax,'tax_edit')]);
  // 填入有效历史全局标记与旧暂代标记，确认同步会一起清除。
  await api.db.query('UPDATE '+shop+'_live.intel_cost_overrides SET document=document||$2::jsonb WHERE goodsid=$1',
   [goods,JSON.stringify({globalTax:{base:20,baseManual:false,value:tax},nasProvisionalTax:true})]);
 };
 const alias=async shop=>(await api.db.query("SELECT bool_or(fields?'tax' OR legacy?'tax') AS tax FROM workbench_sources.aliases WHERE entry_id=$1 AND shop_id=$2",[id,shop])).rows[0].tax;
 const historyCount=async(shop,op)=>(await api.db.query('SELECT count(*)::int AS n FROM '+shop+'_live.price_history WHERE operation_id=$1',[op])).rows[0].n;
 try{
  for(const name of ['020-workbench-global-tax','021-workbench-alias-addons','027-quotation-identity-invalidation','028-cross-shop-cost-sync',
   '029-manual-tax-protection','030-incoming-stock','031-erp-category','033-source-default-tax-and-erp-name','035-source-shared-global-tax'])
   await api.db.exec(await readFile(new URL('../sql/'+name+'.sql',import.meta.url),'utf8'));
  assert.deepEqual((await single.me()).shops.filter(r=>r.role==='operations').map(r=>r.shop_id),['intel']);
  await setManual('intel',1200);
  const before=await read('intel'),peer=await read('gigabyte');
  assert.equal(await alias('intel'),true);
  const baseline=new Map([[id,before]]);
  const same=planNasErpRows([{goods_id:id,tax:1200.00}],baseline,'tax-file','2026-11-30');
  const different=planNasErpRows([{goods_id:id,tax:1180}],baseline,'tax-file','2026-11-30');
  assert.equal(same.autoFollowRows.length,1);assert.equal(different.protectedRows.length,1);assert.equal(different.changes.length,0);
  assert.deepEqual(await read('intel'),before);
  const skipped=await submit(single,[row(before,1180)]);
  assert.equal(skipped.changes[0].skipped,'manual_tax');
  assert.deepEqual(await read('intel'),before);
  const localOp=randomUUID();
  assert.equal((await submit(single,same.changes,localOp)).changes[0].autoFollow,true);
  const followed=await read('intel');
  assert.deepEqual([followed.document.tax,followed.document.nasManualTax,followed.document.globalTax,followed.document.nasProvisionalTax],[1200,false,undefined,undefined]);
  assert.equal(await alias('intel'),false);assert.equal(await historyCount('intel',localOp),0);
  assert.deepEqual(await read('gigabyte'),peer);
  const source=await single.catalog('shared-sources',id);
  await single.saveCatalog('shared-sources',id,'replace',{operation_id:randomUUID(),expected_version:source.version,
   document:{id,edits:{intel:{values:{name:'本店来源维护后仍跟表'},restore:[]}}}});
  assert.equal((await read('intel')).document.tax,1200);
  assert.equal((await shops.intel.resource('sources','fixture-local')).document.tax,1200);
  await submit(single,[row(await read('intel'),1250)]);
  assert.equal((await read('intel')).document.tax,1250);
  assert.equal(await alias('intel'),false);

  for(const [shop,tax] of [['intel',1200],['gigabyte',1200],['jonsbo',1180]])await setManual(shop,tax);
  await api.db.exec(`UPDATE intel_live.parts SET attrs=attrs||'{"taxOverride":{"goodsId":"100001","base":1200,"value":1200}}'
   WHERE configuration_id='fixture-overlap' AND goodsid='100001' AND part_kind='actual'`);
  const independent=async()=>(await shops.intel.detail('fixture-overlap')).document.actualParts.find(part=>part.goodsId===id).taxOverride;
  const override=await independent();assert.equal(override.value,1200);
  const snap=await shops.intel.costSyncSnapshot();
  const shared=planSharedCostSync(snap,[{goods_id:id,tax:1200}],'tax','intel');
  assert.deepEqual(shared.autoFollowRows.map(r=>r.shop),['英特尔','技嘉']);
  assert.deepEqual(shared.protectedRows.map(r=>r.shop),['乔思伯']);
  assert.deepEqual(await shops.intel.costSyncSnapshot(),snap);
  const sharedOp=randomUUID();
  assert.equal((await submit(shops.intel,shared.changes,sharedOp)).changes[0].autoFollow,true);
  for(const shop of ['intel','gigabyte']){
   const {document}=await read(shop);
   assert.deepEqual([document.tax,document.nasManualTax,document.globalTax,document.nasProvisionalTax],[1200,false,undefined,undefined]);
   assert.equal(await alias(shop),false);
   assert.equal(await historyCount(shop,sharedOp),0);
  }
  assert.equal((await read('jonsbo')).document.tax,1180);
  assert.equal((await read('jonsbo')).document.nasManualTax,true);
  assert.equal(await alias('jonsbo'),true);
  assert.deepEqual(await independent(),override);
  const next=planSharedCostSync(await shops.intel.costSyncSnapshot(),[{goods_id:id,tax:1250}],'tax','intel');
  await submit(shops.intel,next.changes);
  assert.equal((await read('intel')).document.tax,1250);assert.equal((await read('gigabyte')).document.tax,1250);
  assert.equal((await read('jonsbo')).document.tax,1180);
  assert.deepEqual(await independent(),override);

  // 三店起点不同，输入恰好等于其中一家原价，也必须能走真正的全局恢复入口。
  const goods='9900012',prices=[200,220,240];
  for(const [index,shop] of nasShopIds.entries())await submit(shops[shop],[row(await read(shop,goods),prices[index])]);
  const sharedSource=await shops.intel.catalog('shared-sources',goods);
  await shops.intel.saveCatalog('shared-sources',goods,'replace',{operation_id:randomUUID(),expected_version:sharedSource.version,
   document:{id:goods,edits:{shared:{values:{tax:200},restore:[]}}}});
  const marked=Object.fromEntries(await Promise.all(nasShopIds.map(async shop=>[shop,await read(shop,goods)])));
  assert.deepEqual(nasShopIds.map(shop=>marked[shop].document.globalTax.base),prices);
  await submit(shops.intel,[{id:goods,action:'global_tax',fields:{restore:true},expected_version:marked.intel.version,
   expected_versions:Object.fromEntries(nasShopIds.map(shop=>[shop,marked[shop].version]))}]);
  for(const [index,shop] of nasShopIds.entries()){
   const {document}=await read(shop,goods);
   assert.equal(document.tax,prices[index]);assert.equal(document.globalTax,undefined);
  }
  console.log(root);
 }finally{await api.close();}
});
