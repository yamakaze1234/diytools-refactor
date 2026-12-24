// 单独的离线置入入口。只新建一个 PGlite 目录，隔离副本的增量逻辑可在同一内核重复调用。
import {openAsBlob} from 'node:fs';
import {mkdir,readFile,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {editorLink} from '../../../apps/desktop/public/workbench/detail-map-model.js';

const shop='intel';
const digits=value=>typeof value==='string'&&/^\d{1,40}$/.test(value);
const nonempty=value=>typeof value==='string'&&!!value.trim();
const distinct=values=>new Set(values).size===values.length;
const configText=c=>['id','name','shortName','version','skuId'].every(k=>typeof c?.[k]==='string');
const database='diy_workbench';

function checkPayload(payload){
 const samples=payload?.samples;
 if(payload?.format!=='detail-map-samples.v1'||!Array.isArray(samples)||!samples.length||samples.length>3||
  !samples.every(p=>p?.shopId===shop&&digits(p.productId)&&digits(p.spu)&&nonempty(p.workbenchProductId)&&nonempty(p.name)&&
   Array.isArray(p.configs)&&p.configs.length>0&&p.configs.length<=18&&
   p.configs.every(c=>configText(c)&&nonempty(c.id)&&nonempty(c.name)&&(c.skuId===''||digits(c.skuId)))))
  throw Error('仅接受至多三条英特尔隔离样本，配置与平台编号必须为文本');
 const configs=samples.flatMap(p=>p.configs);
 const platformIds=samples.flatMap(p=>[...new Set([p.productId,p.spu])]);
 if(!distinct(platformIds)||
  !distinct(samples.map(p=>p.workbenchProductId))||!distinct(configs.map(c=>c.id))||
  !distinct(configs.map(c=>c.skuId).filter(Boolean)))throw Error('样本平台 ID、工作台 SPU、内部链接、配置或 SKU 重复');
 return samples;
}

export async function insertDetailSamples(db,payload){
 if(!(db instanceof PGlite))throw Error('样本置入仅接受隔离 PGlite 内核');
 const samples=checkPayload(payload);
 return db.transaction(async tx=>{
  const {rows:existing}=await tx.query(`SELECT configuration_id AS id,product_id AS "workbenchProductId",
   sku AS "skuId",spu,fields->>'productUrl' AS url FROM intel_live.configurations WHERE shop_id=$1`,[shop]);
  const {rows:[tables]}=await tx.query(`SELECT to_regclass('public.detail_maps') IS NOT NULL AS maps,
   to_regclass('public.detail_map_presets') IS NOT NULL AS presets`);
  const report=[];
  for(const sample of samples){
   const {workbenchProductId:key,productId,spu,name,configs}=sample;
   const ids=[shop,key];
   const outcome=(reason,inserted=0)=>({shopId:shop,productId,workbenchProductId:key,inserted,reason});
   if(tables.maps&&(await tx.query(`SELECT 1 FROM public.detail_maps
    WHERE shop_id=$1 AND (internal_id=$2 OR external_id=$3 OR external_id=$4)`,[...ids,productId,spu])).rows.length){
    report.push(outcome('existing-location'));continue;
   }
   if(tables.presets&&(await tx.query('SELECT 1 FROM public.detail_map_presets WHERE shop_id=$1 AND internal_id=$2',ids)).rows.length){
    report.push(outcome('existing-preset'));continue;
   }
   if((await tx.query('SELECT 1 FROM intel_live.products WHERE shop_id=$1 AND product_id=$2',ids)).rows.length){
    report.push(outcome('existing-product'));continue;
   }
   const configIds=new Set(configs.map(c=>c.id));
   const skus=new Set(configs.map(c=>c.skuId).filter(Boolean));
   // 即使是归档行，也保留原身份。逐商品检查整组，避免只插入一部分配置。
   if(existing.some(row=>row.workbenchProductId===key||configIds.has(row.id)||skus.has(row.skuId)||
    [spu,productId].includes(row.spu?.trim())||[spu,productId].includes(editorLink(row.url).id))){
    report.push(outcome('identity-conflict'));continue;
   }
   await tx.query('INSERT INTO intel_live.products(shop_id,product_id) VALUES($1,$2)',ids);
   // 追加到尾部。批准表格没有独立的售价或配件正文写入授权，0 仅为库列占位。
   await tx.query(`INSERT INTO intel_live.configurations
    (configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
    SELECT c->>'id',$1,$2,c->>'name',c->>'skuId',$3,
     base.last_order+seq,0,jsonb_build_object('product',$4::text,'productUrl',$5::text,
      'shortName',c->>'shortName','version',c->>'version'),'{}'::jsonb
    FROM jsonb_array_elements($6::jsonb) WITH ORDINALITY AS items(c,seq)
    CROSS JOIN (SELECT coalesce(max(workspace_order),0) AS last_order
      FROM intel_live.configurations WHERE shop_id=$1) AS base`,
    [...ids,spu,name,'https://fxg.jinritemai.com/ffa/g/create?product_id='+productId,JSON.stringify(configs)]);
   report.push(outcome('inserted',configs.length));
  }
  return report;
 });
}

async function run(){
 const [targetFlag,target,sourceFlag,source,samplesFlag,samplesFile,...extra]=process.argv.slice(2);
 if(targetFlag!=='--isolated-pglite-dir'||!target||!isAbsolute(target)||
  !['--synthetic-fixture','--isolated-pglite-dump'].includes(sourceFlag)||!source||
  samplesFlag!=='--samples'||!samplesFile||extra.length)
  throw Error('用法：--isolated-pglite-dir <绝对新目录> (--synthetic-fixture <合成夹具> | --isolated-pglite-dump <离线转储>) --samples <批准样本 JSON>');
 const payload=JSON.parse(await readFile(samplesFile,'utf8'));
 checkPayload(payload);
 const root=join(await realpath(dirname(target)),basename(target));
 // 只用原子创建的空目录，避免打开现用库、固定验收库和指向其他路径的链接。
 await mkdir(root);
 const dataDir=join(root,'pg');
 const fromFixture=sourceFlag==='--synthetic-fixture';
 if(fromFixture){
  const bootstrap=new PGlite({dataDir});
  try{await bootstrap.exec('CREATE DATABASE '+database);}finally{await bootstrap.close();}
 }
 const db=new PGlite({dataDir,database,loadDataDir:fromFixture?undefined:await openAsBlob(source)});
 try{
  if(fromFixture){
   for(const file of ['intel-fixture.sql','gigabyte/02-gigabyte-import.sql','jonsbo/02-jonsbo-import.sql',
    'access/04-install-three-operations-private.sql'])
    await db.exec(await readFile(join(source,file),'utf8'));
  }
  const report=await insertDetailSamples(db,payload);
  console.log(JSON.stringify({dataDir,report},null,2));
 }finally{await db.close();}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
 await run();
