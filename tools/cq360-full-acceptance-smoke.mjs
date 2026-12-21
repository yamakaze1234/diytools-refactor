import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {request} from 'node:https';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {splitErpName,partErpName} from '../apps/desktop/public/workbench/erp-part-description.js';
import {createCompanyInventory} from '../apps/desktop/public/workbench/cq360-inventory.js';
import {planNasErpRows} from '../apps/desktop/public/workbench/nas-cost-overlay.js';

const [program,state]=process.argv.slice(2);
const engine=join(program,'验收服务'),fixture=join(engine,'fixture');
const ca=await readFile(join(fixture,'test-ca.pem'));
const seed=JSON.parse(await readFile(join(fixture,'real-samples.json'),'utf8'));
const skuSamples=await readFile(join(fixture,'sku-preview-samples.json'),'utf8').then(JSON.parse,error=>{
 if(error.code!=='ENOENT')throw error;
 return null;
});
const shops=Object.keys(seed.shops);
const deployment='intel-production-dingtalk-test';
const checked={};
await mkdir(state,{recursive:true});

async function start(){
 const secret=randomUUID();
 const child=spawn(join(engine,'node.exe'),[join(engine,'services/nas-api/tools/dingtalk-project-acceptance.mjs'),fixture,state],
  {cwd:engine,windowsHide:true,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:'',
   DIYTOOLS_ACCEPTANCE_TOKEN:secret,DIYTOOLS_COMPANY_SAMPLE_READONLY:'1',DIYTOOLS_COMPANY_LOCAL_EDITS:'1'}});
 child.stderr.on('data',data=>process.stderr.write(data));
 const lines=createInterface({input:child.stdout});
 const close=async()=>{if(child.exitCode!==null)return;child.stdin.end();await once(child,'exit');};
 try{
  const next=await Promise.race([once(lines,'line'),once(child,'exit').then(([code])=>{throw Error('回环测试服务提前退出 '+code);})]);
  const origin=new URL(next[0]);
  assert.equal(origin.hostname,'127.0.0.1');
  const call=(path,token,method='GET',body)=>new Promise((resolve,reject)=>{
   const req=request(new URL(path,origin),{ca,method,headers:{apikey:'cq360-local-demo','x-workbench-deployment':deployment,
     ...(token?{authorization:'Bearer '+token}:{}),...(body?{'content-type':'application/json'}:{})}},res=>{
    const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);
    res.on('end',()=>{try{resolve({status:res.statusCode,json:JSON.parse(Buffer.concat(chunks))});}catch(error){reject(error);}});
   });
   req.on('error',reject);req.setTimeout(25000,()=>req.destroy(Error('回环请求超时')));
   req.end(body?JSON.stringify(body):undefined);
  });
  const grant=async rights=>(await expect(call('/api/v1/dingtalk-test/company-sample',secret,'POST',
    {uid:'cq360-local:'+'a'.repeat(64),shops:Object.keys(rights),rights}),200)).sample_access;
  return {call,grant,close};
 }catch(error){await close();throw error;}
}
async function expect(task,status){
 const r=await task;
 assert.equal(r.status,status,[r.json.error,r.json.field,r.json.details?.field,r.json.details?.reason].filter(Boolean).join(' '));
 return r.json;
}
const api=(path,shop)=>'/api/v1/operations/'+path+'?shop_id='+shop;
const editor=['read','cost','inventory','edit','sync','export'];
const grants={intel:editor,gigabyte:['read','inventory','edit','sync'],jonsbo:['read','inventory']};
const first=await start();
let saved;
try{
 const token=await first.grant(grants);
 for(const shop of shops){
  const idx=(await expect(first.call(api('workspace-index',shop),token),200)).data;
  assert.equal(idx.summaries.length,seed.shops[shop].configurations.length);
  checked[shop]={configurations:idx.summaries.length};
  const catalog=(await expect(first.call(api('workspace-catalog',shop),token),200)).data;
  const cost=catalog.costSource.find(row=>row.goodsId==='62998');
  assert.ok(cost);
  const display=splitErpName(partErpName(cost));
  assert.match(display.main,/棱镜5Pro/);
  assert.match(display.spec,/650-1800转/);
  assert.match(display.spec,/PWM\/ARGB/);
  if(shop!=='intel')assert.ok(!Object.hasOwn(cost,'tax')&&!Object.hasOwn(cost,'erp'));
  const input=seed.shops[shop].configurations.find(config=>config.skuId&&config.actualParts.some(part=>part.goodsId==='62998'));
  const path=api('configurations/'+encodeURIComponent(input.id),shop);
  const before=(await expect(first.call(path,token),200)).data;
  const stored=before.document.parts.map(({goodsId,name})=>({goodsId,name}));
  assert.deepEqual(stored,input.parts.map(({goodsId,name})=>({goodsId,name})));
  if(shop!=='jonsbo'){
   const document={...before.document,name:before.document.name+' [隔离验收]',price:(before.document.price??6500)+1};
   const body={operation_id:randomUUID(),expected_version:before.version,dependencies:before.dependencies,document};
   await expect(first.call(path,token,'PUT',body),200);
   const after=(await expect(first.call(path,token),200)).data;
   assert.equal(after.document.name,document.name);
   assert.equal(after.document.price,document.price);
   if(shop==='intel')saved={path,name:document.name,price:document.price};
   checked[shop].localSave=true;
  }else{
   await expect(first.call(path,token,'PUT',{}),403);
   checked[shop].viewerWriteDenied=true;
  }
 }
 if(skuSamples){
  const all=await first.grant(Object.fromEntries(shops.map(shop=>[shop,['read','edit','sync']])));
  checked.sku={};
  checked.skuBinding={noSpuLinks:0,mixedLinks:0,validSku:0,skippedInMixed:0};
  for(const shop of shops){
   const index=(await expect(first.call(api('workspace-catalog',shop),all),200)).data;
   assert.ok(skuSamples[shop].every(id=>index.pendingImageFreezes.some(row=>row.productId===id)));
   const endpoint=api('workspace/company-preview',shop)+'&products='+encodeURIComponent(JSON.stringify(skuSamples[shop]));
   await expect(first.call(endpoint),401);
   const result=(await expect(first.call(endpoint,all),200)).data.products;
   const [synthetic,actual]=result;
   for(const sku of Object.values(synthetic.bundle.SKU信息)){
    const [ram,fan,disk]=sku.SKU明细;
    assert.equal(ram.n,2);
    assert.equal(ram.升级项[0].升级价差,199);
    assert.equal(ram.升级项[0].升级配置[0].n,1);
    assert.equal(fan.是否赠品,true);
    assert.equal(disk.升级项[0].升级价差,398);
    assert.equal(disk.升级项[0].升级配置.at(-1).n,2);
   }
   assert.ok(actual.bundle);
   assert.ok(actual.skus.some(row=>row.state==='company-only'));
   assert.ok(!JSON.stringify(result).includes('123456.78'));
   assert.ok([403,405].includes((await first.call(endpoint,all,'POST',{})).status));
   checked.sku[shop]={source:actual.spu,synthetic:synthetic.spu,queue:true,profitHidden:true,writeDenied:true};
   // 通过最终包真实的本地只读路由复核三店副本中缺编号和混合绑定的链接。
   const byLink=Map.groupBy(seed.shops[shop].configurations,row=>row.productId);
   const targets=[...byLink].filter(([,rows])=>rows.every(row=>!row.spu)||rows.some(row=>row.spu&&row.skuId)&&rows.some(row=>!row.skuId));
   for(let offset=0;offset<targets.length;offset+=20){
    const page=targets.slice(offset,offset+20);
    const path=api('workspace/company-preview',shop)+'&products='+encodeURIComponent(JSON.stringify(page.map(([id])=>id)));
    const previews=(await expect(first.call(path,all),200)).data.products;
    assert.equal(previews.length,page.length);
    for(const [id,rows] of page){
     const product=previews.find(row=>row.productId===id);
     if(rows.every(row=>!row.spu)){
      assert.equal(product.status,'skipped');
      assert.equal(product.bundle,null);
      assert.ok(product.skus.every(row=>row.state==='skipped'));
      checked.skuBinding.noSpuLinks++;
     }else{
      const bound=rows.filter(row=>row.skuId).map(row=>row.skuId).sort();
      const skipped=product.skus.filter(row=>row.state==='skipped');
      assert.deepEqual(Object.keys(product.bundle.SKU信息).sort(),bound);
      assert.equal(skipped.length,rows.length-bound.length);
      assert.ok(product.skus.some(row=>row.state==='company-only'));
      checked.skuBinding.mixedLinks++;
      checked.skuBinding.validSku+=bound.length;
      checked.skuBinding.skippedInMixed+=skipped.length;
     }
    }
   }
  }
  const read=await first.grant({intel:['read']});
  const scoped=api('workspace/company-preview','intel')+'&products='+encodeURIComponent(JSON.stringify(skuSamples.intel));
  await expect(first.call(scoped,read),403);
  await expect(first.call(scoped,all),401);
 }
 const costToken=skuSamples?await first.grant(grants):token;
 const input=(await expect(first.call(api('workspace-catalog','intel'),costToken),200)).data;
 const old=input.costSource.find(row=>row.nasManualTax===true);
 assert.ok(old);
 const stockAt='2026-12-18T03:18:00Z', syncAt='2026-12-18T03:26:00Z';
 const before=new Map([[old.goodsId,{document:old,version:input.costVersions[old.goodsId]}]]);
 const observation={goodsId:old.goodsId,name:old.erpName||old.name,sku:'OFFLINE',erp:20,stockAvailable:0,
  stockIncomingAvailable:6,stockUpdatedAt:stockAt,erpCategory:'不得写入'};
 const plan=planNasErpRows([observation],before,'erp',syncAt,{companyLocalEdits:true});
 assert.ok(!Object.hasOwn(plan.changes[0].fields,'erpCategory'));
 assert.equal(plan.changes[0].fields.erpManualSyncedAt,syncAt);
 assert.equal(plan.changes[0].fields.stockUpdatedAt,stockAt);
 assert.equal(planNasErpRows([{goods_id:old.goodsId,tax:old.tax}],before,'tax-file',syncAt,{companyLocalEdits:true}).changes.length,0);
 await expect(first.call(api('workspace/costs','intel'),costToken,'POST',{operation_id:randomUUID(),changes:plan.changes}),200);
 const target=(await expect(first.call(api('workspace-catalog','intel'),costToken),200)).data.costSource.find(row=>row.goodsId===old.goodsId);
 assert.equal(target.tax,old.tax);
 assert.equal(target.nasManualTax,true);
 assert.equal(target.stockAvailable,0);
 assert.equal(target.stockIncomingAvailable,6);
 assert.equal(target.erpManualSyncedAt,syncAt);
 assert.equal(target.stockUpdatedAt,stockAt);
 assert.equal(target.erpCategory,old.erpCategory);
 checked.erp={temporalFields:true,zero:true,incoming:true,manualPreserved:true,categoryPreserved:true};
 await expect(first.call(api('workspace/costs','gigabyte'),costToken,'POST',{operation_id:randomUUID(),changes:plan.changes}),403);
 await expect(first.call(api('workspace/sales-publish','intel'),costToken,'POST',{}),403);
 await expect(first.call(api('workspace-index','intel')),401);
 const narrowed=await first.grant({intel:['read']});
 await expect(first.call(api('workspace-index','intel'),costToken),401);
 await expect(first.call(saved.path,narrowed,'PUT',{}),403);
 await expect(first.call(api('workspace-index','gigabyte'),narrowed),403);
 const noInventory=(await expect(first.call(api('workspace-catalog','intel'),narrowed),200)).data;
 assert.ok(!Object.hasOwn(noInventory.costSource[0],'stockAvailable'));
 checked.revoked={priorTokenDenied:true,shopDenied:true,editDenied:true};
}finally{await first.close();}
const second=await start();
try{
 const token=await second.grant(grants);
 const post=(await expect(second.call(saved.path,token),200)).data.document;
 assert.equal(post.name,saved.name);
 assert.equal(post.price,saved.price);
 checked.reopen=true;
}finally{await second.close();}
const now=Date.parse('2026-12-18T03:22:00Z');
const make=(goodsId,sku,name,qty)=>({goods_id:goodsId,商品名称:name,商品编码:sku,最终可销:qty,待入可销:2,单价成本:17,大分类:'不得写入',同步时间:'2026-12-18T03:18:00Z'});
const rows=[make('1','A','型号完整',0),make('2','B','不知道现货',null),make('3','C','以星号排除*',1),make('4','D','重号1',1),make('5','D','重号2',1)];
const response={status:200,body:JSON.stringify({range:'0-4/5',rows,companyLive:true})};
const client=createCompanyInventory(async()=>response,()=>now,{preferFull:()=>true});
const matches=client.forErp(await client.query('intel'),rows.map(r=>r.goods_id),{localApply:true}).rows;
assert.equal(matches.length,1);
assert.equal(matches[0].stockAvailable,0);
assert.equal(matches[0].stockIncomingAvailable,2);
assert.ok(!Object.hasOwn(matches[0],'erpCategory'));
const denied=createCompanyInventory(async()=>({status:403,body:'{"error":"FORBIDDEN"}'}),()=>now);
assert.equal((await denied.query('intel')).denied,true);
const broken=createCompanyInventory(async()=>{throw Error('offline');},()=>now);
assert.ok((await broken.query('intel')).error);
console.log(JSON.stringify({...checked,syntheticInventoryStates:true},null,2));
