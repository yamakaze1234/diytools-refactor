import {isDeepStrictEqual} from 'node:util';
// 仅在本机验收服务中装配。正式库没有此表，也不增加网页可访问的读写端点。
import {createInterface} from 'node:readline';
import {PGlite} from '@electric-sql/pglite';
import {editorLink,products,validate,validatePreset,requiresReview,ownerOf} from '../../../apps/desktop/public/workbench/detail-map-model.js';
import {computeRecordVersion} from '../../../apps/desktop/public/workbench/detail-replace-model.js';
import {shops} from '../../../apps/desktop/public/workbench/shops.js';

const blank=value=>value==null||typeof value==='string'&&!value.trim();
const digits=value=>typeof value==='string'&&value.length>=1&&value.length<=40&&!/[^0-9]/.test(value);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// 只通过注入的管道收发，默认仍由验收主进程独占；测试使用内存流。
export async function attach({db,underRole,relations=[],input=process.stdin,output=process.stdout,trial=null}){
 if(!(db instanceof PGlite))throw Error('定位仅限 PGlite');
 await underRole(()=>db.exec(`CREATE TABLE IF NOT EXISTS public.detail_maps(
  shop_id text NOT NULL,internal_id text NOT NULL,external_id text NOT NULL,body text NOT NULL,
  PRIMARY KEY(shop_id,internal_id),UNIQUE(shop_id,external_id));
  CREATE TABLE IF NOT EXISTS public.detail_map_presets(
   shop_id text NOT NULL,internal_id text NOT NULL,body text NOT NULL,PRIMARY KEY(shop_id,internal_id))`));
 async function execute({action,shopId,workbenchProductId:key,map,preset,backfillSpu,includeBackfill,expectedRecordVersion,review}){
  const shop=shops.find(x=>x.id===shopId);
  if(!shop||typeof key!=='string'||!key.trim()||key.length>=256)throw Error('店铺或工作台链接无效');
  if(action==='relations')return relations.filter(r=>r.shopId===shopId);
  const read=async()=>trial?(await trial.trialMap(db,shopId,key))?.body??null:JSON.parse((await db.query('SELECT body FROM public.detail_maps WHERE shop_id=$1 AND internal_id=$2',[shopId,key])).rows[0]?.body??'null');
  if(action==='read')return read();
  const mode=trial&&['transfer-inspect','transfer-approve','transfer-takeover'].includes(action)?action.slice(9):null;
  if(!mode&&!['save','read-preset','save-preset'].includes(action))throw Error('未知操作');
  // 定位和工作台字段共用一个提交。整个事务在工作台服务的同一条队列中执行。
  await db.exec('BEGIN');
  try{
   const result=mode?await trial.trialMap(db,shopId,key,map,null,mode,review):action==='save'?await save():await presetAction();
   await db.exec('COMMIT');
   return mode==='takeover'?result.body:result;
  }catch(error){
   await db.exec('ROLLBACK');
   throw error;
  }
  async function currentRows(linkOnly,lock){
   // 读取与工作台主索引相同的配置名称、简称和原始顺序。
   return (await db.query(`SELECT configuration_id AS id,shop_id AS "shopId",product_id AS "productId",
     name,sku AS "skuId",spu,fields->>'productUrl' AS "productUrl",fields->>'product' AS product,
     fields->>'version' AS version,fields->>'shortName' AS "shortName",
     fields->'productDraft' AS "productDraft",fields->'emptyLinkDraft' AS "emptyLinkDraft"
     FROM ${shopId}_live.configurations WHERE shop_id=$1 AND archived_at IS NULL
      ${linkOnly?'AND product_id=$2':''} ORDER BY workspace_order,configuration_id ${lock?'FOR UPDATE':''}`,
    linkOnly?[shopId,key]:[shopId])).rows;
  }
  async function presetAction(){
   // 预设只对当前店铺的有效链接开放，只写预设表。
   const saving=action==='save-preset';
   const item=products(await currentRows(true,saving),shop)[0];
   if(!item)throw Error('当前商品已归档或不存在');
   if(trial){
    const current=await trial.trialMap(db,shopId,key,null,null,null,null,true);
    const row=saving?await trial.trialMap(db,shopId,key,validatePreset(item,preset),current?.version??null,null,null,true):current;
    return row?validatePreset(item,row.body):null;
   }
   if(saving){
    const data=validatePreset(item,preset);
    await db.query(`INSERT INTO public.detail_map_presets(shop_id,internal_id,body) VALUES($1,$2,$3)
     ON CONFLICT(shop_id,internal_id) DO UPDATE SET body=excluded.body`,[shopId,key,JSON.stringify(data)]);
   }
   const {rows}=await db.query('SELECT body FROM public.detail_map_presets WHERE shop_id=$1 AND internal_id=$2',[shopId,key]);
   return rows.length?validatePreset(item,JSON.parse(rows[0].body)):null;
  }
  async function save(){
   const savedRow=trial?await trial.trialMap(db,shopId,key):(await db.query('SELECT body FROM public.detail_maps WHERE shop_id=$1 AND internal_id=$2 FOR UPDATE',[shopId,key])).rows[0];
   const saved=trial?savedRow?.body??null:JSON.parse(savedRow?.body??'null');
   if(typeof expectedRecordVersion==='string'&&expectedRecordVersion.trim()){
    const currentVersion=saved?computeRecordVersion(saved):'';
    if(!currentVersion||currentVersion!==expectedRecordVersion.trim()){
     throw Error('本地定位记录已变化，已取消覆盖，请重新核对定位');
    }
   }else if(expectedRecordVersion!==undefined&&expectedRecordVersion!==null&&expectedRecordVersion!==''){
    throw Error('本地定位记录已变化，已取消覆盖，请重新核对定位');
   }
   const table=`${shopId}_live.configurations`;
   // 锁定当前店铺活动行，保留空位、混合值及同店其他链接的冲突证据。
   const rows=await currentRows(false,true);
   const active=rows.filter(r=>r.productId===key);
   const items=products(rows,shop,relations),item=items.find(x=>x.workbenchProductId===key);
   if(!item)throw Error('当前商品已归档或不存在');
   // 兼容旧快照的原始识别字段。补空回执只在管道响应中传递。
   const supplied={...map};
   delete supplied.backfill;
   const data=validate(item,supplied,saved);
   if(!data.spu)throw Error('请填入纯数字 SPU');
   // 确认门槛基于库内的完整旧图集，不能用请求携带的预览或单张首图代替。
   // 若保存前工作台刚填入 SPU，只接受原预览的空值差异，其余校验仍按当前库值执行。
   const spuAlreadySet=active.some(r=>!blank(r.spu));
   const confirmedEmptySpu=includeBackfill===true&&backfillSpu===true&&map.actualSpu===''&&spuAlreadySet&&
    equal(map.differences,validate({...item,spu:''},supplied,saved).differences);
   if(requiresReview(item,data,saved)&&(map.reviewedDifferences!==true||!equal(map.differences,data.differences)&&!confirmedEmptySpu))throw Error('请重新核对双方差异');
   if(trial)item.record=saved;
   if(ownerOf(items,item,data.productId))throw Error('抖店 ID 已被本店其他链接使用');
   if(!data.confirmedAt||data.workbenchProductId!==map.workbenchProductId||data.shopId!==map.shopId||
      data.doudianProductId!==map.doudianProductId)throw Error('请重新核验绑定与预览');
   try{
    if(trial)await trial.trialMap(db,shopId,key,data,savedRow?.version??null);
    else await db.query(`INSERT INTO public.detail_maps VALUES($1,$2,$3,$4)
     ON CONFLICT(shop_id,internal_id) DO UPDATE SET body=excluded.body WHERE detail_maps.external_id=excluded.external_id`,
     [shopId,key,data.productId,JSON.stringify(data)]);
   }catch(e){if(e.code==='23505')throw Error('同店抖店 ID 已绑定其他商品');throw e;}
   const stored=await read();
   // 042 使用 JSONB，读回时对象键顺序可改变；数组顺序和所有落库值仍须完全一致。
   if(!(trial?isDeepStrictEqual(stored,JSON.parse(JSON.stringify(data))):equal(stored,data)))throw Error('测试库回读不一致');
   const backfill={urlUpdated:false,spuUpdated:false,urlSkipped:null,spuSkipped:null};
   if(data.simulated){
    backfill.urlSkipped=backfill.spuSkipped='simulated';
   }else{
    if(!digits(data.productId))throw Error('抖店商品 ID 无效');
    backfill.urlSkipped=active.some(r=>!blank(r.productUrl))?'already-set':null;
    if(backfillSpu!==true)backfill.spuSkipped='not-selected';
    else if(map.reviewedDifferences!==true)backfill.spuSkipped='not-confirmed';
    else if(spuAlreadySet)backfill.spuSkipped='already-set';
    else if(!digits(map.spu)||data.spu!==map.spu)backfill.spuSkipped='invalid-spu';
    else if(ownerOf(items,item,data.spu)||rows.some(r=>r.productId!==key&&
     [r.spu?.trim(),editorLink(r.productUrl).id].includes(data.spu))||
     (trial?await trial.trialSpuTaken(db,shopId,key,data.spu):
      (await db.query('SELECT 1 FROM public.detail_maps WHERE shop_id=$1 AND internal_id<>$2 AND external_id=$3',
       [shopId,key,data.spu])).rows.length))backfill.spuSkipped='conflict';
   }
   const url=backfill.urlSkipped===null?'https://fxg.jinritemai.com/ffa/g/create?product_id='+data.productId:null;
   const spu=backfill.spuSkipped===null?data.spu:null;
   if(url!==null||spu!==null){
    // 只改锁定行的目标列并推进工作台版本，防止旧快照保存覆盖本次补空。
    const args=[shopId,key];
    const changed=await db.query(`UPDATE ${table} SET
     fields=CASE WHEN $3::text IS NULL THEN fields ELSE jsonb_set(fields,'{productUrl}',to_jsonb($3::text)) END,
     spu=COALESCE($4::text,spu),version=version+1
     WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL`,[...args,url,spu]);
    const {rows:verified}=await db.query(`SELECT configuration_id AS id,spu,fields->>'productUrl' AS "productUrl"
     FROM ${table} WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL`,args);
    const byId=new Map(verified.map(row=>[row.id,row]));
    if(changed.affectedRows!==active.length||verified.length!==active.length||active.some(row=>{
     const after=byId.get(row.id);
     return !after||after.spu!==(spu??row.spu)||after.productUrl!==(url??row.productUrl);
    }))throw Error('工作台补空回读不一致');
    backfill.urlUpdated=url!==null;
    backfill.spuUpdated=spu!==null;
   }
   // 老调用仍直接收到 stored。显式请求时附回执，read 始终只返回存储的 map。
   return includeBackfill===true?{stored,backfill}:stored;
  }
 }
 const lines=createInterface({input,crlfDelay:Infinity});
 lines.on('line',line=>underRole(async()=>{
  try{const value=await execute(JSON.parse(line));output.write(JSON.stringify({ok:true,value})+'\n');}
  catch(e){output.write(JSON.stringify({ok:false,error:trial&&e.status?JSON.stringify({code:e.code,status:e.status,details:e.details}):e.code?'测试库操作失败':e.message})+'\n');}
 }));
}
