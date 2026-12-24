// 仅使用虚构编号，覆盖字符串身份、版本和图序的跨入口契约。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {PGlite} from '../../../services/nas-api/node_modules/@electric-sql/pglite/dist/index.js';
import {attach} from '../../../services/nas-api/tools/detail-map-acceptance.mjs';
import {clampBatchSize,missing,queueState,selectBatch,skipJob} from '../public/workbench/detail-map-ui.js';
import {targetId,detailChanged,requiresReview,ownerOf,editorLink,externalId,products,plan,applyManualBindings,normalizeManualBindings,retainManualBindings,validate,imageKey} from '../public/workbench/detail-map-model.js';

const shop={id:'intel',name:'测试店'};
const id='9000000000000000001',spu='00012345678901234567890';
const url='https://fxg.jinritemai.com/ffa/g/create?product_id='+id;
const rows=Array.from({length:4},(_,i)=>({
 id:'c'+i,productId:'wb-A',shopId:shop.id,skuId:'900000000000001'+i,spu,productUrl:url,version:i<2?'标准':'进阶'
}));
const p=products(rows,shop)[0];
const detail=Array.from({length:8},(_,i)=>({url:'https://img.test/'+(i+1)}));
const data={schema:'doudian.detail-map.v1',shop:shop.name,productId:id,spu:' '+spu+' ',
 detected:{productId:id,shop:shop.name,spu},specs:[],shared:[],warnings:[],
 skus:rows.map(r=>({skuId:r.skuId,images:[],names:[]})).reverse(),detail:plan(detail,2,[2,2]),start:2,counts:[2,2]};
test('内外键分离，前导零、反序 SKU 与双版连续编号',()=>{
 const m=validate(p,data);
 assert.equal(m.workbenchProductId,'wb-A');assert.equal(m.doudianProductId,id);assert.equal(m.spu,spu);
 assert.deepEqual(p.counts,[2,2]);assert.deepEqual(m.detail.map(x=>x.number),[null,1,2,null,3,4,null,null]);
 assert.equal(m.detail[3].role,'gap');assert.equal(m.detail[3].url,detail[3].url);
 assert.deepEqual(plan(detail,5,[4,0]).slice(4).map(x=>x.number),[1,2,3,4]);
 assert.throws(()=>plan(detail,5,[2,2]));assert.throws(()=>plan(detail,0,[1,0]));
});
test('拒绝错店、数字截断、同 SPU 翻新、错 SKU 与图序冲突',()=>{
 for(const patch of [{shop:'其他店'},{spu:123},{productId:123},{productId:id+'0'},
  {skus:data.skus.map(()=>data.skus[0])},{counts:[1,3]},
  ...[{position:0},{pending:true},{conflict:true},{role:'v2'},{number:0},{url:'javascript:void(0)'}].map(x=>({detail:[{...data.detail[0],...x},...data.detail.slice(1)]}))]){
  assert.throws(()=>validate(p,{...data,...patch}));
 }
 assert.throws(()=>validate(p,data,{spu,productId:id+'0'}));
});
test('只认可指定编辑页的单一 ID，相同素材仅消除同域转码差异',()=>{
 assert.equal(externalId(url),id);
 for(const v of [url+'&product_id='+id,url.replace('https','http'),url.replace('fxg.','foo.'),url+'x'])assert.equal(externalId(v),'');
 const a='https://a.ecombdimg.com/ecom-shop-material/demo.png';
 assert.equal(imageKey(a),imageKey(a.replace('/ecom-shop','/obj/ecom-shop')+'~tplv-x'));
 assert.notEqual(imageKey(a),imageKey(a.replace('a.','b.')));
});

test('仅后台 URL 产生可导航 ID，买家页和空地址允许人工首绑',()=>{
 for(const productUrl of ['','   ','https://haohuo.jinritemai.com/views/product/item?id='+id,'javascript:alert(1)',id]){
  const item=products(rows.map(r=>({...r,productUrl})),shop)[0];
  assert.equal(item.hasProductUrl,!!productUrl.trim());
  assert.equal(item.doudianProductId,'');assert.equal(validate(item,data).productId,id);
 }
 assert.throws(()=>validate(products(rows.map((r,i)=>i?r:{...r,productUrl:url+'1'}),shop)[0],data));
 assert.throws(()=>validate(products(rows.map(r=>({...r,productUrl:url+'&product_id='+id})),shop)[0],data));
});
test('缺项、错店、零交集与主备关系分开核对',()=>{
 for(const patch of [{spu:''},{spu:'00023'},{skus:[]},{skus:data.skus.slice(1)}])
  assert.ok(validate(p,{...data,...patch}).differences.length);
 const blank={...data,shop:'',detected:{...data.detected,shop:''}};
 assert.throws(()=>validate(p,blank));assert.ok(validate(p,{...blank,shop:p.shop}).differences.length);
 const foreign={...data,skus:data.skus.map(x=>({...x,skuId:'8'+x.skuId}))};
 assert.throws(()=>validate(p,foreign));assert.equal(validate(p,foreign,null,false,true).associationConflict,true);
 const both=[...rows.map(r=>({...r,productUrl:''})),...rows.map(r=>({...r,productId:'wb-B',spu:id,productUrl:''}))];
 const relation={shopId:shop.id,productId:id,originalSpu:spu,originalKey:'wb-A',backupKey:'wb-B'};
 const plain=products(both,shop)[1],backup=products(both,shop,[relation])[1];
 assert.equal(validate(plain,data).linkedOriginalSpu,null);
 assert.equal(validate(backup,data).linkedOriginalSpu,spu);
 assert.equal(validate(backup,data).actualSpu,id);assert.deepEqual(validate(backup,data).differences,[]);
 assert.equal(validate(backup,{...data,skus:data.skus.slice(1)}).linkedOriginalSpu,null);
 assert.throws(()=>validate(backup,foreign));
});

test('部分加载保留槽位且仅允许原始预览，外部导入与落库都拒绝',()=>{
 for(const n of [0,3]){
  const value={...data,pending:true,loaded:n,detail:data.detail.map((r,i)=>i<n?r:{...r,url:'',pending:true})};
  assert.equal(validate(p,value,null,true,true).detail.length,8);
  assert.throws(()=>validate(p,value,null,false,true));
  assert.throws(()=>validate(p,value));
 }
});

// 15 条采集记录只使用虚构编号，模拟主备判断前的空位与错号。
const full=Array.from({length:15},(_,i)=>String(1000000000000000+i));
const incomplete=['','9999999999999999',...full.slice(2)];
const oneBlank=['',...full.slice(1)];
function sample(wb,live=full){
 const item=products(wb.map((skuId,i)=>({...rows[0],id:'c'+i,skuId})),shop)[0];
 const images=full.map(n=>({url:'https://img.test/'+n}));
 const value={...data,start:1,counts:[15,0],detail:plan(images,1,[15,0]),skus:live.map(skuId=>({skuId,images:[],names:[]}))};
 return {item,value};
}
test('空位不能解释的外来 SKU、满行缺号和非空零交集均阻断',()=>{
 for(const [wb,live] of [[incomplete,full],[full,[...full.slice(1),'9000000000000000']],
  [full.slice(0,14).concat(''),['9000000000000000']]]){
  const {item,value}=sample(wb,live);
  const preview=validate(item,value,null,false,true);
  assert.equal(preview.associationConflict,true);
  assert.match(preview.differences.join(' '),/SKU 关联冲突/);
  assert.throws(()=>validate(item,{...preview,reviewedDifferences:true}),/SKU 关联冲突/);
 }
});
test('单纯空位、全空和少读子集仍按差异提示',()=>{
 for(const [wb,live] of [[oneBlank,full],[full.map(()=>''),full],[full,full.slice(2)],[full,oneBlank]]){
  const {item,value}=sample(wb,live),m=validate(item,value);
  assert.equal(m.associationConflict,false);assert.match(m.differences.join(' '),/SKU 缺项/);
 }
});
test('按解析结果统一识别后台地址，混入买家链不影响，冲突或非法参数阻断',()=>{
 const upper='HTTPS://FXG.JINRITEMAI.COM/ffa/g/create?product_id=123',lower='https://fxg.jinritemai.com/ffa/g/create?product_id=456';
 const product=(...urls)=>products(urls.map((productUrl,i)=>({...rows[i],productUrl})),shop)[0];
 assert.equal(editorLink(upper).id,'123');assert.equal(product(upper).doudianProductId,'123');
 assert.equal(product(upper,lower).urlConflict,true);
 assert.equal(product(upper,upper.toLowerCase(),'https://buyer.test/item?product_id=456','').urlConflict,false);
 assert.equal(editorLink('123').id,'');
 for(const bad of [upper+'&product_id=123',upper+'x',upper.replace('123',''),upper.replace('FXG','user@FXG'),upper.replace('.COM','.COM:8443')]){
  assert.equal(product(bad).urlConflict,true);assert.equal(editorLink(bad).id,'');
 }
});
test('部分加载异常跳过后释放快照，状态和成功计数一致',()=>{
 const job={data:{pending:true},error:'待加载'};
 assert.deepEqual(queueState(job),{label:'异常',done:false});skipJob(job);
 assert.equal(job.data,null);assert.equal(job.error,'');assert.equal(queueState(job).label,'跳过');
 const jobs=[job,{skip:true,data:{}},{data:{pending:true}},{data:{associationConflict:true}},{data:{},error:'错误'},{data:{simulated:true}},{data:{}}];
 assert.equal(jobs.filter(x=>queueState(x).done).length,2);
 assert.equal(queueState(jobs[1]).label,'跳过');
});
const testConfigurations="(configuration_id text,shop_id text,product_id text,sku text,spu text,fields jsonb,workspace_order int,archived_at timestamp,version int NOT NULL DEFAULT 1,name text NOT NULL DEFAULT '')";
async function acceptancePipe(t,skuIds,relations=[]){
 const db=new PGlite(),input=new PassThrough(),output=new PassThrough();
 let queued=Promise.resolve();
 const underRole=fn=>{const next=queued.then(fn);queued=next.catch(()=>{});return next;};
 t.after(async()=>{input.end();output.end();await queued;await db.close();});
 await db.exec('CREATE SCHEMA intel_live; CREATE TABLE intel_live.configurations'+testConfigurations);
 for(const [i,sku] of skuIds.entries())await db.query('INSERT INTO intel_live.configurations VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)',['c'+i,'intel','wb-A',sku,spu,JSON.stringify({productUrl:url,version:'标准'}),i]);
 await attach({db,input,output,underRole,relations});
 async function request(action,map,options){
  const receipt=once(output,'data');
  input.write(JSON.stringify({action,shopId:'intel',workbenchProductId:'wb-A',map,...options})+'\n');
  return JSON.parse((await receipt)[0].toString());
 }
 return {db,request,underRole};
}

test('真实隔离库管道原子补空并分列回执',async t=>{
 const wbShop={id:'intel',name:'英特尔官方旗舰店'},manualSpu='0000000000000000042';
 const relation={shopId:'intel',backupKey:'wb-A',originalKey:'wb-B',productId:id,originalSpu:spu};
 const {db,request,underRole}=await acceptancePipe(t,full,[relation]);
 const table='intel_live.configurations';
 const getRows=async()=>(await db.query(`SELECT configuration_id AS id,shop_id AS "shopId",product_id AS "productId",
  sku AS "skuId",spu,fields->>'productUrl' AS "productUrl",fields->>'version' AS version,archived_at,version::int AS revision
  FROM ${table} ORDER BY workspace_order,configuration_id`)).rows;
 const active=async()=>(await getRows()).filter(r=>r.shopId==='intel'&&r.productId==='wb-A'&&!r.archived_at);
 async function reset(){
  await db.exec(`DELETE FROM public.detail_maps; DELETE FROM ${table} WHERE configuration_id LIKE 'extra-%';
   UPDATE ${table} SET spu=CASE WHEN workspace_order%2=0 THEN NULL ELSE E' \\t' END,
   fields=CASE WHEN workspace_order%2=0 THEN fields-'productUrl' ELSE jsonb_set(fields,'{productUrl}','"  "') END,version=1`);
 }
 async function addRow(key,spu,shopId='intel',archived=null){
  await db.query(`INSERT INTO ${table} VALUES($1,$2,$3,'001',$4,'{"productUrl":"","version":"标准"}',99,$5)`,
   ['extra-'+key+'-'+shopId+'-'+!!archived,shopId,key,spu,archived]);
 }
 async function preview(opts={}){
  const items=products((await getRows()).filter(row=>!row.archived_at),wbShop,[relation]);
  const item=items.find(item=>item.workbenchProductId==='wb-A');
  const {value}=sample(full);
  const map=validate(item,{...value,shop:wbShop.name,spu:manualSpu,
   detected:{...value.detected,shop:wbShop.name,spu:' 00033 '},...opts});
  return {...map,confirmedAt:'2026-12-19',reviewedDifferences:true};
 }
 async function save(map,backfillSpu=true){
  const receipt=await request('save',map,{backfillSpu,includeBackfill:true});
  assert.equal(receipt.ok,true,receipt.error);
  const {stored,backfill}=receipt.value;
  assert.equal(Object.hasOwn(stored,'backfill'),false);
  assert.deepEqual((await request('read')).value,stored);
  return {stored,backfill};
 }
 await t.test('补齐两列、保留前导零和上市时间，保护归档与他店',async()=>{
  await reset();
  await addRow('wb-A','', 'intel','2026-12-01');
  await addRow('wb-A','', 'jonsbo');
  const protectedRows=(await getRows()).filter(r=>r.archived_at||r.shopId!=='intel');
  const {stored,backfill}=await save(await preview());
  assert.deepEqual(backfill,{urlUpdated:true,spuUpdated:true,urlSkipped:null,spuSkipped:null});
  assert.equal(stored.detected.spu,' 00033 ');
  assert.equal(stored.spu,manualSpu);
  assert.ok((await active()).every(r=>r.productUrl===url&&r.spu===manualSpu&&r.revision===2));
  assert.deepEqual((await getRows()).filter(r=>r.archived_at||r.shopId!=='intel'),protectedRows);
 });
 await t.test('优先保留已有值，同一字段的混合配置也不拆分补写',async()=>{
  await reset();
  await db.query(`UPDATE ${table} SET spu='765',fields=jsonb_set(fields,'{productUrl}','"https://buyer.test/keep"') WHERE workspace_order=0`);
  const before=await active();
  const {backfill}=await save(await preview());
  assert.deepEqual(backfill,{urlUpdated:false,spuUpdated:false,urlSkipped:'already-set',spuSkipped:'already-set'});
  assert.deepEqual(await active(),before);
 });
 await t.test('预览后独立抢填的链接或 SPU 保留，另一列仍按条件补全',async()=>{
  for(const raced of ['url','spu']){
   await reset();
   const map=await preview();
   await underRole(()=>db.exec(raced==='url'?
    `UPDATE ${table} SET fields=jsonb_set(fields,'{productUrl}','"https://buyer.test/late"') WHERE workspace_order=1`:
    `UPDATE ${table} SET spu='0099' WHERE workspace_order=1`));
   const before=await active();
   const {backfill}=await save(map);
   assert.deepEqual(backfill,{urlUpdated:raced==='spu',spuUpdated:raced==='url',
    urlSkipped:raced==='url'?'already-set':null,spuSkipped:raced==='spu'?'already-set':null});
   assert.deepEqual((await active()).map(r=>[r.productUrl,r.spu]),before.map(r=>[
    raced==='spu'?url:r.productUrl,raced==='url'?manualSpu:r.spu]));
  }
 });
 await t.test('模拟、未勾选、未确认与不规范 SPU 不补 SPU',async()=>{
  await reset();
  assert.deepEqual((await save(await preview({simulated:true}))).backfill,
   {urlUpdated:false,spuUpdated:false,urlSkipped:'simulated',spuSkipped:'simulated'});
  assert.ok((await active()).every(r=>r.revision===1));
  await reset();
  assert.match((await request('save',{...await preview(),reviewedDifferences:false},
   {backfillSpu:true,includeBackfill:true})).error,/核对双方差异/);
  assert.ok((await active()).every(r=>r.revision===1));
  assert.equal((await save(await preview(),false)).backfill.spuSkipped,'not-selected');
  assert.ok((await active()).every(r=>r.productUrl===url&&!r.spu?.trim()));
  await reset();
  assert.equal((await save({...await preview(),spu:manualSpu+' '})).backfill.spuSkipped,'invalid-spu');
 });
 await t.test('另一活动商品或映射占用 SPU 时只补链接，副链采用自身 ID',async()=>{
  for(const occupied of ['product','mapping']){
   await reset();
   if(occupied==='product')await addRow('wb-B',manualSpu);
   else await db.query(`INSERT INTO public.detail_maps VALUES('intel','wb-B',$1,'{}')`,[manualSpu]);
   assert.deepEqual((await save(await preview())).backfill,
    {urlUpdated:true,spuUpdated:false,urlSkipped:null,spuSkipped:'conflict'});
  }
  await reset();
  await addRow('wb-B',spu);
  await db.query(`UPDATE ${table} SET spu=$1 WHERE product_id='wb-A'`,[id]);
  const {stored,backfill}=await save(await preview({spu,detected:{productId:id,shop:wbShop.name,spu}}));
  assert.equal(stored.linkedOriginalSpu,spu);
  assert.equal(backfill.spuSkipped,'already-set');
  assert.ok((await active()).every(r=>r.productUrl===url&&r.spu===id));
 });
 await t.test('提交时触发迟发约束，完整回滚定位、链接、SPU 和行版本',async()=>{
  await reset();
  const before=await getRows();
  const map=await preview();
  // 延迟到 COMMIT 才报错；触发时必须已同时看到定位和两列补空。
  await db.exec(`CREATE FUNCTION fail_detail_commit() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN IF NEW.spu IS DISTINCT FROM '${manualSpu}' OR NEW.fields->>'productUrl' IS DISTINCT FROM '${url}' OR
   NOT EXISTS (SELECT 1 FROM public.detail_maps WHERE internal_id=NEW.product_id AND external_id='${id}')
   THEN RETURN NULL; END IF;
   RAISE EXCEPTION '模拟延迟约束' USING ERRCODE='23514'; END $$;
   CREATE CONSTRAINT TRIGGER detail_commit AFTER UPDATE ON ${table}
   DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_detail_commit()`);
  const response=await request('save',map,{backfillSpu:true,includeBackfill:true});
  assert.deepEqual(response,{ok:false,error:'测试库操作失败'});
  assert.equal((await request('read')).value,null);
  assert.deepEqual(await getRows(),before);
  await db.exec(`DROP TRIGGER detail_commit ON ${table}; DROP FUNCTION fail_detail_commit()`);
  assert.equal((await save(map)).backfill.spuUpdated,true);
 });
});

