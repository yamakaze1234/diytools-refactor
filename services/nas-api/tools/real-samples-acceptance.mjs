/** 仅给本机 PGlite 测试包导入已抽取的少量真实样本，不接受正式 PostgreSQL 连接。 */
import {PGlite} from '@electric-sql/pglite';
import {createHash} from 'node:crypto';
const shops=['intel','gigabyte','jonsbo'];
const designKeys=['caseImage','fontFamily','footer','layout','modules','palette','posterDesignVersion','showUpgrades','showWarranty','textStyles','theme','themePalettes','upgradeColor','upgradeSize','upgradeWeight','productCardColor','fixedInitialFormat','freeCanvasLayouts','caseTransforms','skuExportMode','textTransforms','productTheme','posterImages','previousSquareLayout','skuTextStyles','posterFields'];
const configKeys=['id','shopId','productId','name','skuId','spu','workspaceOrder','price','parts','actualParts','addons'];
const omit=(value,keys)=>Object.fromEntries(Object.entries(value).filter(([key])=>!keys.includes(key)));
const subset=(value,keys)=>Object.fromEntries(Object.entries(value).filter(([key])=>keys.includes(key)));
export async function seedRealSamples(db,payload,{filtered=false}={}){
 const included=filtered?Object.keys(payload?.shops??{}):shops;
 if(!(db instanceof PGlite)||payload?.format!==1||!included.length||
   !included.every(shop=>shops.includes(shop)&&payload.shops?.[shop]?.configurations?.length))throw Error('真实样本只允许导入本机测试内核');
 const complete=payload.scope==='saved-three-shop-export'&&(filtered||process.env.DIYTOOLS_COMPANY_LOCAL_EDITS==='1');
 await db.transaction(async tx=>{
 for(const shop of shops){
  const s=payload.shops[shop],schema=shop+'_live';
  // 这些表仅属于新建的本机样本库，初次导入整批提交。
  await tx.exec(`TRUNCATE ${schema}.configurations CASCADE; TRUNCATE ${schema}.products CASCADE;
   TRUNCATE ${schema}.templates,${schema}.gallery,${schema}.assets CASCADE; TRUNCATE ${schema}.sources CASCADE;
   TRUNCATE ${schema}.costs; DELETE FROM ${schema}.intel_cost_overrides;`);
  if(!s)continue;
  // 详情图隔离验收同时装入两条各 15 套的真实样本和 4 套模拟配置。
  const maxConfigs=complete?10_000:(payload.detailMapLab===true&&shop==='intel'?34:24);
  if(s.configurations.length>maxConfigs||s.configurations.some(c=>c.shopId!==shop||c.deletedAt))throw Error('样本范围或店铺不正确');
  await tx.query(`UPDATE ${schema}.shops SET profile=$1::jsonb,settings=$2::jsonb WHERE shop_id=$3`,[JSON.stringify(s.profile),JSON.stringify(s.settings),shop]);
  await tx.query(`INSERT INTO ${schema}.sources(source_id,owner_shop,shared,goodsid,name,attrs)
   SELECT p->>'sourceId',$2,false,coalesce(p->>'goodsId',''),coalesce(p->>'name',''),p-ARRAY['sourceId','goodsId','name'] FROM jsonb_array_elements($1::jsonb) p`,[JSON.stringify(s.sources),shop]);
  await tx.query(`INSERT INTO ${schema}.costs(goodsid,owner_shop,shared,erp,tax,attrs)
   SELECT p->>'goodsId',$2,false,(p->>'erp')::numeric,(p->>'tax')::numeric,p-ARRAY['goodsId','erp','tax'] FROM jsonb_array_elements($1::jsonb) p`,[JSON.stringify(s.costs),shop]);
  for(const asset of s.assets)await tx.query(`INSERT INTO ${schema}.assets(legacy_uri,sha256,extension,byte_count) VALUES($1,$2,$3,$4)`,[asset.uri,asset.sha256,asset.uri.split('.').at(-1),asset.size]);
  for(const image of s.gallery)await tx.query(`INSERT INTO ${schema}.gallery(gallery_id,owner_shop,shared,legacy_uri,brand,model,color,edition,attrs) VALUES($1,$2,false,$3,$4,$5,$6,$7,$8::jsonb)`,[image.id,shop,image.url,image.brand||'',image.model||'',image.color||'',image.edition||'',JSON.stringify(omit(image,['id','url','brand','model','color','edition']))]);
  const sourceIds=new Set(s.sources.map(row=>row.sourceId));
  // 以批次导入配置和两套配件数组，保留原 SPU、SKU、货号、空 BOM 及行顺序。
  for(let offset=0;offset<s.configurations.length;offset+=250){
   const configs=[],parts=[],addons=[];
   for(const [index,raw] of s.configurations.slice(offset,offset+250).entries()){
    configs.push({id:raw.id,product:raw.productId,name:raw.name,sku:raw.skuId||'',spu:raw.spu||'',
     ordering:raw.workspaceOrder??(offset+index)*100,price:raw.price==null?null:Math.round(raw.price*100),
     fields:omit(raw,[...configKeys,...designKeys]),design:subset(raw,designKeys)});
    for(const [kind,key] of [['display','parts'],['actual','actualParts']])
     for(const [i,part] of (raw[key]??[]).entries())parts.push({id:raw.id,kind,pos:i+1,
      line:part.lineId||'sample-'+key+'-'+i,slot:part.slot,goodsid:part.goodsId||'',name:part.name||'',
      qty:part.qty??1,source:sourceIds.has(part.sourceId)?part.sourceId:null,
      attrs:{...omit(part,['lineId','slot','goodsId','name','qty','sourceId']),
       ...(part.sourceId&&!sourceIds.has(part.sourceId)?{unresolvedSampleSourceId:part.sourceId}:{})}});
    for(const [i,addon] of (raw.addons??[]).entries())addons.push({id:raw.id,pos:i+1,fields:omit(addon,['items']),items:addon.items??[]});
   }
   const configSpec='id text,product text,name text,sku text,spu text,ordering integer,price bigint,fields jsonb,design jsonb';
   await tx.query(`INSERT INTO ${schema}.products (shop_id,product_id)
     SELECT DISTINCT $2,product FROM jsonb_to_recordset($1::jsonb) AS c(${configSpec}) ON CONFLICT DO NOTHING`,[JSON.stringify(configs),shop]);
   await tx.query(`INSERT INTO ${schema}.configurations (configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
     SELECT id,$2,product,name,sku,spu,ordering,price,fields,design FROM jsonb_to_recordset($1::jsonb) AS c(${configSpec})`,[JSON.stringify(configs),shop]);
   await tx.query(`INSERT INTO ${schema}.parts (configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS p(id text,kind text,pos int,line text,slot text,goodsid text,name text,qty int,source text,attrs jsonb)`,[JSON.stringify(parts)]);
   await tx.query(`INSERT INTO ${schema}.addons (configuration_id,position,fields,items)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS a(id text,pos int,fields jsonb,items jsonb)`,[JSON.stringify(addons)]);
  }
  const manual=s.costs.filter(row=>row.nasManualTax===true);
  await tx.query(`INSERT INTO ${schema}.intel_cost_overrides(goodsid,document,version)
   SELECT row->>'goodsId',row||'{"nasTaxOverride":true}'::jsonb,1 FROM jsonb_array_elements($1::jsonb) row`,[JSON.stringify(manual)]);
  const digest=createHash('sha256').update(JSON.stringify(s.configurations)).digest('hex');
  await tx.query(`UPDATE ${schema}.bootstrap SET loaded_at=now() WHERE shop_id=$1`,[shop]);
  // 本机独立溯源记录，启动后不再覆盖已编辑样本。
  await tx.exec('CREATE TABLE IF NOT EXISTS public.real_sample_provenance(shop text PRIMARY KEY, digest text NOT NULL)');
  await tx.query('INSERT INTO public.real_sample_provenance VALUES($1,$2)',[shop,digest]);
 }
 });
}