test('真实 PGlite 管道保存端重查空位和错号，即使已确认也拒绝，纯缺项确认可存',async t=>{
 const {db,request}=await acceptancePipe(t,incomplete);
 async function save(wb,reviewedDifferences){
  const {item,value}=sample(wb),name='英特尔官方旗舰店';
  const map=validate({...item,shop:name},{...value,shop:name,detected:{...value.detected,shop:name}},null,false,true);
  return request('save',{...map,associationConflict:false,confirmedAt:'2026-12-18',reviewedDifferences});
 }
 assert.match((await save(incomplete,true)).error,/SKU 关联冲突/);
 assert.equal((await db.query('SELECT * FROM public.detail_maps')).rows.length,0);
 await db.query('UPDATE intel_live.configurations SET sku=$1 WHERE workspace_order=1',[full[1]]);
 assert.match((await save(oneBlank,false)).error,/核对双方差异/);
 assert.equal((await save(oneBlank,true)).ok,true);
});

test('真实 PGlite 子进程仅在确认后保存纯数字人工 SPU，保留前导零和页面原值', {timeout:20_000},async t=>{
 // 通过真实 stdio 启动同一个保存处理器；临时库只有合成工作台行。
 const fixture=`
  import {PGlite} from '@electric-sql/pglite';
  import {attach} from './tools/detail-map-acceptance.mjs';
  const {skuIds,spu,url}=JSON.parse(process.argv[1]);
  const db=new PGlite();
  await db.exec('CREATE SCHEMA intel_live; CREATE TABLE intel_live.configurations'+${JSON.stringify(testConfigurations)});
  for (const [i,sku] of skuIds.entries()) await db.query('INSERT INTO intel_live.configurations VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)',['c'+i,'intel','wb-A',sku,spu,JSON.stringify({productUrl:url,version:'标准'}),i]);
  await attach({db,underRole:fn=>fn()});
  process.stdin.once('end',()=>db.close());
  console.log(JSON.stringify({ready:true}));
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',fixture,JSON.stringify({skuIds:full,spu,url})],{
  cwd:new URL('../../../services/nas-api/',import.meta.url),stdio:['pipe','pipe','pipe'],windowsHide:true
 });
 const exited=once(child,'exit');
 const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 let stderr='';
 child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
 t.after(async()=>{child.stdin.end();const [code]=await exited;assert.equal(code,0,stderr);});
 async function receipt(){
  const line=await lines.next();
  assert.equal(line.done,false,stderr);
  return JSON.parse(line.value);
 }
 async function request(action,map){
  child.stdin.write(JSON.stringify({action,shopId:'intel',workbenchProductId:'wb-A',map})+'\n');
  return receipt();
 }
 assert.deepEqual(await receipt(),{ready:true});
 const name='英特尔官方旗舰店';
 const {item,value}=sample(full);
 const preview=(manualSpu,detectedSpu)=>validate({...item,shop:name},{
  ...value,shop:name,spu:manualSpu,detected:{productId:id,shop:name,spu:detectedSpu??''}
 });
 let saved=await request('save',{...preview(spu,spu),confirmedAt:'2026-12-19',reviewedDifferences:true});
 assert.equal(saved.ok,true,saved.error);
 const manualSpu='0000000000000000042';
 for(const detectedSpu of [undefined,'',' 000000033 ']){
  const map={...preview(manualSpu,detectedSpu),confirmedAt:'2026-12-19'};
  if(detectedSpu===undefined)delete map.detected.spu;
  for(const reviewedDifferences of [undefined,false]){
   assert.match((await request('save',{...map,reviewedDifferences})).error,/核对双方差异/);
   assert.deepEqual(await request('read'),saved);
  }
  for(const bad of ['',42,'00042a']){
   assert.match((await request('save',{...map,spu:bad,reviewedDifferences:true})).error,/SPU/);
   assert.deepEqual(await request('read'),saved);
  }
  saved=await request('save',{...map,reviewedDifferences:true});
  assert.equal(saved.ok,true,saved.error);
  assert.equal(saved.value.spu,manualSpu);
  assert.equal(saved.value.actualSpu,spu);
  assert.deepEqual(saved.value.detected,map.detected);
  assert.deepEqual(await request('read'),saved);
 }
});

test('维护导航按已存、关系、后台地址、实际 SPU 依次选择，拒绝猜测',()=>{
 assert.equal(targetId({...p,relation:{productId:'2'}},{productId:'1'}),'1');
 assert.equal(targetId({...p,relation:{productId:'2'}}),'2');
 assert.equal(targetId(p),id);
 assert.equal(targetId({...p,doudianProductId:''}),spu);
 assert.equal(targetId({...p,doudianProductId:'',spu:'非数字'}),'');
});
test('上新无预设 ID，首次与差异需确认，已绑完整一步保存，同店禁止重绑',()=>{
 const item={...p,doudianProductId:''},m=validate(item,data);
 assert.equal(requiresReview(item,m,null),true);
 assert.equal(requiresReview(item,m,m),false);
 assert.equal(requiresReview(item,{...m,manual:true},m),true);
 assert.equal(requiresReview(item,{...m,differences:['缺项']},m),true);
 const other={...item,record:m};
 assert.equal(ownerOf([item,other],item,id),other);
 assert.equal(ownerOf([item,{...other,shopId:'jonsbo'}],item,id),undefined);
 assert.throws(()=>validate(item,{...data,loaded:0}),/未全部核验/);
});
test('读取器只有上新和登录免注入，确认采回重新比对当前页面 ID',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=name=>readFile(new URL('../../../tools/doudian-lab/'+name+'.cs',import.meta.url),'utf8');
 assert.match(await source('Engine'),/mode is not \("manual-publish" or "login"\).*guard.js/);
 const reader=await source('WorkbenchReader');
 assert.match(reader,/var current=CurrentId\(\);[\s\S]*current!=CurrentId\(\)/);
 assert.ok(reader.includes('NOT_LOGGED_IN')&&reader.includes('/ffa/g/list'));
});

test('真实未定位包含独立备用链，模拟队列另含测试商品和缺 SPU 样本',()=>{
 const main={spu:'1'},backup={spu:'2',relation:{productId:'2'}},mock={simulatedOnly:true,spu:''};
 const items=[main,backup,mock,{...backup,record:{}},{...mock,record:{}}];
 assert.deepEqual(missing(items),[main,backup]);
 assert.deepEqual(missing(items,true),[main,backup,mock]);
 main.record={productId:'1'};
 assert.deepEqual(missing(items),[backup]);
});
test('分批只选当前未定位、未处理的链接并限制每批档位',()=>{
 const rows=Array.from({length:27},(_,i)=>({workbenchProductId:String(i+1)}));
 rows[0].record={};rows[1].simulatedOnly=true;
 for(const size of [10,15,20]){
  const head=selectBatch(rows,size);
  assert.equal(head.length,size);
  assert.equal(head[0].workbenchProductId,'3');
  const tail=selectBatch(rows,size,new Set(head.map(row=>row.workbenchProductId)));
  assert.equal(tail[0].workbenchProductId,String(size+3));
  assert.equal(tail.length,Math.min(size,25-size));
 }
 for(const invalid of [9,21,'',null,Infinity,'bad'])assert.equal(clampBatchSize(invalid),15);
 assert.equal(clampBatchSize('20'),20);
});
test('上新普通入口与带 ID 续滚共用可编辑模式，Rust 限定空值例外',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=file=>readFile(new URL(file,import.meta.url),'utf8');
 const ui=await source('../public/workbench/detail-map-ui.js');
 assert.ok(ui.includes("on('scroll',()=>manual(publishing?'manual-publish':'manual-maintain',undefined,true))"));
 assert.ok(ui.includes('publish&&resume?m?.productId'));
 const rust=await source('../src-tauri/src/detail_lab.rs');
 assert.ok(rust.includes('matches!(action, "manual-publish" | "login")'));
 assert.ok(rust.includes('!(allow_empty && id.is_empty()) && !digits(id)'));
 assert.ok(rust.includes('value.as_str().ok_or('));
 const reader=await source('../../../tools/doudian-lab/WorkbenchReader.cs');
 assert.match(reader,/publish && !mock && string.isNullOrEmpty\(id\)\s*\? "\/ffa\/g\/list" : "\/ffa\/g\/create\?product_id="\+targetId/i);
 assert.match(reader,/mode=="login" \|\| probe \|\| publish/);
 assert.ok(reader.includes('① 新建并保存发布商品 → ② 点开该商品「编辑」（普通编辑或高级编辑均可）→ ③ 按钮变黄后点采集'));
 assert.match(reader,/\(manual \|\| key == id\)\?key:null/);
 // 模拟页工厂逐次读取本批次请求，保护可编辑模式参数仍原样传入。
 assert.ok(reader.includes('mock ? Fixture : null, mode)'));
 const engine=await source('../../../tools/doudian-lab/Engine.cs');
 assert.ok(engine.includes('mode is not ("manual-publish" or "login")'));
});
test('原生确认卡在二次采集后先丢弃已取消或已替换的确认',async()=>{
 const {readFile}=await import('node:fs/promises');
 const reader=await readFile(new URL('../../../tools/doudian-lab/WorkbenchReader.cs',import.meta.url),'utf8');
 assert.match(reader,/bool IsCurrentConfirmation\(int seq\)=>seq==confirmSeq&&confirm\.Visible&&!IsDisposed/);
 assert.match(reader,/void Ask\(string text,string\? data\)\{\s*confirmSeq\+\+/);
 assert.match(reader,/stay\.Click\+=\(_,\_\)=>\{\s*\/\/[^\n]*\n\s*confirmSeq\+\+;pending=null;confirm\.Visible=false/);
 assert.match(reader,/yes\.Click\+=async[\s\S]*?int seq=confirmSeq;\s*var expected=pending;[\s\S]*?await Scan\(\);\s*if\(!IsCurrentConfirmation\(seq\)\)return;\s*if\(expected!=actual\)[\s\S]*?closing=true;result=expected;Close\(\);\s*\}catch\(Exception ex\)\{if\(IsCurrentConfirmation\(seq\)\)question\.Text=ex\.Message;\}/);
 assert.match(reader,/read\.Click\+=async[\s\S]*?FromSeconds\(5\)[\s\S]*?正在自动滚动加载详情图…[\s\S]*?await FillLazyImages[\s\S]*?await Scan\(\)[\s\S]*?AssociationWarning\(data\)[\s\S]*?warning\.Visible=true;\s*return;[\s\S]*?Ask\(loaded<count/);
 assert.doesNotMatch(reader,/Alt\+I|框选 · Esc 撤销/);
});
test('控件圆角与缩略图裁切分离，禁止切角',async()=>{
 const {readFile}=await import('node:fs/promises');
 const css=await readFile(new URL('../public/workbench/detail-map.css',import.meta.url),'utf8');
 assert.doesNotMatch(css,/border-radius:\s*8px;\s*border-radius:\s*10px|clip-path/i);
 assert.ok(css.includes('.dd-progress-fill{border-radius:8px}'));
 assert.ok(css.includes('.dd-thumb,.dd-thumb:hover{border-radius:10px;overflow:hidden}'));
});

const material=full.map(n=>({url:'https://a.ecombdimg.com/ecom-shop-material/'+n}));
const transcoded=material.map(({url})=>({url:url.replace('/ecom-shop','/obj/ecom-shop')+'~tplv-x'}));
const reordered=material.toReversed();
const extended=[...material,{url:material[0].url+'-new'}];
const layoutFor=images=>plan(images,1,[15,0]);
test('真实 PGlite 管道按库内全图序复核，未确认拒写并保留整行',async t=>{
 const {db,request}=await acceptancePipe(t,full);
 const {value}=sample(full),name='英特尔官方旗舰店';
 const payload=(images,start,reviewedDifferences)=>({
  ...value,shop:name,detected:{...value.detected,shop:name},shopId:'intel',workbenchProductId:'wb-A',doudianProductId:id,
  loaded:images.length,detail:plan(images,start,[15,0]),start,confirmedAt:'2026-12-19',differences:[],reviewedDifferences
 });
 const initial=await request('save',payload(material,1,true));
 assert.equal(initial.ok,true,initial.error);
 assert.equal(initial.value.detail.length,15);
 for(const images of [material,transcoded]){
  const receipt=await request('save',payload(images,1,false));
  assert.equal(receipt.ok,true,receipt.error);
  assert.deepEqual(receipt.value.detail,layoutFor(images));
 }
 const before=await request('read');
 const table=()=>db.query('SELECT * FROM public.detail_maps');
 const rowsBefore=(await table()).rows;
 for(const [images,start] of [[reordered,1],[extended,2]]){
  for(const reviewed of [undefined,false]){
   assert.match((await request('save',payload(images,start,reviewed))).error,/核对双方差异/);
   assert.deepEqual(await request('read'),before);
   assert.deepEqual((await table()).rows,rowsBefore);
  }
 }
 for(const [images,start] of [[reordered,1],[extended,2]]){
  const confirmed=await request('save',payload(images,start,true));
  assert.equal(confirmed.ok,true,confirmed.error);
  assert.deepEqual(confirmed.value.detail,plan(images,start,[15,0]));
  assert.deepEqual(await request('read'),confirmed);
 }
});
test('基于全部图片与位置复核，15 图倒序、增加一图和模拟切换需确认，等价转码不用',()=>{
 const {item,value}=sample(full);
 const saved=validate(item,{...value,detail:layoutFor(material)});
 for(const images of [reordered,extended,[...material.slice(0,-1),extended.at(-1)]]){
  const next=validate(item,{...value,detail:layoutFor(images)},saved);
  assert.deepEqual(next.differences,[]);
  assert.equal(detailChanged(saved,next),true);
  assert.equal(requiresReview(item,next,saved),true);
 }
 for(const images of [material,transcoded]){
  const next=validate(item,{...value,detail:layoutFor(images)},saved);
  assert.equal(detailChanged(saved,next),false);
  assert.equal(requiresReview(item,next,saved),false);
 }
 assert.equal(requiresReview(item,{...saved,simulated:true},saved),true);
});

test('离线浏览器回归使用实际弹窗及可控回执',async t=>{
 // Windows 用系统 Edge。所有页面请求都经离线夹具，抖店和图片域不会收到流量。
 const browser=await chromium.launch(process.platform==='win32'?{channel:'msedge'}:{});
 t.after(()=>browser.close());
 const summaries=['111','222'].flatMap((spu,i)=>full.map((skuId,n)=>({
  id:spu+'-'+n,shopId:shop.id,productId:i?'wb-B':'wb-A',product:'【模拟】'+spu,spu,skuId,version:'标准'
 })));
 const makeMap=(productId,images=material)=>({
  ...sample(full).value,productId,spu:productId,detected:{productId,spu:productId,shop:shop.name},
  detail:layoutFor(images),loaded:images.length
 });
 const saved=makeMap('111');
 async function setup(t,record=null,{live=false,first=null,replies={},detached=false,cooldown=0,total=3,
  selected='wb-A',selectedFields={},selectedRows,fixtureShop=shop,database,relations=[],open='doudian-detail-map-open',viewport,theme='light'}={}){
  const page=await browser.newPage();
  if(viewport)await page.setViewportSize(viewport);
  page.setDefaultTimeout(8000);
  t.after(()=>page.close());
  if(database){
   // 用真实隔离管道回读预设和定位，浏览器采集仍使用离线图集。
   let pending=Promise.resolve();
   await page.exposeFunction('detailStore',request=>{
    const next=pending.then(async()=>{
     const result=await database(request.action,request.map,request);
     if(!result.ok)throw Error(result.error);
     return result.value;
    });
    pending=next.catch(()=>{});
    return next;
   });
  }
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.origin!=='https://fixture.invalid')return route.abort();
   if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<div class="product-heading"><button id="edit-product"></button></div><section id="workspace-tools"><div class="tool-group"><h3>批量维护</h3><div class="nav"><button id="global-batch-open">批量修改配件</button><button>输出源维护</button></div></div></section>'});
   if(!/^\/workbench\/[a-z0-9-]+\.(js|css)$/.test(url.pathname))return route.abort();
   return route.fulfill({path:fileURLToPath(new URL('../public'+url.pathname,import.meta.url))});
  });
  await page.goto('https://fixture.invalid/');
  await page.evaluate(async ({shop,summaries,record,first,replies,detached,cooldown,selected,selectedFields,relations,open,theme})=>{
   document.documentElement.dataset.workbenchTheme=theme;
   const {install}=await import('/workbench/detail-map-ui.js');
   const {products,validate}=await import('/workbench/detail-map-model.js');
   const test=window.detailTest={record,calls:[],allowed:true,selected,next:null,defer:false,shop,pending:{},times:[],saves:[],summaries,responses:first?{...replies,background:[first]}:replies};
   const presets=new Map();
   for(const row of summaries)if(row.productId==='wb-A')Object.assign(row,selectedFields);
   const el=test.el=id=>document.getElementById(id)||
    [...document.querySelectorAll('div')].find(div=>div.shadowRoot).shadowRoot.getElementById(id);
   test.act=id=>el(id).onclick();
   install({
    product:()=>test.selected,shop:()=>test.shop,readIndex:async()=>({summaries:test.summaries.map(row=>({...row,shopId:test.shop.id}))}),allowed:()=>test.allowed,
    toast:message=>{throw Error(message);},cooldownMs:cooldown,
    invoke:async request=>{
     test.calls.push(request);
     if(request.action==='runtime-info')return {mode:'acceptance',storage:'acceptance',acceptance:true,appVersion:'0.2.90'};
     if(request.action==='background')test.times.push(performance.now());
     if(request.action==='relations'){
      if(typeof request.workbenchProductId!=='string'||!request.workbenchProductId.trim())throw Error('缺少工作台链接键');
      return relations;
     }
     if(window.detailStore&&['read','save','read-preset','save-preset'].includes(request.action))return window.detailStore(request);
     if(request.action==='read'){
      if(test.defer){
       test.defer=false;
       return new Promise((resolve,reject)=>{test.release=resolve;test.reject=reject;});
      }
      return request.workbenchProductId==='wb-A'?structuredClone(test.record):null;
     }
     if(request.action==='save'){
      const fixture=test.saves.shift();
      if(fixture?.reject)throw Error(fixture.reject);
      const selected=test.summaries.filter(row=>row.productId===request.workbenchProductId);
      // 模拟预览复核通过后、保存事务锁定前写入的新库值，以及补全后的实际版本。
      for(const row of selected)Object.assign(row,fixture?.concurrent);
      const stored=fixture?.canonical?validate(products(selected,test.shop)[0],request.map,test.record):request.map;
      test.record=fixture?.readMismatch?{...stored,confirmedAt:'不一致'}:stored;
      if(!fixture?.backfill)return structuredClone(stored);
      const {backfill}=fixture;
      for(const row of selected){
       if(backfill.urlUpdated)row.productUrl='https://fxg.jinritemai.com/ffa/g/create?product_id='+stored.productId;
       if(backfill.spuUpdated)row.spu=stored.spu;
       if(backfill.urlUpdated||backfill.spuUpdated)row.nasVersion=String(Number(row.nasVersion||0)+1);
      }
      return structuredClone({stored,backfill});
     }
     if(test.responses[request.action]?.length){
      const value=test.responses[request.action].shift();
      // 模拟 Tauri 抛出的字符串错误和冻结后端的结构化会话回执。
      if(value?.hold)return new Promise((resolve,reject)=>{test.pending[value.hold]={resolve,reject};});
      if(value?.reject)throw value.reject;
      return structuredClone(value);
     }
     const presetKey=JSON.stringify([request.shopId,request.workbenchProductId]);
     if(request.action==='read-preset')return structuredClone(presets.get(presetKey)??null);
     if(request.action==='save-preset'){
      presets.set(presetKey,structuredClone(request.preset));
      return structuredClone(request.preset);
     }
     if(request.action==='manual-publish')return structuredClone(test.next);
     if(request.action==='pair')return 'fixture-code';
     if(request.action==='bridge-info')return new Promise(resolve=>{test.releasePair=resolve;});
     if(request.action==='cancel')return;
     if(request.action==='cancel-reader')return {cancelled:true};
     if(request.action==='close-reader-batch')return {closed:true};
     if(request.action==='probe-login')return {logged:false,hasProfile:false};
     throw Error('意外请求 '+request.action);
    }
   });
   test.opening=open?test.act(open):null;
   if(!detached)await test.opening;
  },{shop:fixtureShop,summaries:selectedRows??(live?Array.from({length:total},(_,i)=>String(111*(i+1))).flatMap((spu,i)=>summaries.slice(0,full.length).map((row,n)=>({
   ...row,id:spu+'-'+n,productId:'wb-'+String.fromCharCode(65+i),product:'测试商品 '+spu,spu
  }))):summaries),record,first,replies,detached,cooldown,selected,selectedFields,relations,open,theme});
  return {
   page,
   act:id=>page.evaluate(id=>window.detailTest.act(id),id),
   view:()=>page.evaluate(()=>{
    const {el,calls}=window.detailTest;
    return {
     key:el('dd-compact-prod-select').value,id:el('dd-product-id').value,
     alert:el('dd-alerts').textContent,guide:el('guide-title').textContent,guideHidden:el('guide').hidden,
     guideText:el('guide-text').textContent,guideGo:el('guide-go').textContent,
     capsule:el('btn-open-login').textContent,offline:el('btn-open-login').classList.contains('offline'),
     footer:el('dd-foot-msg').textContent,queue:el('progress').textContent,jobs:el('job-list').textContent,
     progress:el('partial-text').textContent,thumbs:el('dd-grid').querySelectorAll('.dd-thumb').length,
     risk:el('risk').textContent,review:!el('dd-confirm-label').hidden,
     save:el('btn-save-db').disabled,
     counts:[el('dd-v1-count').disabled,el('dd-v2-count').disabled],
     sent:calls.filter(call=>call.action==='save').map(call=>call.map.reviewedDifferences)
    };
   }),
   pick:()=>page.locator('.dd-thumb').first().click()
  };
 }
 const respond=(page,responses)=>page.evaluate(responses=>{window.detailTest.responses=responses;},responses);
 const requests=page=>page.evaluate(()=>window.detailTest.calls
  .filter(call=>['background','login','manual-maintain','manual-publish'].includes(call.action))
  .map(call=>[call.action,call.shopId,call.workbenchProductId,call.doudianProductId]));
 const closeWithoutScan={reject:'已关闭手动窗口，未采集'};
 const online={logged:true,shop:shop.name,hasProfile:true,wrongShop:false};
 const waitHeld=(page,key)=>page.waitForFunction(key=>!!window.detailTest.pending[key],key);
 const settle=(page,key,value,{reject=false}={})=>page.evaluate(({key,value,reject})=>{
  const pending=window.detailTest.pending[key];
  pending[reject?'reject':'resolve'](value);
 },{key,value,reject});
 const actions=page=>page.evaluate(()=>window.detailTest.calls.map(call=>call.action));
 const waitText=(page,id,value)=>page.waitForFunction(({id,value})=>window.detailTest.el(id).textContent.includes(value),{id,value});
 const previewMeta=page=>page.locator('#dd-preview-meta > div').evaluateAll(rows=>
  rows.map(row=>[row.firstElementChild.textContent,row.lastElementChild.textContent]));

 for(const [change,reply,expected] of [
  ['取消读取',{cancelled:true},'111'],['关闭弹窗',makeMap('111'),''],
  ['切商品',makeMap('111'),'222'],['切模式','迟到的错误','抓图定位'],['去登录',makeMap('111'),'111']
 ]){
  await t.test('后台采集可立即'+change+'，迟到结果不回写',async t=>{
   const {page,view}=await setup(t,null,{live:true,first:{hold:'old'},detached:true});
   await waitHeld(page,'old');
   await respond(page,{background:[makeMap('222')],login:[{hold:'auth'}]});
   assert.ok(await page.getByRole('button',{name:'取消读取'}).isVisible());
   if(change==='切商品')await page.locator('#dd-compact-prod-select').selectOption('wb-B');
   else if(change==='切模式')await page.locator('#tab-publish').click();
   else if(change==='去登录')await page.locator('#btn-open-login').click();
   else await page.getByRole('button',{name:change,exact:true}).click();
   await page.waitForFunction(()=>window.detailTest.calls.some(call=>call.action==='cancel-reader'));
   assert.equal(await page.locator('#dd-guard').isVisible(),false);
   assert.equal((await actions(page)).filter(action=>action==='cancel-reader').length,1);
   if(change==='切商品')await waitText(page,'dd-grid-origin','已核验 15 张');
   if(change==='切模式')await waitText(page,'guide-title',expected);
   if(change==='去登录')await waitHeld(page,'auth');
   if(change==='关闭弹窗')await page.locator('#doudian-detail-dialog').waitFor({state:'hidden'});
   const before=await view();
   if(change==='切模式')assert.match(before.guide,new RegExp(expected));
   else if(change==='关闭弹窗')assert.equal(before.thumbs,0);
   else assert.equal(before.id,expected);
   await settle(page,'old',reply,{reject:change==='切模式'});
   await page.evaluate(()=>window.detailTest.opening);
   assert.deepEqual(await view(),before);
  });
 }
 await t.test('后台读取有草稿时先确认放弃，手动窗口只显示原窗口保护',async t=>{
  const {page,act}=await setup(t,saved,{live:true});
  await respond(page,{background:[{hold:'refresh'}],'manual-maintain':[{hold:'manual'}]});
  await page.locator('#refresh').click();
  await waitHeld(page,'refresh');
  // 取消前的确认以草稿代次为准，旧请求即使先结束也不能替换新草稿。
  await page.evaluate(()=>window.detailTest.el('dd-v1-count').dispatchEvent(new Event('input')));
  await page.locator('#tab-publish').click();
  await waitText(page,'dd-guard-text','定位草稿尚未保存');
  assert.ok(!(await actions(page)).includes('cancel-reader'));
  await page.locator('#dd-keep').click();
  await page.locator('#tab-publish').click();
  await page.locator('#dd-discard').click();
  await page.waitForFunction(()=>window.detailTest.calls.some(call=>call.action==='cancel-reader'));
  await settle(page,'refresh',makeMap('111'));
  await act('tab-single');
  await page.locator('.dd-thumb').first().dblclick();
  await waitHeld(page,'manual');
  await page.locator('#dd-close-x').click();
  await waitText(page,'dd-guard-text','请在原抖店窗口核对');
  assert.equal(await page.locator('#dd-discard').isVisible(),false);
  assert.equal((await actions(page)).filter(action=>action==='cancel-reader').length,1);
  await page.locator('#dd-keep').click();
  await settle(page,'manual',null);
 });

 for(const [label,result,pill] of [
  ['同店',online,'● 测试店 · 已登录'],
  ['错店',{logged:false,wrongShop:true,shop:'另一家店',hasProfile:true},'店铺不符'],
  ['伪同名以外的成功',{logged:true,shop:'另一家店',hasProfile:true},'店铺不符'],
  ['过期',{logged:false,errorCode:'NOT_LOGGED_IN',reason:'expired',error:'测试过期'},'登录已过期'],
  ['安全验证',{logged:false,errorCode:'NOT_LOGGED_IN',reason:'security-verification',error:'测试安全验证'},'需安全验证'],
  ['登出',{logged:false,errorCode:'NOT_LOGGED_IN',reason:'signed-out',error:'测试登出'},'去登录抖店'],
  ['读取器异常',{reject:'测试探测失败'},'去登录抖店'],
  ['无店名或超时',{logged:false,hasProfile:true},'未能确认店铺'],
  ['读取器占用',{busy:true,hasProfile:true},'去登录抖店'],
  ['已取消',{cancelled:true},'去登录抖店'],
  ['无目录',{logged:false,hasProfile:false},'去登录抖店']
 ]){
  await t.test('自动登录探测 · '+label+'，保留已存画廊',async t=>{
   const {page,view}=await setup(t,saved,{replies:{'probe-login':[result]}});
   assert.equal((await view()).capsule,pill);
   assert.equal((await view()).thumbs,15);
   assert.equal(await page.locator('#btn-open-login.online').count(),label==='同店'?1:0);
   assert.equal(await page.locator('#dd-background').isVisible(),false);
   const probe=await page.evaluate(()=>window.detailTest.calls.find(call=>call.action==='probe-login'));
   assert.deepEqual(probe,{action:'probe-login',shopId:shop.id,workbenchProductId:'wb-A'});
  });
 }
 for(const publish of [false,true]){
  await t.test((publish?'上新':'已存定位')+'关闭登录窗后复核，探测取消给正式读取让路',async t=>{
   const {page,act,view}=await setup(t,saved,{replies:{'probe-login':[{hold:'old-probe'},online]}});
   await waitHeld(page,'old-probe');
   if(publish)await act('tab-publish');
   await respond(page,{'probe-login':[online],login:[{reject:'请先完成当前读取或手动关闭原窗口'},{}]});
   await page.locator('#btn-open-login').click();
   await waitText(page,'btn-open-login','● 测试店 · 已登录');
   await settle(page,'old-probe',{logged:false,errorCode:'NOT_LOGGED_IN',reason:'expired'});
   assert.equal((await view()).capsule,'● 测试店 · 已登录');
   assert.deepEqual((await actions(page)).filter(x=>['probe-login','cancel-reader','login','background'].includes(x)),
    ['probe-login','cancel-reader','login','login','probe-login']);
  });
 }
 await t.test('关闭后旧店探测回包不会点亮新店胶囊',async t=>{
  const {page,act,view}=await setup(t,saved,{replies:{'probe-login':[{hold:'old-probe'}]}});
  await waitHeld(page,'old-probe');
  await act('dd-close-x');
  await page.evaluate(()=>{window.detailTest.shop={id:'jonsbo',name:'另一家店'};window.detailTest.record=null;});
  await act('doudian-detail-map-open');
  await settle(page,'old-probe',online);
  assert.equal((await view()).capsule,'去登录抖店');
  assert.equal(await page.locator('#btn-open-login.online').count(),0);
 });
 await t.test('队列启动给在途探测取消让路，占用回执重试后正常采集',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true,total:2,replies:{'probe-login':[{hold:'old-probe'}]}});
  await waitHeld(page,'old-probe');
  await respond(page,{background:[{reject:'请先完成当前读取或手动关闭原窗口'},makeMap('222')]});
  await act('batch');
  await settle(page,'old-probe',{logged:false,errorCode:'NOT_LOGGED_IN',reason:'expired'});
  assert.equal((await view()).queue,'1 / 1');
  assert.match((await view()).capsule,/已登录/);
  assert.deepEqual((await actions(page)).filter(x=>['probe-login','cancel-reader','background'].includes(x)),
   ['probe-login','cancel-reader','background','background']);
 });

 for(const detectedSpu of ['111','',undefined]){
  await t.test('上新手动入口与人工 SPU，保留原始上市时间 '+String(detectedSpu),async t=>{
   const {page,act,view,pick}=await setup(t);
   await act('tab-publish');
   assert.ok(await page.getByRole('button',{name:'后台一键抓图',exact:true}).isVisible());
   const value=makeMap('111');
   value.spu=detectedSpu||'';
   if(detectedSpu===undefined)delete value.detected.spu;
   else value.detected.spu=detectedSpu;
   await respond(page,{'manual-publish':[value]});
   await page.getByRole('button',{name:'打开抖店商品管理去新建/发布',exact:true}).click();
   await waitText(page,'dd-grid-origin','已核验 15 张');
   assert.equal(await page.locator('#spu-detected').textContent(),detectedSpu||'空');
   assert.equal(await page.locator('#spu-workbench').textContent(),'111');
   const input=page.getByRole('textbox',{name:'人工核对 / 填入 SPU'});
   if(detectedSpu==='111')await page.locator('#dd-edit-spu').click();
   assert.equal(await input.inputValue(),detectedSpu||'');
   await pick();
   await input.fill('12x');
   await waitText(page,'spu-error','请填入纯数字 SPU');
   assert.equal(await page.locator('#btn-save-db').isDisabled(),true);
   await input.fill('000987');
   await waitText(page,'dd-warn-list','采集 000987');
   assert.deepEqual(await previewMeta(page),[
    ['商品 ID','111'],['图序范围','#1–#15'],['上市时间',detectedSpu||'空'],['拟补 SPU','000987']
   ]);
   assert.equal(await page.locator('#btn-save-db').isDisabled(),true);
   // 实测两种窗口尺寸及两套主题，关键按钮始终在可用视口内。
   for(const [width,height] of [[980,680],[1440,900]]){
    await page.setViewportSize({width,height});
    for(const theme of ['light','dark']){
     const bounds=await page.evaluate(theme=>{
      const {el}=window.detailTest;
      const dialog=el('doudian-detail-dialog');
      dialog.getRootNode().host.dataset.workbenchTheme=theme;
      const controls=['dd-confirm-ok','btn-save-db','manual-spu'].map(id=>el(id).getBoundingClientRect().toJSON());
      const overflow=[dialog,...dialog.querySelectorAll('#tools,.dd-right,.dd-center,.dd-grid-wrap')].filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth).map(x=>x.id||x.className);
      return {controls,overflow};
     },theme);
     assert.deepEqual(bounds.overflow,[]);
     assert.ok(bounds.controls.every(x=>x.width>0&&x.left>=0&&x.right<=width&&x.top>=0&&x.bottom<=height));
    }
   }
   await page.locator('#dd-confirm-ok').check();
   assert.equal(await page.locator('#btn-save-db').isEnabled(),true);
   await act('btn-save-db');
   const uploaded=await page.evaluate(()=>window.detailTest.calls.find(x=>x.action==='save')?.map);
   assert.equal(uploaded.spu,'000987');
   assert.deepEqual(uploaded.detected,value.detected);
   assert.equal(uploaded.reviewedDifferences,true);
   await waitText(page,'dd-foot-msg','保存成功');
  });
 }
 await t.test('备用链人工核对 SPU 时保留关联原 SPU',async t=>{
  const record={...saved,spu:'222',detected:{...saved.detected,spu:'222'}};
  const {page}=await setup(t,record,{relations:[{
   shopId:shop.id,backupKey:'wb-A',originalKey:'wb-B',productId:'111',originalSpu:'222'
  }]});
  assert.deepEqual((await previewMeta(page)).slice(2),[['关联原 SPU','222']]);
  await page.locator('#manual-spu').fill('000777');
  assert.deepEqual((await previewMeta(page)).slice(2),[['关联原 SPU','222'],['拟补 SPU','000777']]);
 });

 const publishInput='粘贴刚发布的新商品 ID 或抖店后台编辑链接';
 const editor=id=>'https://fxg.jinritemai.com/ffa/g/create?product_id='+id;
 async function publishGrab(page,value){
  await page.getByRole('textbox',{name:publishInput,exact:true}).fill(value);
  await page.getByRole('button',{name:'后台一键抓图',exact:true}).click();
 }
 for(const input of ['000555',editor('000555')]){
  await t.test('上新后台抓图固定在选中的未绑定商品 · '+input,async t=>{
   const {page,act,view}=await setup(t,saved,{live:true});
   await act('tab-publish');
   const rail=page.locator('#dd-compact-prod-select');
   assert.equal(await rail.inputValue(),'wb-A');
   await rail.selectOption('wb-B');
   assert.deepEqual(await rail.locator('option').evaluateAll(options=>options.map(option=>option.value)),['wb-B','wb-C']);
   await publishGrab(page,'111');
   await waitText(page,'dd-alerts','已归属');
   assert.deepEqual(await requests(page),[]);
   await respond(page,{background:[{...makeMap('000555'),timing:{totalMs:330}}]});
   await publishGrab(page,input);
   await waitText(page,'dd-foot-msg','330ms');
   assert.equal((await view()).key,'wb-B');
   assert.equal((await view()).thumbs,15);
   assert.deepEqual(await requests(page),[['background',shop.id,'wb-B','000555']]);
  });
 }
 await t.test('上新后台抓图可直接取消并立即重试，旧回包无法改写新图集',async t=>{
  const {page,act,view}=await setup(t,null,{live:true,selectedFields:{spu:''}});
  await act('tab-publish');
  await respond(page,{background:[{hold:'publish-old'},makeMap('000556')]});
  await publishGrab(page,'000555');
  await waitHeld(page,'publish-old');
  await page.getByRole('button',{name:'取消读取',exact:true}).click();
  await waitText(page,'dd-foot-msg','已取消读取');
  await publishGrab(page,editor('000556'));
  await waitText(page,'dd-grid-origin','已核验 15 张');
  await settle(page,'publish-old',makeMap('000555',extended));
  assert.equal((await view()).id,'000556');
  assert.equal((await view()).thumbs,15);
  assert.equal((await actions(page)).filter(action=>action==='cancel-reader').length,1);
 });
 await t.test('上新手动采回优先匹配未绑定商品，未匹配的采回可改选',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true});
  await act('tab-publish');
  await respond(page,{'manual-publish':[makeMap('222')]});
  await act('guide-go');
  assert.equal((await view()).key,'wb-B');
  assert.deepEqual(await requests(page),[['manual-publish',shop.id,'wb-A','']]);
   await respond(page,{background:[makeMap('222')],'manual-publish':[makeMap('555')]});
   await act('tab-single');
   await act('tab-publish');
   await act('guide-go');
  await page.locator('#dd-compact-prod-select').selectOption('wb-C');
  await waitText(page,'dd-grid-origin','已核验 15 张');
  assert.equal((await view()).key,'wb-C');
 });

 const saveReplies=(page,...values)=>page.evaluate(values=>{window.detailTest.saves=values;},values);
 const saveRequests=page=>page.evaluate(()=>window.detailTest.calls.filter(call=>call.action==='save'));
 const receipt=(overrides={})=>({urlUpdated:false,spuUpdated:false,urlSkipped:null,spuSkipped:'not-selected',...overrides});
 const versionCounts=page=>page.evaluate(()=>['dd-v1-count','dd-v2-count'].map(id=>window.detailTest.el(id).valueAsNumber));
 const skipToggle=page=>page.locator('#dd-skip-toggle');
 const skipInputs=page=>page.locator('#dd-skip-list input');
 const skipInput=(page,id)=>skipInputs(page).and(page.locator(`input[value="${id}"]`));
 const skipSummary=page=>page.locator('#dd-skip-summary').textContent();
 const skippedText=n=>`已跳过：旗舰颜值升级包 · 按剩余 ${n} 套定位`;
 const selectedRowsFor=n=>{
  // 两版交错，升级包插在中间。SKU 采集倒序，验收仍以工作台版内顺序编号。
  const regular=Array.from({length:n},(_,i)=>({id:'cfg-'+i,skuId:String(600+i),
   name:'常规配置 '+(i+1),version:i%2===0?'标准':'进阶'}));
  regular.splice(2,0,{id:'upgrade',skuId:'',name:'旗舰颜值升级包',version:'标准'});
  return regular.map(c=>({...c,shopId:shop.id,productId:'wb-A',product:'待上新商品',spu:''}));
 };
 const rawFor=(selectedRows,fixtureShop)=>{
  const productId='555',length=selectedRows.length+4;
  return {...makeMap(productId),shop:fixtureShop.name,detected:{productId,spu:productId,shop:fixtureShop.name},
   skus:selectedRows.toReversed().filter(c=>c.skuId).map(c=>({skuId:c.skuId,names:[],images:[]})),loaded:length,
   detail:Array.from({length},(_,i)=>({position:i+1,url:'https://fixture.invalid/photo-'+i}))};
 };
 await t.test('维护主条、单版画廊、核对栏与更多菜单按需展开',async t=>{
  const spu='3838000000000007992';
  const raw={...makeMap('111',extended),spu,detected:{...saved.detected,spu}};
  const {page}=await setup(t,null,{live:true,first:raw,selectedFields:{spu,productUrl:editor('111')}});
  await waitText(page,'dd-grid-origin','已核验 16 张');
  for(const id of ['dd-preset','dd-config-settings','dd-skip-bar','dd-gap-hint','batch-size','dd-range-badge','manual-spu'])
   assert.equal(await page.locator('#'+id).isVisible(),false,id);
  assert.equal(await page.locator('#tools #dd-skip-toggle').textContent(),'跳过配置');
  await skipToggle(page).click();
  assert.ok(await page.locator('#dd-skip-list').isVisible());
  await skipToggle(page).click();
  assert.equal(await page.locator('#dd-config-settings').isVisible(),false);
  assert.deepEqual(await page.locator('.dd-legend span:visible').allTextContents(),['一版配置图','原图不替换']);
  assert.equal(await page.locator('#dd-preview-badge').textContent(),'待选首图');
  assert.ok(await page.locator('#dd-grid-hint').isVisible());
  await page.locator('.dd-thumb').nth(1).click();
  assert.equal(await page.locator('#dd-grid-hint').isVisible(),false);
  assert.equal(await page.locator('#dd-range-badge').textContent(),'#2–#16 · 共 15 张');
  assert.equal(await page.locator('#dd-preview-badge').textContent(),'已框选 #2–#16');
  assert.deepEqual(await previewMeta(page),[['商品 ID','111'],['图序范围','#2–#16'],['上市时间',spu]]);
  assert.equal(await page.locator('#risk').textContent(),'确认以上编号无误');
  assert.ok(await page.locator('#btn-save-db').isDisabled());
  assert.equal(await page.locator('#dd-backfill-notes').isVisible(),false);
  assert.equal(await page.locator('#dd-spu-backfill-label').isVisible(),false);
  assert.equal(await page.locator('#dd-spu-match-text').textContent(),'✓ SPU 已一致 · 3838…7992');
  // 一致标识在两档窗口和两套主题仍保持对比度，并可直接点击修改。
  for(const [width,height] of [[980,680],[1440,900]]){
   await page.setViewportSize({width,height});
   for(const theme of ['light','dark']){
    const contrast=await page.locator('#dd-spu-match').evaluate((badge,theme)=>{
     badge.getRootNode().host.dataset.workbenchTheme=theme;
     const {color,backgroundColor}=getComputedStyle(badge);
     const luminance=rgb=>rgb.match(/\d+/g).map(Number).slice(0,3)
      .map(n=>n/255).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4)
      .reduce((sum,value,i)=>sum+value*[0.2126,0.7152,0.0722][i],0);
     const light=[luminance(color),luminance(backgroundColor)].sort((a,b)=>b-a);
     return (light[0]+0.05)/(light[1]+0.05);
    },theme);
    assert.ok(contrast>=4.5);
    await page.locator('#dd-edit-spu').click({trial:true});
   }
  }
  await page.locator('#dd-edit-spu').click();
  assert.ok(await page.locator('#manual-spu').isVisible());
  assert.equal(await page.locator('#manual-spu').inputValue(),spu);
  assert.equal(await page.locator('#dd-spu-match').isVisible(),false);

  await page.locator('#dd-more > summary').click();
  assert.deepEqual(await page.locator('#dd-more > div > button').allTextContents(),
   ['手动打开抖店页','脚本持久配对码','查看脚本待核对','身份、SKU 与共用图明细']);
  assert.equal(await page.locator('#dd-more details').count(),0,'「更多 ▾」不应包含已移除子菜单');
  assert.equal(await page.locator('#dd-more hr').count(),0,'「更多 ▾」不应包含多余分割线');
  const moreText=await page.locator('#dd-more').textContent();
  for(const removed of ['导入本机测试版定位目录','手工校正图片链接','导入 / 导出 JSON','测试与调试'])
   assert.equal(moreText.includes(removed),false,'「更多 ▾」不应包含已移除菜单项：'+removed);
  for(const id of ['dd-correct','btn-import-local-dir','dd-json-menu','dd-debug-menu','btn-import-json','btn-export-json','dd-theme-inline','q-mock','dd-mock','dd-sample-load','btn-restore-saved','dd-local-import','dd-json','dd-manual-drawer'])
   assert.equal(await page.locator('#'+id).count(),0,'已移除元素不应存在：'+id);
  assert.ok(await page.locator('#btn-pair').isVisible(),'btn-pair 应在一级「更多」菜单可见');
  assert.ok(await page.locator('#dd-details').isVisible(),'身份、SKU 与共用图明细 应在一级「更多」菜单可见');
  await page.locator('#dd-details').click();
  assert.equal(await page.locator('#extra').evaluate(d=>d.open),true,'身份、SKU 与共用图明细弹窗应正常打开');
  assert.equal(await page.locator('#dd-more').evaluate(menu=>menu.open),false,'点击菜单项后「更多 ▾」应自动收起');
  await page.locator('#back').click();
  assert.equal(await page.locator('#extra').evaluate(d=>d.open),false,'身份、SKU 与共用图明细弹窗应正常关闭');
 });
 for(const n of [10,15,17]){
  await t.test(`${n}+1 默认收起并跳过升级包、预设持久化与两版精确编号`,async t=>{
   const fixtureShop={...shop,name:'英特尔官方旗舰店'},selectedRows=selectedRowsFor(n);
   const {db,request}=await acceptancePipe(t,[]);
   for(const [i,row] of selectedRows.entries())await db.query(
    'INSERT INTO intel_live.configurations VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,1,$8)',
    [row.id,row.shopId,row.productId,row.skuId,row.spu,JSON.stringify({product:row.product,version:row.version}),i,row.name]);
   const {page,act,pick}=await setup(t,null,{selectedRows,fixtureShop,database:request});
   const initial=[Math.ceil(n/2)+1,Math.floor(n/2)];
   const expected=[initial[0]-1,initial[1]];
   assert.deepEqual(await versionCounts(page),expected);
   assert.equal(await skipSummary(page),skippedText(n));
   assert.equal(await page.locator('#dd-skip-list').isVisible(),false);
   assert.doesNotMatch(await page.locator('#dd-config-settings').textContent(),/独立位/);
   assert.equal(await skipToggle(page).textContent(),'调整');
   await act('tab-publish');
   assert.deepEqual(await versionCounts(page),expected);
   assert.ok(await page.locator('#dd-preset').isVisible());
   assert.match(await page.locator('#dd-preset').textContent(),/① 配置范围/);
   assert.equal(await page.locator('#dd-active-count').textContent(),'参与 '+n+' 套');
   assert.equal(await page.locator('#guide-title').textContent(),'② 抓图定位');
   assert.ok(await page.locator('#dd-gap-hint').isVisible());
   if(n===17){
    for(const [width,height] of [[980,680],[1440,900]]){
     await page.setViewportSize({width,height});
     for(const theme of ['light','dark']){
      await page.locator('#dd-preset').evaluate((preset,theme)=>preset.getRootNode().host.dataset.workbenchTheme=theme,theme);
      await skipToggle(page).click({trial:true});
      await page.getByRole('button',{name:'后台一键抓图',exact:true}).click({trial:true});
      await page.getByRole('button',{name:'打开抖店商品管理去新建/发布',exact:true}).click({trial:true});
     }
    }
   }
   await skipToggle(page).click();
   const upgrade=skipInputs(page).first();
   assert.equal(await upgrade.inputValue(),'upgrade');
   assert.ok(await upgrade.isChecked());
   await upgrade.uncheck();
   assert.deepEqual(await versionCounts(page),initial);
   assert.equal(await skipSummary(page),'检测到 旗舰颜值升级包（无 SKU）');
   await waitText(page,'dd-preset-state','已自动记住');
   assert.deepEqual(await request('read-preset'),{ok:true,value:{counts:initial,skippedConfigIds:[]}});
   await upgrade.check();
   await skipToggle(page).click();
   assert.equal(await page.locator('#dd-skip-list').isVisible(),false);
   // 预设张数允许手调，采图后仍必须保留这组合法值。
   const preset={counts:n===15?[expected[0]-1,expected[1]+1]:expected,skippedConfigIds:['upgrade']};
   if(n===15){
    await page.locator('#dd-v1-count').fill(String(preset.counts[0]));
    await page.locator('#dd-v2-count').fill(String(preset.counts[1]));
   }
   await waitText(page,'dd-preset-state','已自动记住');
   assert.equal(await page.locator('#dd-save-preset').isVisible(),false);
   assert.deepEqual(await request('read-preset'),{ok:true,value:preset});
   assert.deepEqual(await request('read'),{ok:true,value:null});
   await act('dd-close-x');
   await act('doudian-detail-map-open');
   await act('tab-publish');
   assert.deepEqual(await versionCounts(page),preset.counts);
   await skipToggle(page).click();
   assert.ok(await skipInput(page,'upgrade').isChecked());
   const raw=rawFor(selectedRows,fixtureShop);
   if(n===15){
    await respond(page,{background:[raw]});
    await publishGrab(page,editor(raw.productId));
   }else{
    await respond(page,{'manual-publish':[raw]});
    await page.getByRole('button',{name:'打开抖店商品管理去新建/发布',exact:true}).click();
   }
   await waitText(page,'dd-grid-origin','已核验 '+raw.loaded+' 张');
   assert.deepEqual(await versionCounts(page),preset.counts);
   await pick();
   const mapping=selectedRows.filter(c=>c.id!=='upgrade'&&c.version==='标准')
    .concat(selectedRows.filter(c=>c.id!=='upgrade'&&c.version==='进阶'));
   const positions=mapping.map((_,i)=>i+1+(i>=preset.counts[0]?1:0));
   const rows=page.locator('#dd-preview-list li');
   const expectedLabels=mapping.map((c,i)=>`#${positions[i]} · 配置 ${i+1}${c.name}`);
   expectedLabels.splice(preset.counts[0],0,`#${preset.counts[0]+1}固定原图保留`);
   assert.deepEqual(await rows.allTextContents(),expectedLabels);
   assert.deepEqual((await previewMeta(page)).at(-1),['已跳过','旗舰颜值升级包']);
   assert.deepEqual(await page.locator('.dd-legend span:visible').allTextContents(),
    ['一版配置图','固定保留 1 张','二版接续编号','原图不替换']);
   assert.equal(await skipSummary(page),skippedText(n));
   assert.doesNotMatch(await page.locator('#dd-warn-list').textContent(),/SKU 缺项/);
   if(n===17){
    for(const [width,height] of [[980,680],[1440,900]]){
     await page.setViewportSize({width,height});
     for(const theme of ['light','dark']){
      await page.evaluate(theme=>window.detailTest.el('dd-config-settings').getRootNode().host.dataset.workbenchTheme=theme,theme);
      const overflow=await page.locator('#doudian-detail-dialog').evaluate(dialog=>
       [dialog,...dialog.querySelectorAll('#tools,#dd-config-settings,#dd-skip-list,.dd-center,.dd-right')]
        .filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth).map(x=>x.id||x.className));
      assert.deepEqual(overflow,[]);
      assert.ok(await page.locator('#dd-range-badge').isVisible());
      await skipToggle(page).click({trial:true});
      await page.locator('#dd-confirm-ok').click({trial:true});
      await page.locator('#dd-confirm-ok').check();
      await page.locator('#btn-save-db').click({trial:true});
     }
    }
   }
   await page.locator('#dd-confirm-ok').check();
   await act('btn-save-db');
   assert.match((await page.locator('#dd-foot-msg').textContent())+' '+(await page.locator('#dd-alerts').textContent()),/保存成功/);
   const stored=(await request('read')).value;
   assert.deepEqual(stored.skippedConfigIds,['upgrade']);
   assert.deepEqual(stored.mappedConfigs.map(c=>[c.position,c.id,c.skuId]),mapping.map((c,i)=>[positions[i],c.id,c.skuId]));
   // 与已存的定位相反的旧预设也不能覆盖已绑定图序。
   assert.equal((await request('save-preset',null,{preset:{counts:initial,skippedConfigIds:[]}})).ok,true);
   await act('dd-close-x');
   await act('doudian-detail-map-open');
   assert.deepEqual(await versionCounts(page),preset.counts);
   assert.deepEqual(await rows.allTextContents(),expectedLabels);
   await skipToggle(page).click();
   assert.ok(await skipInput(page,'upgrade').isChecked());
  });
 }
 await t.test('跳过配置列表紧凑多列平铺，1440 无需滚动且浅深窄宽双模式高对比无溢出',async t=>{
  const selectedRows=selectedRowsFor(16);
  const {page}=await setup(t,null,{selectedRows,viewport:{width:1440,height:900}});
  assert.equal(await skipToggle(page).textContent(),'调整');
  assert.equal(await skipToggle(page).getAttribute('aria-expanded'),'false');
  await skipToggle(page).click();
  assert.equal(await skipToggle(page).textContent(),'调整');
  assert.equal(await skipToggle(page).getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#dd-skip-list .dd-skip-option').count(),17);
  await skipInput(page,'cfg-0').check();
  const layout=await page.locator('#dd-skip-list').evaluate(list=>{
   const items=[...list.querySelectorAll('.dd-skip-option')];
   const rects=items.map(el=>el.getBoundingClientRect());
   const firstTop=rects[0].top;
   const firstRow=rects.filter(r=>Math.abs(r.top-firstTop)<=4);
   const strictlyHorizontal=firstRow.every((r,i)=>i===0||r.left>firstRow[i-1].right-1);
   const rowTops=[];
   for(const r of rects)if(!rowTops.some(top=>Math.abs(r.top-top)<=4))rowTops.push(r.top);
   const badge=list.querySelector('.dd-skip-option.suggested small');
   const badgeRect=badge?.getBoundingClientRect();
   const titles=items.map(el=>el.title);
   return {
    count:items.length,
    firstIsSuggested:items[0].classList.contains('suggested'),
    firstTitle:items[0].title,
    allHaveTitle:titles.every(t=>typeof t==='string'&&t.trim().length>0),
    secondTitle:items[1]?.title||'',
    firstRowCount:firstRow.length,
    strictlyHorizontal,
    rowCount:rowTops.length,
    scrollHeight:list.scrollHeight,
    clientHeight:list.clientHeight,
    scrollWidth:list.scrollWidth,
    clientWidth:list.clientWidth,
    badgeHeight:badgeRect?.height??0
   };
  });
  assert.equal(layout.count,17);
  assert.equal(layout.firstIsSuggested,true);
  assert.equal(layout.firstTitle,'旗舰颜值升级包（建议跳过）');
  assert.equal(layout.allHaveTitle,true);
  assert.ok(layout.secondTitle.length>0&&!layout.secondTitle.includes('建议跳过'));
  assert.ok(layout.firstRowCount>=4,`expected >=4 chips on row 1, got ${layout.firstRowCount}`);
  assert.equal(layout.strictlyHorizontal,true);
  assert.ok(layout.rowCount<=3,`expected <=3 rows at 1440px, got ${layout.rowCount}`);
  assert.ok(layout.scrollHeight<=layout.clientHeight+2,`unexpected vertical scroll: ${layout.scrollHeight} > ${layout.clientHeight}`);
  assert.ok(layout.scrollWidth<=layout.clientWidth,`unexpected horizontal overflow: ${layout.scrollWidth} > ${layout.clientWidth}`);
  assert.ok(layout.badgeHeight>0&&layout.badgeHeight<24,`unexpected wrapped badge height: ${layout.badgeHeight}`);

  const measureContrast=()=>page.locator('#dd-skip-list').evaluate(list=>{
   const contrast=el=>{
    const {color,backgroundColor,fontWeight}=getComputedStyle(el);
    const parse=c=>c.match(/[\d.]+/g).map(Number);
    const lum=c=>{
     const [r,g,b]=parse(c).slice(0,3).map(n=>n/255).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4);
     return 0.2126*r+0.7152*g+0.0722*b;
    };
    const bg=parse(backgroundColor);
    const [hi,lo]=[lum(color),lum(backgroundColor)].sort((a,b)=>b-a);
    return {ratio:(hi+0.05)/(lo+0.05),alpha:bg.length===4?bg[3]:1,backgroundColor,fontWeight:Number(fontWeight)};
   };
   const normal=list.querySelector('.dd-skip-option:not(.suggested):not(:has(input:checked))');
   const checked=list.querySelector('.dd-skip-option:not(.suggested):has(input:checked)');
   const suggested=list.querySelector('.dd-skip-option.suggested');
   const badge=suggested.querySelector('small');
   const dialog=list.closest('dialog');
   const overflow=[dialog,...dialog.querySelectorAll('#tools,#dd-config-settings,#dd-skip-list,.dd-skip-option')]
    .filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth).map(x=>x.id||x.className);
   return {
    overflow,
    normal:contrast(normal),
    checked:contrast(checked),
    suggested:contrast(suggested),
    badge:contrast(badge)
   };
  });

  for(const [width,height] of [[980,680],[1440,900]]){
   await page.setViewportSize({width,height});
   for(const theme of ['light','dark']){
    await page.evaluate(theme=>window.detailTest.el('dd-skip-list').getRootNode().host.dataset.workbenchTheme=theme,theme);
    const metrics=await measureContrast();
    assert.deepEqual(metrics.overflow,[],`${theme} ${width}x${height} overflow`);
    for(const kind of ['normal','checked','suggested','badge']){
     assert.equal(metrics[kind].alpha,1,`${theme} ${width}x${height} ${kind} should have opaque background`);
     assert.ok(metrics[kind].ratio>=4.5,`${theme} ${width}x${height} ${kind} contrast ${metrics[kind].ratio.toFixed(2)} < 4.5`);
    }
    assert.notEqual(metrics.checked.backgroundColor,metrics.normal.backgroundColor);
    assert.notEqual(metrics.suggested.backgroundColor,metrics.normal.backgroundColor);
    assert.ok(metrics.checked.fontWeight>=600);
   }
  }
 });
 await t.test('维护自动采回 10 个 SKU，取消和一键恢复跳过时立即重算差异',async t=>{
  const selectedRows=selectedRowsFor(10).map(row=>({...row,spu:'555',version:'标准'}));
  const raw=rawFor(selectedRows,shop);
  const {page,pick}=await setup(t,null,{selectedRows,first:raw});
  assert.deepEqual(await versionCounts(page),[10,0]);
  assert.equal(await skipSummary(page),skippedText(10));
  assert.equal(await page.locator('#dd-alerts').textContent(),'');
  await skipToggle(page).click();
  await skipInput(page,'upgrade').uncheck();
  assert.match(await page.locator('#dd-alerts').textContent(),/SKU 缺项 · 工作台 10\/11/);
  await page.getByRole('button',{name:'一键跳过',exact:true}).click();
  assert.equal(await page.locator('#dd-alerts').textContent(),'');
  await pick();
  assert.doesNotMatch(await page.locator('#dd-warn-list').textContent(),/SKU 缺项/);
 });
 for(const withSaved of [false,true]){
  await t.test((withSaved?'已存定位':'已存预设')+'保留未跳过升级包的选择',async t=>{
   const selectedRows=selectedRowsFor(10).map(row=>({...row,spu:'555'}));
   const raw=rawFor(selectedRows,shop),initial=[6,5];
   const record=withSaved?{...raw,start:1,counts:initial,detail:plan(raw.detail,1,initial)}:null;
   const preset={counts:withSaved?[5,5]:initial,skippedConfigIds:withSaved?['upgrade']:[]};
   const {page}=await setup(t,record,{selectedRows,first:raw,replies:{'read-preset':[preset]}});
   assert.deepEqual(await versionCounts(page),initial);
   assert.equal(await skipSummary(page),'检测到 旗舰颜值升级包（无 SKU）');
   assert.match(await page.locator('#dd-alerts').textContent(),/SKU 缺项 · 工作台 10\/11/);
   assert.equal(await page.locator('#dd-skip-list').isVisible(),false);
   await skipToggle(page).click();
   assert.equal(await skipInput(page,'upgrade').isChecked(),false);
  });
 }
 await t.test('逐条跳过保留至少一套，首版清空后按单段定位核对',async t=>{
  const selectedRows=selectedRowsFor(3);
  const {page,act,pick}=await setup(t,null,{selectedRows});
  await act('tab-publish');
  await skipToggle(page).click();
  for(const id of ['cfg-0','cfg-2'])await skipInput(page,id).check();
  assert.deepEqual(await versionCounts(page),[0,1]);
  assert.equal(await skipInput(page,'cfg-1').isDisabled(),true);
  // 尝试绕过禁用复选框时，事件处理仍拒绝排除最后一套。
  await skipInput(page,'cfg-1').evaluate(input=>{input.checked=true;input.dispatchEvent(new Event('change'));});
  assert.equal(await skipInput(page,'cfg-1').isChecked(),false);
  assert.match(await page.locator('#dd-alerts').textContent(),/至少保留一套/);
  assert.match(await page.locator('#dd-config-note').textContent(),/一版已全部跳过/);
  assert.equal((await actions(page)).filter(action=>action==='save-preset').length,1);
  await page.locator('#dd-single-segment').click();
  assert.deepEqual(await versionCounts(page),[1,0]);
  await waitText(page,'dd-preset-state','已自动记住');
  // 也可手工填写同样的单段版数，再采集并按差异确认。
  await skipInput(page,'cfg-0').uncheck();
  await skipInput(page,'cfg-0').check();
  await page.locator('#dd-v1-count').fill('1');
  await page.locator('#dd-v2-count').fill('0');
  await respond(page,{'manual-publish':[rawFor(selectedRows,shop)]});
  await act('guide-go');
  await pick();
  assert.equal(await page.locator('#dd-confirm-label').isVisible(),true);
  assert.equal(await page.locator('#btn-save-db').isDisabled(),true);
  assert.deepEqual(await page.locator('#dd-preview-list li').allTextContents(),['#1 · 配置 1常规配置 2']);
  await page.locator('#dd-confirm-ok').check();
  await act('btn-save-db');
  const [sent]=await saveRequests(page);
  assert.deepEqual(sent.map.counts,[1,0]);
  assert.deepEqual(sent.map.skippedConfigIds,['cfg-0','upgrade','cfg-2']);
  assert.equal(sent.map.reviewedDifferences,true);
 });
 await t.test('预设过时错误提示可继续，商品切换和同商品编辑拒绝迟到回包',async t=>{
  const selectedRows=selectedRowsFor(10);
  const other=selectedRows.map(row=>({...row,id:'other-'+row.id,productId:'wb-B',product:'另一件待上新商品'}));
  const {page,act}=await setup(t,null,{selectedRows:[...selectedRows,...other],
   replies:{'read-preset':[{reject:'跳过配置不属于当前商品'}]}});
  assert.match(await page.locator('#dd-preset-state').textContent(),/预设读取失败.*重新核对/);
  assert.deepEqual(await versionCounts(page),[5,5]);
  assert.equal(await page.locator('#dd-preset').isVisible(),false);
  await respond(page,{'read-preset':[{hold:'preset-a'},{counts:[4,6],skippedConfigIds:['other-upgrade']}]});
  await page.locator('#tab-publish').click();
  await waitHeld(page,'preset-a');
  const rail=page.locator('#dd-compact-prod-select');
  await rail.selectOption('wb-B');
  await waitText(page,'dd-preset-state','预设已应用');
  await settle(page,'preset-a',{counts:[9,1],skippedConfigIds:['upgrade']});
  assert.deepEqual(await versionCounts(page),[4,6]);
  await respond(page,{'read-preset':[{hold:'preset-edit'}]});
  await rail.selectOption('wb-A');
  await waitHeld(page,'preset-edit');
  assert.deepEqual(await versionCounts(page),[5,5]);
  assert.equal(await skipSummary(page),skippedText(10));
  await skipToggle(page).click();
  await skipInput(page,'upgrade').uncheck();
  await settle(page,'preset-edit',{counts:[1,10],skippedConfigIds:[]});
  assert.deepEqual(await versionCounts(page),[6,5]);
  assert.equal(await skipSummary(page),'检测到 旗舰颜值升级包（无 SKU）');
  await waitText(page,'dd-preset-state','已自动记住');
  assert.deepEqual(await page.evaluate(()=>window.detailTest.calls.filter(call=>call.action==='read-preset')
   .map(call=>[call.shopId,call.workbenchProductId])),[['intel','wb-A'],['intel','wb-A'],['intel','wb-B'],['intel','wb-A']]);
 });
 await t.test('上新自动保存串行，错误后可继续使用当前范围并重试',async t=>{
  const {page,act}=await setup(t,null,{selectedRows:selectedRowsFor(10)});
  await act('tab-publish');
  await respond(page,{'save-preset':[{hold:'save-first'},{reject:'测试库暂不可用'}]});
  await skipToggle(page).click();
  await skipInput(page,'upgrade').uncheck();
  await waitHeld(page,'save-first');
  await skipInput(page,'upgrade').check();
  assert.equal((await actions(page)).filter(action=>action==='save-preset').length,1);
  await settle(page,'save-first',{counts:[6,5],skippedConfigIds:[]});
  await waitText(page,'dd-preset-state','自动记住失败，可继续定位或重试');
  assert.deepEqual(await versionCounts(page),[5,5]);
  assert.ok(await page.locator('#dd-publish-id').isEnabled());
  await page.locator('#dd-save-preset').click();
  await waitText(page,'dd-preset-state','已自动记住');
  assert.deepEqual(await page.evaluate(()=>window.detailTest.calls.filter(call=>call.action==='save-preset')
   .map(({shopId,workbenchProductId,preset})=>[shopId,workbenchProductId,preset])),[
   ['intel','wb-A',{counts:[6,5],skippedConfigIds:[]}],
   ['intel','wb-A',{counts:[5,5],skippedConfigIds:['upgrade']}],
   ['intel','wb-A',{counts:[5,5],skippedConfigIds:['upgrade']}]
  ]);
 });
 await t.test('后台图集先返回时等待当前上新预设，再进入预览',async t=>{
  const selectedRows=selectedRowsFor(10),raw=rawFor(selectedRows,shop);
  const {page,pick}=await setup(t,null,{selectedRows});
  await respond(page,{'read-preset':[{hold:'preset-publish'}],background:[raw]});
  await page.locator('#tab-publish').click();
  await waitHeld(page,'preset-publish');
  await publishGrab(page,raw.productId);
  await waitText(page,'dd-foot-msg','正在后台读取');
  await settle(page,'preset-publish',{counts:[3,7],skippedConfigIds:['upgrade']});
  await waitText(page,'dd-grid-origin','已核验 '+raw.loaded+' 张');
  assert.deepEqual(await versionCounts(page),[3,7]);
  await pick();
  assert.equal(await skipSummary(page),skippedText(10));
 });
 for(const productUrl of ['', 'https://haohuo.jinritemai.com/item/111',editor('111')]){
  await t.test('链接补空与已有链接保留 · '+(productUrl||'空'),async t=>{
   const {page,act}=await setup(t,saved,{live:true,selectedFields:{productUrl}});
   assert.equal(await page.locator('#dd-url-backfill').textContent(),productUrl?'':'保存时自动补全空白商品链接');
   assert.equal(await page.locator('#dd-backfill-notes').isVisible(),!productUrl);
   assert.equal(await page.locator('#dd-spu-backfill-label').isVisible(),false);
   await saveReplies(page,{backfill:receipt(productUrl?{urlSkipped:'already-set'}:{urlUpdated:true})});
   await act('btn-save-db');
   await waitText(page,'dd-foot-msg',productUrl?'完整序列和编号回读一致':'已自动补全商品链接');
   const [request]=await saveRequests(page);
   assert.equal(request.includeBackfill,true);
   assert.equal(Object.hasOwn(request,'backfillSpu'),false);
   if(productUrl)assert.doesNotMatch(await page.locator('#dd-foot-msg').textContent(),/库中已有新值/);
  });
 }
 async function blankPreview(t){
  const fixture=await setup(t,null,{live:true,selectedFields:{spu:'',productUrl:'',nasVersion:'4'}});
  const {page,act,pick}=fixture;
  await act('tab-publish');
  await respond(page,{background:[makeMap('555',extended)]});
  await publishGrab(page,'555');
  await waitText(page,'dd-grid-origin','已核验 16 张');
  await pick();
  return fixture;
 }
 await t.test('独立勾选补空 SPU，浅深主题的确认与保存可点，补空后同会话再次保存',async t=>{
  const {page,act}=await blankPreview(t);
  const spuBox=page.locator('#dd-spu-backfill'),confirm=page.locator('#dd-confirm-ok'),save=page.locator('#btn-save-db');
  assert.equal(await spuBox.isChecked(),false);
  assert.equal(await spuBox.isDisabled(),true);
  const outside=await page.evaluate(()=>{
   const panel=document.createElement('div');
   panel.id='main-table-fixture';panel.style.cssText='height:20px;overflow:auto';
   panel.innerHTML='<textarea style="height:80px">主表未保存草稿</textarea>';
   document.body.append(panel);panel.scrollTop=32;
   return panel.scrollTop;
  });
  for(const [width,height] of [[980,680],[1440,900]]){
   await page.setViewportSize({width,height});
   for(const theme of ['light','dark']){
    const overflow=await page.evaluate(theme=>{
     const dialog=window.detailTest.el('doudian-detail-dialog');
     dialog.getRootNode().host.dataset.workbenchTheme=theme;
     return [dialog,...dialog.querySelectorAll('#tools,.dd-right,.dd-right-footer,.dd-center,.dd-grid-wrap,.dd-foot')]
      .filter(x=>x.clientWidth>0&&x.scrollWidth>x.clientWidth).map(x=>x.id||x.className);
    },theme);
    assert.deepEqual(overflow,[]);
    await confirm.uncheck();
    await confirm.check();
    await spuBox.check();
    await save.click({trial:true});
    for(const control of [confirm,spuBox,save]){
     const {x,y,width:w,height:h}=await control.boundingBox();
     assert.ok(x>=0&&y>=0&&x+w<=width&&y+h<=height);
    }
   }
  }
  await saveReplies(page,{backfill:receipt({urlUpdated:true,spuUpdated:true,spuSkipped:null})});
  await save.click();
  await waitText(page,'dd-foot-msg','已自动补全商品链接 · 已补全工作台 SPU');
  assert.equal(await spuBox.isVisible(),false);
  assert.match(await page.locator('#dd-mini').textContent(),/555/);
  assert.equal(await page.locator('#spu-workbench').textContent(),'555');
  assert.deepEqual(await page.locator('#main-table-fixture').evaluate(el=>[el.scrollTop,el.firstChild.value]),[outside,'主表未保存草稿']);
  await page.locator('.dd-thumb').nth(1).click();
  await act('btn-save-db');
  const [first,second]=await saveRequests(page);
  assert.equal(first.backfillSpu,true);
  assert.equal(first.map.reviewedDifferences,true);
  assert.equal(second.map.actualSpu,'555');
  assert.equal(second.map.start,2);
  assert.equal(Object.hasOwn(second,'backfillSpu'),false);
  await waitText(page,'dd-foot-msg','保存成功');
 });
 for(const [name,backfill,concurrent,expected] of [
  ['并发已有 URL',receipt({urlSkipped:'already-set'}),{productUrl:'https://haohuo.jinritemai.com/item/555',nasVersion:'5'},'商品链接库中已有新值，已保留原值未覆盖'],
  ['并发已有 SPU',receipt({spuSkipped:'already-set',urlUpdated:true}),{spu:'987',nasVersion:'5'},'SPU 库中已有新值，已保留原值未覆盖'],
  ['本店 SPU 冲突',receipt({spuSkipped:'conflict',urlUpdated:true}),{},'SPU 与本店其他链接冲突，定位已保存但未改写工作台 SPU']
 ]){
  await t.test('补空回执 · '+name,async t=>{
   const {page,act}=await blankPreview(t);
   await page.locator('#dd-confirm-ok').check();
   if(backfill.spuSkipped!=='not-selected')await page.locator('#dd-spu-backfill').check();
   await saveReplies(page,{backfill,concurrent,canonical:!!concurrent.spu});
   await act('btn-save-db');
   await waitText(page,'dd-foot-msg',expected);
   assert.equal(await page.locator('#dd-foot-pill').textContent(),'已保存');
   assert.equal(await page.locator('#dd-spu-backfill-label').isVisible(),!concurrent.spu);
  });
 }
 for(const rejected of [{reject:'测试库写入失败'},{readMismatch:true}]){
  await t.test('保存失败或回读不一致保留未保存预览 · '+Object.keys(rejected)[0],async t=>{
   const {page,act,view}=await blankPreview(t);
   await page.locator('#dd-confirm-ok').check();
   await page.locator('#dd-spu-backfill').check();
   await saveReplies(page,rejected);
   await act('btn-save-db');
   assert.match((await view()).alert,/测试库写入失败|测试库回读与预览不一致/);
   assert.equal((await view()).thumbs,16);
   assert.equal(await page.locator('#btn-save-db').isEnabled(),true);
   assert.equal(await page.locator('#dd-spu-backfill').isChecked(),true);
   assert.equal(await page.locator('#dd-saved-card').isVisible(),false);
   assert.equal(await page.locator('#dd-foot-pill').textContent(),'已拦截');
  });
 }

 const batchLog=page=>page.evaluate(()=>window.detailTest.calls
  .filter(call=>['open-reader-batch','background','cancel-reader','close-reader-batch','manual-maintain'].includes(call.action))
  .map(call=>[call.action,call.batchId??null,call.doudianProductId??null]));
 const opened=['open-reader-batch',null,null];
 const readIn=(id,productId)=>['background',id,productId];
 const closeBatch=id=>['close-reader-batch',id,null];
 await t.test('打开即采、切换三条链接、重新采集与上新粘贴共用一条热批次',async t=>{
  const {page,act,view}=await setup(t,null,{live:true,cooldown:1200,
   replies:{'open-reader-batch':[{batchId:'warm'}],background:[makeMap('111')]}});
  assert.match((await view()).capsule,/已登录/);
  assert.ok(!(await actions(page)).includes('probe-login'));
  await respond(page,{background:[makeMap('222'),makeMap('333'),makeMap('333'),makeMap('444')]});
  await page.locator('#dd-compact-prod-select').selectOption('wb-B');
  await waitText(page,'dd-grid-origin','已核验 15 张');
  await page.locator('#dd-compact-prod-select').selectOption('wb-C');
  await waitText(page,'dd-grid-origin','已核验 15 张');
  await act('refresh');
  await act('tab-publish');
  await page.locator('#dd-publish-id').fill('444');
  await page.getByRole('button',{name:'后台一键抓图'}).click();
  await waitText(page,'dd-grid-origin','已核验 15 张');
  assert.deepEqual(await batchLog(page),[opened,...['111','222','333','333','444'].map(id=>readIn('warm',id))]);
  await act('dd-close-x');
  assert.deepEqual((await batchLog(page)).at(-1),closeBatch('warm'));
 });
 await t.test('切商品等待在途行而不冷启，迟到图组不会回写',async t=>{
  const {page,view}=await setup(t,null,{live:true,first:{hold:'one'},detached:true,replies:{
   'open-reader-batch':[{batchId:'warm'}]
  }});
  await waitHeld(page,'one');
  await respond(page,{background:[makeMap('222',extended)]});
  await page.locator('#dd-compact-prod-select').selectOption('wb-B');
  assert.deepEqual(await batchLog(page),[opened,readIn('warm','111')]);
  await settle(page,'one',makeMap('111'));
  await waitText(page,'dd-grid-origin','已核验 16 张');
  assert.equal((await view()).id,'222');
  assert.deepEqual(await batchLog(page),[opened,readIn('warm','111'),readIn('warm','222')]);
 });
 await t.test('单品登录失效释放批次且不自动重发，打开可见登录窗再恢复读取',async t=>{
  const blocked={batchClosed:true,errorCode:'NOT_LOGGED_IN',reason:'expired',error:'登录过期'};
  const {page,act,view}=await setup(t,null,{live:true,replies:{
   'open-reader-batch':[{batchId:'warm'},{batchId:'next'}],
   background:[blocked,makeMap('111')],login:[{}]
  }});
  assert.equal((await view()).capsule,'登录已过期');
  assert.deepEqual(await batchLog(page),[opened,readIn('warm','111'),closeBatch('warm')]);
  assert.ok(!(await actions(page)).includes('probe-login'));
  await act('btn-open-login');
  assert.deepEqual(await batchLog(page),[opened,readIn('warm','111'),closeBatch('warm'),opened,readIn('next','111')]);
 });
 await t.test('维护和上新都发送同店占用及含空串、跳过数的只读校验上下文',async t=>{
  const selectedRows=[
   ...summaries.map(row=>({...row,product:row.product.replace('【模拟】','测试商品 ')})),
   {...summaries[0],id:'upgrade',product:'测试商品 111',skuId:'',name:'颜值升级包'},
   {...summaries.at(-1),id:'other-link',product:'测试商品 222',productUrl:'https://fxg.jinritemai.com/ffa/g/create?product_id=000888'}
  ];
  const {page,act}=await setup(t,null,{selectedRows,replies:{
   'open-reader-batch':[{batchId:'warm'}],background:[makeMap('111')],
   'manual-maintain':[makeMap('111')],'manual-publish':[makeMap('111')]
  }});
  await act('dd-browser-capsule');
  const order=await batchLog(page);
  assert.deepEqual(order,[opened,readIn('warm','111'),closeBatch('warm'),['manual-maintain',null,'111']]);
  await act('tab-publish');
  await act('dd-publish-manual');
  const received=await page.evaluate(()=>window.detailTest.calls.filter(request=>request.action.startsWith('manual-')));
  assert.deepEqual(received.map(({workbenchName,expectedSkuIds,skippedBlankCount,takenProducts})=>
   ({workbenchName,expectedSkuIds,skippedBlankCount,takenProducts})),Array.from({length:2},()=>({
   workbenchName:'测试商品 111',expectedSkuIds:[...full,''],skippedBlankCount:1,
   takenProducts:[{id:'000888',name:'测试商品 222'},{id:'222',name:'测试商品 222'}]
  })));
 });

 for(const [width,height] of [[980,680],[1440,900]])for(const theme of ['light','dark']){
  await t.test('全店总览实际布局与筛选 · '+theme+' '+width+'×'+height,async t=>{
   const selectedRows=summaries.map(row=>({...row,product:row.product.replace('【模拟】','测试商品 ')}));
   selectedRows.push({...selectedRows.at(-1),id:'upgrade',skuId:'',name:'颜值升级包'});
   const {page,act,view}=await setup(t,saved,{selectedRows,open:null,viewport:{width,height},theme});
   assert.equal(await page.locator('#workspace-tools .nav > #global-batch-open + #doudian-detail-map-sidebar-open').count(),1);
   await page.locator('#doudian-detail-map-sidebar-open').click();
   await page.locator('#dd-overview-list > li').first().waitFor();
   assert.deepEqual(await page.getByRole('tab').allTextContents(),['全店总览','维护补全','上新定位','脚本待核对']);
   assert.equal(await page.locator('#tab-overview').getAttribute('aria-selected'),'true');
   assert.equal(await page.locator('#tools').isVisible(),false);
   assert.doesNotMatch(await page.locator('#doudian-detail-dialog').textContent(),/Alt\+I/);
   const row=page.locator('.dd-overview-row');
   assert.equal(await row.count(),2);
   assert.match(await row.first().textContent(),/已定位 · 可换图.*抖店 ID 111 · SPU 111.*#1–#15 · 15 套参与/);
   assert.equal(await row.nth(1).getByRole('checkbox').count(),0);
   const geometry=await page.locator('#dd-overview').evaluate(section=>{
    const controls=Array.from(section.querySelectorAll('button,input,.dd-overview-identity'));
    const dialog=section.closest('dialog'),frame=dialog.getBoundingClientRect();
    return {scheme:getComputedStyle(section).colorScheme,
     clipped:controls.some(control=>{
      const box=control.getBoundingClientRect();
      return box.left<frame.left||box.right>frame.right||box.top<frame.top||box.bottom>frame.bottom||
       getComputedStyle(control).clipPath!=='none'||control.scrollWidth>control.clientWidth+1;
     })};
   });
   assert.deepEqual(geometry,{scheme:theme,clipped:false});
   for(const [label,text] of [['未定位 (1)','222'],['已定位 (1)','111'],['含升级包 (1)','222']]){
    await page.getByRole('button',{name:label,exact:true}).click();
    assert.equal(await row.count(),1);
    assert.match(await row.first().textContent(),new RegExp(text));
   }
   await page.getByRole('button',{name:'全部 (2)',exact:true}).click();
   const search=page.getByRole('searchbox',{name:'搜索商品名或 SPU'});
   await search.fill('测试商品 111');
   assert.equal(await row.count(),1);
   await row.getByRole('checkbox').check();
   const replaceBtn=page.getByRole('button',{name:'自动换图任务（已选 1 个）'});
  assert.equal(await replaceBtn.isDisabled(),false);
  await replaceBtn.click();
  await page.locator('#dd-replace-dialog[open]').waitFor();
  await page.locator('#ddr-close').click();
   await search.fill('222');
   assert.equal(await row.count(),1);
   assert.match(await row.first().textContent(),/测试商品 222/);
   await respond(page,{background:[makeMap('222')]});
   await row.getByRole('button',{name:'去定位'}).click();
   await waitText(page,'dd-grid-origin','已核验 15 张');
   assert.equal(await page.locator('#tab-single').getAttribute('aria-selected'),'true');
   assert.equal((await view()).key,'wb-B');
   await act('tab-overview');
   await search.clear();
   assert.equal(await row.first().getByRole('checkbox').isChecked(),true);
   await row.first().getByRole('button',{name:'查看调整'}).click();
   assert.equal((await view()).key,'wb-A');
   await act('dd-close-x');
   await page.evaluate(()=>{
    window.detailTest.allowed=false;
    document.querySelector('.product-heading').append('权限变化');
   });
   assert.equal(await page.locator('#doudian-detail-map-sidebar-open').isVisible(),false);
  });
 }
 await t.test('全店入口跨 15 条分批继续且共用热批次，换图预选只读',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true,total:17,open:'doudian-detail-map-sidebar-open'});
  const ids=Array.from({length:16},(_,i)=>String(111*(i+2)));
  await respond(page,{'open-reader-batch':[{batchId:'warm'}],background:ids.map(id=>makeMap(id))});
  await act('dd-overview-batch');
  assert.equal((await view()).queue,'16 / 16');
  assert.equal(await page.locator('#tab-overview').getAttribute('aria-selected'),'true');
  assert.deepEqual(await batchLog(page),[opened,...ids.map(id=>readIn('warm',id))]);
  assert.ok(!(await actions(page)).includes('save'));
 });
 await t.test('未选中商品时从左侧全店入口打开，按首条已保存链接核验关系且空店正常显示',async t=>{
  const {page}=await setup(t,saved,{live:true,selected:null,open:'doudian-detail-map-sidebar-open'});
  assert.equal(await page.locator('#tab-overview').getAttribute('aria-selected'),'true');
  assert.equal(await page.locator('#dd-overview-list > li.dd-overview-row').count(),3);
  const relCall=await page.evaluate(()=>window.detailTest.calls.find(x=>x.action==='relations'));
  assert.equal(relCall?.workbenchProductId,'wb-A');
  const empty=await setup(t,null,{live:true,selected:null,total:0,selectedRows:[],open:'doudian-detail-map-sidebar-open'});
  assert.equal(await empty.page.locator('#tab-overview').getAttribute('aria-selected'),'true');
  assert.match(await empty.page.locator('#dd-overview-list').textContent(),/本店暂无已保存商品/);
  assert.equal(await empty.page.evaluate(()=>window.detailTest.calls.some(x=>x.action==='relations')),false);
 });
 await t.test('全店探测结束后收尾占位不误报会话占用，关闭登录窗遇占位自动重试同步已登录并刷新底栏',async t=>{
  const {page,view}=await setup(t,saved,{live:true,selected:null,open:'doudian-detail-map-sidebar-open',
   replies:{'probe-login':[online]}});
  await waitText(page,'btn-open-login','● 测试店 · 已登录');
  // 探测刚结束，原生层仍在后台收尾：立刻点去登录应重试占用回执而非 0ms 报错。
  await respond(page,{
   login:[{reject:'请先完成当前读取或手动关闭原窗口'},{}],
   'probe-login':[{busy:true,hasProfile:true},online]
  });
  await page.locator('#btn-open-login').click();
  await waitText(page,'btn-open-login','● 测试店 · 已登录');
  assert.equal((await view()).alert,'');
  assert.equal(await page.locator('#dd-foot-pill').textContent(),'全店总览');
  assert.deepEqual((await actions(page)).filter(x=>['probe-login','login'].includes(x)),
   ['probe-login','login','login','probe-login','probe-login']);
 });
 await t.test('先开含跳过配置商品再关窗从左侧进全店总览不抛异常，且可继续探测、切页与分批采集',async t=>{
  const upgradeRows=[
   ...summaries.slice(0,full.length).map((row,n)=>({...row,id:'uA-'+n,productId:'wb-A',product:'含升级包商品',spu:''})),
   {id:'uA-up',productId:'wb-A',product:'含升级包商品',name:'旗舰颜值升级包',shortName:'颜值升级包',version:'一版',spu:'',skuId:'',productUrl:''},
   ...summaries.slice(0,full.length).map((row,n)=>({...row,id:'uB-'+n,productId:'wb-B',product:'普通商品B',spu:'222'}))
  ];
  const {page,act,view}=await setup(t,null,{selectedRows:upgradeRows,open:'doudian-detail-map-open',
   replies:{'probe-login':[online]}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await waitText(page,'btn-open-login','● 测试店 · 已登录');
  assert.match(await page.locator('#dd-skip-summary').textContent(),/已跳过.*旗舰颜值升级包/);
  await act('dd-close-x');
  await page.evaluate(()=>{
   // 模拟主表取消选中并把普通商品置首，验证不会因旧商品 skippedConfigIds 崩溃。
   window.detailTest.selected=null;
   window.detailTest.summaries=[...window.detailTest.summaries.filter(x=>x.productId==='wb-B'),
    ...window.detailTest.summaries.filter(x=>x.productId==='wb-A')];
  });
  await respond(page,{'probe-login':[online]});
  await act('doudian-detail-map-sidebar-open');
  await waitText(page,'btn-open-login','● 测试店 · 已登录');
  assert.deepEqual(errors,[]);
  assert.equal(await page.locator('#tab-overview').getAttribute('aria-selected'),'true');
  await respond(page,{background:[makeMap('222')]});
  await act('tab-single');
  await waitText(page,'dd-grid-origin','已核验 15 张');
  assert.equal((await view()).key,'wb-B');
  await act('tab-publish');
  assert.equal(await page.locator('#tab-publish').getAttribute('aria-selected'),'true');
  assert.deepEqual(errors,[]);
 });
 await t.test('队列行去登录关窗与采集收尾均刷新重试窗口，遇占位自动重试同步已登录',async t=>{
  const {page,act,view}=await setup(t,null,{live:true,open:'doudian-detail-map-open',first:makeMap('111')});
  await waitText(page,'dd-grid-origin','已核验 15 张');
  await respond(page,{background:[{reject:'请先完成当前读取或手动关闭原窗口'},makeMap('111')]});
  await act('refresh');
  assert.doesNotMatch((await view()).alert,/抖店会话正在使用/);
  assert.deepEqual((await actions(page)).filter(x=>x==='background'),['background','background','background']);
  await act('dd-close-x');
  await respond(page,{
   background:[{errorCode:'NOT_LOGGED_IN',reason:'signed-out',error:'抖店当前未登录'}],
   login:[{}],
   'probe-login':[{logged:false,hasProfile:false},{busy:true,hasProfile:true},online]
  });
  await act('doudian-detail-map-sidebar-open');
  await act('dd-overview-batch');
  await page.locator('#job-list .job').first().getByRole('button',{name:'去登录抖店',exact:true}).click();
  await waitText(page,'btn-open-login','● 测试店 · 已登录');
  assert.equal((await view()).alert,'');
 });
 await t.test('真实队列串行复用批次，采完即回前端，关弹窗才释放',async t=>{
  const {page,view,act}=await setup(t,saved,{live:true});
  await respond(page,{
   'open-reader-batch':[{batchId:'initial',idleTtlMs:30000}],
   background:[makeMap('222'),{...makeMap('333'),timing:{totalMs:330}}],
   'close-reader-batch':[{hold:'closing'}]
  });
  await act('batch');
  assert.equal((await view()).queue,'2 / 2');
  assert.match((await view()).footer,/采集结束，请选择首图 · 330ms/);
  assert.deepEqual(await batchLog(page),[opened,readIn('initial','222'),readIn('initial','333')]);
  const closing=act('dd-close-x');
  await waitHeld(page,'closing');
  assert.deepEqual(await batchLog(page),[opened,readIn('initial','222'),readIn('initial','333'),closeBatch('initial')]);
  await settle(page,'closing',{closed:true});
  await closing;
 });
 for(const closed of [{batchClosed:true},{reject:'后台批次已结束，请重新开启'}]){
  await t.test('后端已关闭或空闲超时后重开批次 · '+Object.keys(closed)[0],async t=>{
   const {page,act,view}=await setup(t,saved,{live:true});
   await respond(page,{
    'open-reader-batch':[{batchId:'initial'},{batchId:'new'}],
    background:[closed,makeMap('222'),makeMap('333')]
   });
   await act('batch');
   assert.equal((await view()).queue,'2 / 2');
   assert.deepEqual(await batchLog(page),[opened,readIn('initial','222'),closeBatch('initial'),opened,
    readIn('new','222'),readIn('new','333')]);
  });
 }
 for(const change of ['暂停','关闭弹窗','切店','打开手动窗']){
  await t.test('队列有序取消并释放捕获的批次 · '+change,async t=>{
   const {page,act,view}=await setup(t,saved,{live:true});
   await respond(page,{
    'open-reader-batch':[{batchId:'initial'},{batchId:'new'}],
    background:[{hold:'late'},makeMap('222'),makeMap('333')],
    'close-reader-batch':[{hold:'closing'}],
    'manual-maintain':[{hold:'visible'}]
   });
   await page.locator('#batch').click();
   await waitHeld(page,'late');
   if(change==='暂停')await page.locator('#q-pause').click();
   if(change==='关闭弹窗')await page.locator('#dd-close-x').click();
   if(change==='切店')await page.evaluate(()=>{
    window.detailTest.shop={id:'jonsbo',name:'另一家店'};
    document.querySelector('.product-heading').append('店铺改变');
   });
   if(change==='打开手动窗'){
    await page.locator('#dd-more > summary').click();
    await page.getByRole('button',{name:'手动打开抖店页'}).click();
   }
   await waitHeld(page,'closing');
   assert.deepEqual(await batchLog(page),[opened,readIn('initial','222'),closeBatch('initial')]);
   if(change==='暂停')await page.locator('#q-pause').click();
   assert.equal((await batchLog(page)).length,3);
   await settle(page,'closing',{closed:false});
   if(change==='暂停')await waitText(page,'dd-foot-msg','采集结束');
   if(change==='打开手动窗')await waitHeld(page,'visible');
   if(change==='关闭弹窗'||change==='切店')assert.equal(await page.locator('#doudian-detail-dialog').isVisible(),false);
   const before=await view();
   await settle(page,'late',makeMap('222',extended));
   assert.deepEqual(await view(),before);
   const log=await batchLog(page);
   if(change==='暂停')assert.deepEqual(log.slice(3),[opened,readIn('new','222'),readIn('new','333')]);
   if(change==='打开手动窗'){
    assert.deepEqual(log.slice(3),[['manual-maintain',null,'111']]);
    await settle(page,'visible',null);
   }
  });
 }
 await t.test('暂停时批次打开尚未回包，收到批次 ID 后仍关闭且没有发送采集',async t=>{
  const {page}=await setup(t,saved,{live:true});
  await respond(page,{'open-reader-batch':[{hold:'opening'}]});
  await page.locator('#batch').click();
  await waitHeld(page,'opening');
  await page.locator('#q-pause').click();
  await settle(page,'opening',{batchId:'initial'});
  await page.waitForFunction(()=>window.detailTest.calls.some(call=>call.action==='close-reader-batch'));
  assert.deepEqual(await batchLog(page),[opened,closeBatch('initial')]);
 });
 await t.test('登录失效已退场的批次仍按原 ID 完成释放，继续时重开批次',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true});
  await respond(page,{
   'open-reader-batch':[{batchId:'initial'},{batchId:'new'}],
   background:[{batchClosed:true,errorCode:'NOT_LOGGED_IN',reason:'expired',error:'登录过期'},makeMap('222'),makeMap('333')]
  });
  await act('batch');
  assert.match((await view()).footer,/队列已暂停 · 登录过期/);
  assert.deepEqual(await batchLog(page),[opened,readIn('initial','222'),closeBatch('initial')]);
  await act('q-pause');
  assert.equal((await view()).queue,'2 / 2');
  assert.deepEqual((await batchLog(page)).slice(3),[opened,readIn('new','222'),readIn('new','333')]);
 });

 await t.test('25 条未定位分批运行，下一批排除已采和已存链接',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true,total:26});
  await waitText(page,'batch','分批补全未定位 (15/25)');
  assert.equal(await page.locator('#batch-size').isVisible(),false);
  await page.locator('#dd-batch-settings > summary').click();
  for(const size of [20,10]){
   await page.locator('#batch-size').selectOption(String(size));
   await waitText(page,'batch','分批补全未定位 ('+size+'/25)');
  }
  await page.locator('#dd-batch-settings > summary').click();
  const values=Array.from({length:25},(_,i)=>makeMap(String(111*(i+2))));
  await respond(page,{background:values});
  await act('batch');
  assert.equal((await view()).queue,'10 / 10');
  assert.ok(await page.getByRole('button',{name:'继续下一批'}).isVisible());
  assert.match((await view()).footer,/本批已完成，可先选首图保存或点继续下一批/);
  await act('q-next');
  assert.equal((await view()).queue,'20 / 20');
  await waitText(page,'batch','一键补全未定位 (5)');
  await act('q-next');
  assert.equal((await view()).queue,'25 / 25');
  assert.deepEqual((await requests(page)).map(x=>x[3]),values.map(x=>x.productId));
  assert.equal(await page.getByRole('button',{name:'继续下一批'}).isVisible(),false);
 });
 await t.test('弹窗重开不自动抢跑暂停的当前项，队列排除已经单品采好的链接',async t=>{
  const {page,act,view}=await setup(t,null,{live:true,first:{reject:'初次读取未完成'}});
  await respond(page,{background:[{hold:'first'},makeMap('111'),makeMap('222'),makeMap('333')]});
  await page.locator('#batch').click();
  await waitHeld(page,'first');
  await act('dd-close-x');
  await act('doudian-detail-map-open');
  assert.deepEqual((await requests(page)).map(x=>x[3]),['111','111']);
  await page.locator('#guide-go').click();
  await waitText(page,'dd-grid-origin','已核验 15 张');
  await act('batch');
  assert.equal((await view()).queue,'1 / 3');
  await act('q-pause');
  assert.equal((await view()).queue,'3 / 3');
  await settle(page,'first',{cancelled:true});
  assert.deepEqual((await requests(page)).map(x=>x[3]),['111','111','111','222','333']);
 });
 for(const viaClose of [false,true]){
  await t.test((viaClose?'关闭重开':'暂停继续')+'从中断的真实队列项续跑，忽略迟到回包',async t=>{
   const {page,act,view}=await setup(t,saved,{live:true,total:4});
   await respond(page,{background:[makeMap('222'),{hold:'middle'},makeMap('333'),makeMap('444')]});
   await page.locator('#batch').click();
   await waitHeld(page,'middle');
   assert.equal((await view()).queue,'1 / 3');
   await page.locator(viaClose?'#dd-close-x':'#q-pause').click();
   await page.waitForFunction(()=>window.detailTest.calls.some(call=>call.action==='cancel-reader'));
   if(viaClose){
    await page.locator('#doudian-detail-dialog').waitFor({state:'hidden'});
    await act('doudian-detail-map-open');
    await act('batch');
   }
   assert.equal((await view()).queue,'1 / 3');
   assert.match((await view()).jobs,/333 · 待处理/);
   await act('q-pause');
   assert.equal((await view()).queue,'3 / 3');
   await settle(page,'middle',makeMap('333',extended));
   assert.doesNotMatch((await view()).jobs,/16 张/);
   assert.deepEqual((await requests(page)).map(x=>x[3]),['222','333','333','444']);
  });
 }
 await t.test('冷却等待能立刻暂停，继续后仍保持真实采集间隔',async t=>{
  const {page,view}=await setup(t,saved,{live:true,cooldown:550});
  await respond(page,{background:[makeMap('222'),makeMap('333')]});
  await page.locator('#batch').click();
  await waitText(page,'dd-foot-msg','等待冷却');
  await page.locator('#q-pause').click();
  await waitText(page,'dd-foot-msg','队列已暂停');
  assert.equal((await actions(page)).includes('cancel-reader'),false);
  assert.deepEqual((await requests(page)).map(x=>x[3]),['222']);
  await page.waitForTimeout(570);
  assert.equal((await view()).queue,'1 / 2');
  await page.locator('#q-pause').click();
  await waitText(page,'progress','2 / 2');
  const [before,after]=await page.evaluate(()=>window.detailTest.times);
  assert.ok(after-before>=550);
 });

 const loginCases=[
  ['signed-out','请先登录当前店铺抖店账号','去登录抖店','去登录抖店','抖店当前未登录'],
  ['expired','当前店铺抖店登录已过期','重新登录抖店','登录已过期','抖店登录已过期'],
  ['security-verification','抖店要求安全验证','去抖店完成安全验证','需安全验证','抖店要求安全验证']
 ];
 for(const [reason,title,button,pill,message] of loginCases){
  const blocked={errorCode:'NOT_LOGGED_IN',reason,error:message+'，测试后端提示'};
  const verification=reason==='security-verification',action=verification?'manual-maintain':'login';
  const returned=verification?closeWithoutScan:{};
  await t.test('单品按会话原因引导，关窗后重试原商品 · '+reason,async t=>{
   const {page,view}=await setup(t,null,{live:true,first:blocked});
   const before=await view();
   assert.equal(before.guide,title);
   assert.equal(before.guideGo,button);
   assert.equal(before.capsule,pill);
   assert.equal(before.offline,true);
   assert.ok(before.guideText.includes('测试店 · 测试商品 111 · 111'));
   assert.ok(before.guideText.includes(blocked.error));
   if(verification)assert.match(before.guideText,/请本人.*安全验证.*不会代点或接管/);
   await respond(page,{[action]:[returned],background:[makeMap('111')]});
   await page.locator(verification?'#btn-open-login':'#guide-go').click();
   await page.waitForFunction(()=>window.detailTest.el('dd-foot-msg').textContent.includes('持久会话将自动复用'));
   const after=await view();
   assert.equal(after.thumbs,15);
   assert.equal(after.guideHidden,true);
   assert.equal(after.offline,false);
   assert.match(after.capsule,/测试店 · 已登录/);
   assert.deepEqual(await requests(page),[
    ['background',shop.id,'wb-A','111'],[action,shop.id,'wb-A',verification?'111':''],['background',shop.id,'wb-A','111']
   ]);
  });
  await t.test('队列暂停保留已完成和待处理项，继续时重试原项 · '+reason,async t=>{
   const {page,act,view,pick}=await setup(t,null,{live:true,first:{reject:'测试初次读取未完成'}});
   await respond(page,{background:[makeMap('111'),blocked]});
   await act('batch');
   let current=await view();
   assert.equal(current.queue,'1 / 3');
   assert.equal(current.footer,'队列已暂停 · '+blocked.error);
   assert.match(current.jobs,/111 · 已采好 15 张.*222 · 已暂停.*333 · 待处理/);
   await act('fold');
   await act('batch');
   assert.equal((await view()).queue,'1 / 3');
   await page.getByRole('button',{name:'点我选首图',exact:true}).click();
   await pick();
   assert.equal((await view()).review,true);
   const row=page.locator('#job-list .job').nth(1);
   await respond(page,{[action]:[returned]});
   await row.getByRole('button',{name:verification?'去完成验证':'去登录抖店',exact:true}).click();
   await page.waitForFunction(()=>window.detailTest.el('dd-foot-msg').textContent.includes('重试原项'));
   current=await view();
   assert.equal(current.queue,'1 / 3');
   assert.equal(current.id,'111');
   assert.equal(current.review,true);
   assert.deepEqual(await requests(page),[
    ['background',shop.id,'wb-A','111'],['background',shop.id,'wb-A','111'],['background',shop.id,'wb-B','222'],
    [action,shop.id,'wb-B',verification?'222':'']
   ]);
   await respond(page,{background:[makeMap('222'),makeMap('333')]});
   await act('q-pause');
   current=await view();
   assert.equal(current.queue,'3 / 3');
   assert.doesNotMatch(current.jobs,/已暂停|去完成验证|去登录抖店/);
   assert.equal(current.review,true);
   assert.deepEqual((await requests(page)).slice(4),[['background',shop.id,'wb-B','222'],['background',shop.id,'wb-C','333']]);
  });
 }
 await t.test('安全验证后手动采回直接预览，切店重开清除已登录状态与暂停原因',async t=>{
  const blocked={errorCode:'NOT_LOGGED_IN',reason:'security-verification',error:'测试后端要求安全验证'};
  const {page,act,view,pick}=await setup(t,null,{live:true,first:blocked});
  await respond(page,{'manual-maintain':[makeMap('111')]});
  await act('guide-go');
  await pick();
  let current=await view();
  assert.equal(current.thumbs,15);
  assert.equal(current.review,true);
  assert.deepEqual((await requests(page)).map(call=>call[0]),['background','manual-maintain']);
  await page.evaluate(async ()=>{
   const test=window.detailTest;
   test.closing=test.act('dd-close-x');
   await test.act('dd-discard');await test.closing;
   test.shop={id:'other',name:'另一家测试店'};
  });
  await respond(page,{background:[{errorCode:'NOT_LOGGED_IN',error:'另一店仅返回旧版未登录提示'}]});
  await act('doudian-detail-map-open');
  current=await view();
  assert.equal(current.capsule,'去登录抖店');
  assert.match(current.guideText,/另一家测试店.*另一店仅返回旧版未登录提示/);
  assert.doesNotMatch(current.guideText,/测试后端要求安全验证/);
  await act('dd-close-x');
  assert.equal((await view()).offline,false);
 });
 await t.test('上新没有目标时打开登录窗验证，关窗后保留上新入口',async t=>{
  const {page,act,view}=await setup(t,saved);
  await act('tab-publish');
  await respond(page,{'manual-publish':[{errorCode:'NOT_LOGGED_IN',reason:'security-verification',error:'请在抖店页面验证'}],login:[{}]});
  await act('guide-go');
  assert.equal((await view()).guideGo,'去抖店完成安全验证');
  await act('guide-go');
  const current=await view();
  assert.match(current.footer,/已关闭抖店窗口.*持久会话将自动复用.*可重新采集/);
  assert.equal(current.guideGo,'打开抖店商品管理去新建/发布');
  assert.deepEqual(await requests(page),[['manual-publish',shop.id,'wb-A',''],['login',shop.id,'wb-A','']]);
 });
 await t.test('有手工首图草稿时关闭验证窗，保留原预览供手动重试',async t=>{
  const {page,act,view}=await setup(t,saved,{live:true});
  await respond(page,{'manual-maintain':[{errorCode:'NOT_LOGGED_IN',reason:'security-verification',error:'抖店要求安全验证'},closeWithoutScan]});
  // 连击真实缩略图进行原图核对，第一次点击先留下未保存的首图。
  await page.evaluate(()=>{
   const grid=window.detailTest.el('dd-grid');
   grid.children[1].click();grid.children[1].click();
  });
  await page.waitForFunction(()=>window.detailTest.el('btn-open-login').textContent==='需安全验证');
  await act('guide-go');
  const current=await view();
  assert.match(current.footer,/已关闭抖店窗口.*可重新采集/);
  assert.equal(current.guideHidden,true);
  assert.equal(await page.locator('#refresh').isVisible(),true);
  assert.match(await page.locator('.dd-start-chip').locator('..').textContent(),/#2/);
  assert.deepEqual(await requests(page),[['manual-maintain',shop.id,'wb-A','111'],['manual-maintain',shop.id,'wb-A','111']]);
 });
 await t.test('跳过会话暂停项后继续队列，跳过项不计入完成',async t=>{
  const {page,act,view}=await setup(t,null,{live:true,first:{reject:'测试初次读取未完成'}});
  await respond(page,{background:[makeMap('111'),{errorCode:'NOT_LOGGED_IN',reason:'expired',error:'抖店登录已过期'},makeMap('333')]});
  await act('batch');
  await page.locator('#job-list .job').nth(1).getByRole('button',{name:'跳过',exact:true}).click();
  await page.waitForFunction(()=>window.detailTest.el('progress').textContent==='2 / 3');
  assert.match((await view()).jobs,/222 · 已跳过 · 不计入完成/);
  assert.deepEqual((await requests(page)).map(call=>call[2]),['wb-A','wb-A','wb-B','wb-C']);
 });
 for(const [name,images] of [['15 图倒序',reordered],['增至 16 图',extended],['相同图序',material],['同域转码',transcoded]]){
  await t.test(name+'重选首图后的保存与回读',async t=>{
   const {page,act,view,pick}=await setup(t,saved,{live:true});
   const changed=images===reordered||images===extended;
   await respond(page,{background:[makeMap('111',images)]});
   await act('refresh');
   await pick();
   const before=await view();
   assert.equal(before.review,changed);
   assert.equal(before.save,changed);
   if(changed){
    assert.match(before.risk,/图序、数量或采集来源已变化/);
    await act('btn-save-db');
    assert.deepEqual((await view()).sent,[]);
    await page.locator('#dd-confirm-ok').check();
   }
   await act('btn-save-db');
   assert.deepEqual((await view()).sent,[changed]);
   assert.deepEqual((await view()).counts,[false,false]);
   assert.match(await page.locator('#dd-foot-msg').textContent(),/保存成功/);
  });
 }
 await t.test('首次上新自由选品，续滚拒绝异号、异店和空店名并保留原图',async t=>{
  const {page,act,view}=await setup(t);
  const partial={...saved,pending:true,loaded:8,detail:saved.detail.map((row,i)=>i<8?row:{...row,url:'',pending:true})};
  const respond=next=>page.evaluate(next=>{window.detailTest.next=next;},next);
  await act('tab-publish');
  await respond(partial);
  await act('guide-go');
  const first=await view();
  assert.equal(first.key,'wb-A');
  assert.equal(first.id,'111');
  assert.match(first.progress,/8\/15/);
  for(const next of [makeMap('222'),{...saved,shop:'其他店'},{...saved,shop:''}]){
   await respond(next);
   await act('scroll');
   const after=await view();
   assert.match(after.alert,/商品 ID 或店铺与原采集不符/);
   assert.deepEqual([after.key,after.id,after.progress,after.thumbs,after.save,after.sent],
    [first.key,first.id,first.progress,first.thumbs,true,[]]);
  }
  // 切出再切回同一工作台链接，必须仍可从 capture 恢复 111 的原始部分图集。
  const rail=page.locator('#dd-compact-prod-select');
  await rail.selectOption('wb-B');
  await rail.selectOption('wb-A');
  assert.match((await view()).progress,/8\/15/);
  await respond(saved);
  await act('scroll');
  const last=await view();
  assert.equal(last.key,'wb-A');
  assert.equal(last.id,'111');
  assert.equal(last.progress,'');
  const requests=await page.evaluate(()=>window.detailTest.calls.filter(x=>x.action==='manual-publish')
   .map(x=>[x.workbenchProductId,x.doudianProductId]));
  assert.deepEqual(requests,[['wb-A',''],...Array.from({length:4},()=>['wb-A','111'])]);
 });
 await t.test('持久配对信息迟到不覆盖编辑中的定位',async t=>{
  const {page,view}=await setup(t,saved);
  await page.evaluate(()=>{const test=window.detailTest;test.pairing=test.act('btn-pair');});
  await page.waitForFunction(()=>!!window.detailTest.releasePair);
  await page.evaluate(async()=>{
   const test=window.detailTest;
   test.el('bridge-close').click();
   test.releasePair({code:'模拟',version:'0.2.90',displayName:'模拟账号'});
   await test.pairing;
  });
  assert.equal(await page.locator('#bridge-code').inputValue(),'');
  assert.equal((await view()).thumbs,15);
 });
 await t.test('打开期间关闭再重开，旧商品索引的定位响应不会回写',async t=>{
  const {page,act,view}=await setup(t);
  await act('dd-close-x');
  await page.evaluate(()=>{
   const test=window.detailTest;
   test.defer=true;test.opening=test.act('doudian-detail-map-open');
  });
  await page.waitForFunction(()=>!!window.detailTest.release);
  await page.locator('#dd-close-x').click();
  await act('doudian-detail-map-open');
  await page.evaluate(async saved=>{
   const test=window.detailTest;
   test.release(saved);await test.opening;
  },saved);
  const after=await view();
  assert.equal(after.thumbs,0);
  assert.match(after.guide,/隔离模拟商品/);
  assert.equal(after.save,true);
 });
});

test('手工指定绑定：改绑自动清除旧顺位、重复配置硬拦截、保护/非配置图、PGlite 回读与重采保留',async t=>{
 const {item,value}=sample(full);
 const extraImgs=[...material,{url:'https://a.ecombdimg.com/ecom-shop-material/tail-16'},{url:'https://a.ecombdimg.com/ecom-shop-material/tail-17'}];
 const cfg1=item.configs[0],cfg2=item.configs[1];

 // 1. 手工把配置 1 改绑到 #17、把 #2 设为固定保护、把 #3 设为非配置图：原 #1 自动清为非配置图，不出现双槽绑定同一配置
 const applied=applyManualBindings(item,extraImgs,1,[15,0],[],[
  {position:17,mode:'config',configId:cfg1.id},
  {position:2,mode:'protect'},
  {position:3,mode:'unassigned'}
 ]);
 assert.equal(applied.detail[0].configId,null,'配置 1 改绑到 #17 后，原顺位 #1 必须自动清除');
 assert.equal(applied.detail[0].role,'original');
 assert.equal(applied.detail[16].configId,cfg1.id);
 assert.equal(applied.detail[16].manualBinding,'config');
 assert.equal(applied.detail[16].number,1);
 assert.equal(applied.detail[1].role,'protected');
 assert.equal(applied.detail[1].protected,true);
 assert.equal(applied.detail[1].configId,null);
 assert.equal(applied.detail[2].role,'original');
 assert.equal(applied.detail[2].manualBinding,'unassigned');
 assert.equal(applied.detail[3].configId,item.configs[3].id,'未改动槽位仍按自动顺位绑定');

 // 2. 严禁同一 configId 绑定两张详情图 / 越界 / 指向已跳过配置
 assert.throws(()=>normalizeManualBindings(item,extraImgs.length,[
  {position:1,mode:'config',configId:cfg1.id},
  {position:17,mode:'config',configId:cfg1.id}
 ]),/不能同时绑定/);
 assert.throws(()=>normalizeManualBindings(item,extraImgs.length,[
  {position:99,mode:'protect'}
 ]),/超出详情图范围/);
 assert.throws(()=>normalizeManualBindings(item,extraImgs.length,[
  {position:1,mode:'config',configId:cfg1.id}
 ],[cfg1.id]),/不存在或已被跳过/);

 // 3. 真实 PGlite 管道保存与回读 + 变更手工绑定必须触发 requiresReview
 const {request}=await acceptancePipe(t,full);
 const name='英特尔官方旗舰店';
 const payload={
  ...value,shop:name,detected:{...value.detected,shop:name},shopId:'intel',workbenchProductId:'wb-A',doudianProductId:id,
  loaded:extraImgs.length,start:1,counts:[15,0],detail:applied.detail,manualBindings:applied.manualBindings,
  confirmedAt:'2026-12-22',differences:[],reviewedDifferences:true
 };
 const savedRes=await request('save',payload);
 assert.equal(savedRes.ok,true,savedRes.error);
 assert.equal(savedRes.value.manualBindings.length,3);
 assert.equal(savedRes.value.detail[16].configId,cfg1.id);
 assert.equal(savedRes.value.detail[1].protected,true);
 const reread=await request('read');
 assert.deepEqual(reread.value.manualBindings,savedRes.value.manualBindings);
 assert.equal(requiresReview(item,savedRes.value,savedRes.value),false);
 const changedBinding=applyManualBindings(item,extraImgs,1,[15,0],[],[{position:16,mode:'config',configId:cfg2.id}]);
 const changedValidated=validate({...item,shop:name},{...payload,detail:changedBinding.detail,manualBindings:changedBinding.manualBindings},savedRes.value);
 assert.equal(requiresReview({...item,shop:name},changedValidated,savedRes.value),true,'手工绑定改动必须要求重新确认');

 // 4. 重新采集时按原位同图 / 唯一同图迁移智能保留已有手工绑定
 const shifted=[{url:'https://a.ecombdimg.com/ecom-shop-material/new-head'},...extraImgs];
 const retained=retainManualBindings(savedRes.value,shifted,item,[]);
 assert.equal(retained.retainedCount,3);
 assert.deepEqual(retained.bindings.map(b=>[b.position,b.mode,b.configId??null]),[
  [3,'protect',null],[4,'unassigned',null],[18,'config',cfg1.id]
 ]);
});
