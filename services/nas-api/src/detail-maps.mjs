import {checkOperator,reviewTransfer} from './detail-transfer.mjs';
import {Fault,requireValue} from './config.mjs';

// 路由只在已有运营权限检查之后匹配，禁止默认选店。
export const detailRoute=/^\/api\/v1\/operations\/workspace\/detail-maps(?:\/([A-Za-z0-9_-]{1,128})(?:(\/preset)|\/(inspect|approve|takeover))?)?$/;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const unavailable=()=>new Fault('NAS_DETAIL_MAPS_NOT_INSTALLED',503);
const meta='shop_id,internal_id,version::text,updated_by_uid,updated_by_name,updated_at,created_at';
const fields='external_id,spu,record_version,detail_count,start_pos,counts,source_kind';

function imageKey(row){
 requireValue(typeof row?.url==='string');
 let u;
 try{u=new URL(row.url.startsWith('//')?'https:'+row.url:row.url);}catch{throw new Fault('INVALID_REQUEST');}
 requireValue(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&u.pathname!=='/');
 let {hostname:host,pathname:path}=u;
 if(/(^|\.)ecombdimg\.com$/.test(host)){
  path=path.replace(/^\/obj\/ecom-shop-material\//,'/ecom-shop-material/');
  if(path.startsWith('/ecom-shop-material/')){
   path=path.replace(/~tplv-[^/]+$/,'');
   if(/^p\d+-aio\.ecombdimg\.com$/.test(host))host='ecombdimg.com';
  }
 }
 return 'https://'+host+path;
}

function projection(body,version,source){
 const {productId,detail,counts,start=0,spu=''}=body;
 requireValue(body.schema==='doudian.detail-map.v1'&&typeof productId==='string'&&/^\d{1,40}$/.test(productId)&&
  (!body.doudianProductId||body.doudianProductId===productId)&&typeof spu==='string'&&
  typeof body.confirmedAt==='string'&&body.confirmedAt.trim()&&typeof version==='string'&&version.trim()&&
  Array.isArray(detail)&&detail.length&&Number.isSafeInteger(start)&&start>=0&&start<=detail.length&&
  Array.isArray(counts)&&counts.length===2&&counts.every(Number.isSafeInteger)&&counts[0]>0&&counts[1]>=0&&
  ['script_bridge','manual_ui','local_import','auto_realign','replace_commit'].includes(source));
 const keys=detail.map(imageKey);
 // 手工绑定允许非连续图序，优先使用实际配置图边界。
 const positions=detail.flatMap((r,i)=>['v1','v2'].includes(r.role)?[i]:[]);
 const first=positions.at(0)??start-1,last=positions.at(-1)??first+counts[0]+counts[1]+Number(counts[1]>0)-1;
 requireValue(first>=0&&last<keys.length);
 const anchors={headBeforeStart:keys[first-1]??null,firstConfig:keys[first],lastConfig:keys[last],tailAfterEnd:keys[last+1]??null};
 return {external_id:productId,spu,record_version:version,detail_count:keys.length,start_pos:start,
  counts:JSON.stringify(counts),image_keys:JSON.stringify(keys),anchor_keys:JSON.stringify(anchors),source_kind:source};
}

// 与删整链、单套归档、定位 PUT 共用同店事务锁。无成员、仅草稿、部分归档或冻结都不能证明已归档。
// 只识别可信编辑链接的精确商品号，畸形、重复或冲突编号一律不接管。
function urlId(raw){
 if(!raw)return '';
 try{
  const url=new URL(raw),ids=url.searchParams.getAll('product_id');
  return url.origin==='https://fxg.jinritemai.com'&&ids.length===1&&/^\d+$/.test(ids[0])?ids[0]:null;
 }catch{return null;}
}
const released=row=>row.external_id.startsWith('archived:');
const original=row=>released(row)?row.external_id.split(':')[1]:row.external_id;
async function ownership(db,shop,ids){
 if(!ids.length)return new Map();
 const {rows:[{ready}]}=await db.query("SELECT to_regclass('intel_live.sales_link_freezes') IS NOT NULL AS ready");
 // 待换图只冻结销售快照，仍可维护在用定位。旧冻结表缺少类型时从严按草稿处理。
 const {rows}=await db.query(`SELECT wanted.id AS product_id,
  count(c.configuration_id) AS total,count(c.configuration_id) FILTER(WHERE archived_at IS NULL) AS live,
  bool_or(coalesce(fields->>'productDraft','false')<>'false' OR coalesce(fields->>'emptyLinkDraft','false')<>'false')
   FILTER(WHERE archived_at IS NULL) AS draft,
  min(nullif(trim(fields->>'product'),'')) FILTER(WHERE archived_at IS NULL) AS name,
  ${ready?"(SELECT coalesce(to_jsonb(f)->>'freeze_kind','draft_link') FROM intel_live.sales_link_freezes f WHERE f.shop_id=$1 AND f.product_id=wanted.id)":"'unknown'"} AS freeze
  FROM (SELECT DISTINCT unnest($2::text[]) AS id) wanted LEFT JOIN intel_live.configurations c
   ON c.shop_id=$1 AND c.product_id=wanted.id GROUP BY wanted.id`,[shop,ids]);
 return new Map(rows.map(r=>[r.product_id,{...r,
  archived:Number(r.total)>0&&Number(r.live)===0&&!r.freeze,
  purged:Number(r.total)===0&&!r.freeze,
  uncertain:Number(r.live)===0||r.draft||Boolean(r.freeze&&r.freeze!=='pending_image')}]));
}

// 042 的唯一键保留原编号及旧链接，正文、前一快照和预设不动；归档后即使恢复配置也不恢复占用。
export async function releaseArchivedMap(db,shop,id){
 const {rows:[{ready}]}=await db.query("SELECT to_regclass('intel_live.detail_maps') IS NOT NULL AS ready");
 if(!ready)return;
 const {rows:[row]}=await db.query('SELECT external_id,version::text,body FROM intel_live.detail_maps WHERE shop_id=$1 AND internal_id=$2 FOR UPDATE',[shop,id]);
 if(!row||released(row)||!(await ownership(db,shop,[id])).get(id)?.archived)return;
 requireValue(row.body.productId===row.external_id&&row.body.workbenchProductId===id&&row.body.shopId===shop,'EXTERNAL_ID_MISMATCH',409);
 const result=await db.query(`UPDATE intel_live.detail_maps SET external_id='archived:'||external_id||':'||internal_id,
  version=version+1,updated_at=now() WHERE shop_id=$1 AND internal_id=$2 AND version=$3 RETURNING internal_id`,[shop,id,row.version]);
 requireValue(result.rows.length===1,'VERSION_CONFLICT',409);
}

function conflict(row,state,pending=false){
 throw new Fault('EXTERNAL_ID_CONFLICT',409,{internal_id:row.internal_id,product_name:state?.name||'',pending_review:pending});
}

// 在店铺写锁内逐位验证，不用客户端声称的已选范围填补缺口。旧双段只允许一个固定间隔。
export function transferRange(body,targets){
 const {start,counts:[a,b],detail,layoutBands}=body;
 const legacy=layoutBands===undefined;
 const bands=legacy?(b?[{count:a,gapAfter:1},{count:b,gapAfter:0}]:[{count:a,gapAfter:0}]):layoutBands;
 const reject=()=>{throw new Fault('DETAIL_REVIEW_CHANGED',409);};
 if(!Array.isArray(bands)||!bands.length||!start||a+b!==targets.length||(!legacy&&b)||
    (body.skippedConfigIds!==undefined&&(!Array.isArray(body.skippedConfigIds)||body.skippedConfigIds.length)))reject();
 // 旧记录可缺少辅助映射；若提供，必须与实际配置及图位一致，防止回读时出现不同归属。
 for(const field of ['bindingConfigs','mappedConfigs']){
  const list=body[field];
  if(list===undefined)continue;
  if(!Array.isArray(list)||list.length!==targets.length||list.some((c,i)=>{
   const target=targets[i];
   return c?.id!==target.configuration_id||(c.skuId!=null&&c.skuId!==target.sku)||
    (field==='mappedConfigs'&&(c.number!==i+1||detail[c.position-1]?.number!==i+1));
  }))reject();
 }
 const gaps=[];
 let offset=start-1,index=0;
 for(const [i,part] of bands.entries()){
  const {count,gapAfter=0}=part||{};
  if(!Number.isSafeInteger(count)||count<=0||!Number.isSafeInteger(gapAfter)||gapAfter<0||
    (i===bands.length-1&&gapAfter)||offset+count+gapAfter>detail.length)reject();
  for(let k=0;k<count;k++){
   const row=detail[offset++],target=targets[index++];
   if(!target||row.role!==(legacy&&i?'v2':'v1')||row.number!==index||row.configId!==target.configuration_id||
      (row.skuId!=null&&row.skuId!==target.sku))reject();
  }
  for(let k=0;k<gapAfter;k++){
   if(detail[offset].role!=='gap')reject();
   gaps.push(++offset);
  }
 }
 if(index!==targets.length||detail.some((row,i)=>row.position!==i+1||row.pending||
   ((i<start-1||i>=offset||row.role==='gap')&&
    (row.role!==(i<start-1||i>=offset?'original':'gap')||row.configId!=null||row.number!=null||row.skuId!=null))))reject();
 return {start,end:offset,gaps,count:index};
}

// 普通保存、脚本和导入不消费确认。只有独立接管入口核清旧归属与新选区后才能写入。
async function checkOwner(db,shop,id,current,values,body,mode,member,input){
 const {rows:targets}=await db.query(`SELECT configuration_id,sku,spu,version::text,fields->>'productUrl' AS url
  FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL
  ORDER BY workspace_order,configuration_id FOR UPDATE`,[shop,id]);
 const keys=[...new Set([values.external_id,values.spu,...targets.flatMap(t=>[t.spu,urlId(t.url)])].filter(Boolean))];
 const {rows:matches}=await db.query(`SELECT internal_id,external_id,version::text,spu,body FROM intel_live.detail_maps
  WHERE shop_id=$1 AND (internal_id=$2 OR external_id=ANY($3::text[]) OR spu=ANY($3::text[]) OR
    split_part(external_id,':',2)=ANY($3::text[])) FOR UPDATE`,[shop,id,keys]);
 const states=await ownership(db,shop,[id,...matches.map(r=>r.internal_id)]);
 const state=states.get(id),historic=r=>released(r)||states.get(r.internal_id)?.archived;
 const owner=matches.find(r=>r.internal_id!==id&&!historic(r)&&r.external_id===values.external_id);
 if(owner)conflict(owner,states.get(owner.internal_id));
 if(current&&historic(current)||state?.archived)conflict({internal_id:id},state,true);
 const history=matches.filter(historic);
 if(!state||state.uncertain)
  conflict({internal_id:id},state,true);
 if(!history.length||current?.external_id===values.external_id){
  requireValue(!mode,'DETAIL_REVIEW_CHANGED',409);
  return;
 }
 const prior=history[0],old=states.get(prior.internal_id);
 // 只有本店写锁下已释放的保留键才能在旧套物理清理后作为归档证据，普通缺行仍待核。
 const purgedRelease=old?.purged&&prior.external_id==='archived:'+values.external_id+':'+prior.internal_id;
 if(!mode||history.length!==1||current||!(old?.archived||purgedRelease)||!state||state.uncertain||!targets.length||
   original(prior)!==values.external_id||prior.body.productId!==values.external_id||
   prior.body.workbenchProductId!==prior.internal_id||prior.body.shopId!==shop)conflict(prior,old,true);
 const slots=body.detail.filter(r=>['v1','v2'].includes(r.role));
 const others=await db.query(`SELECT 1 FROM intel_live.configurations WHERE shop_id=$1 AND product_id<>$2
  AND archived_at IS NULL AND (spu=ANY($3::text[]) OR position($4 in fields->>'productUrl')>0) LIMIT 1`,[shop,id,keys,values.external_id]);
 if(!Array.isArray(body.skus)||(!targets.some(t=>t.url)&&values.external_id!==values.spu&&prior.spu!==values.spu)||others.rows.length||matches.length!==1||targets.length!==slots.length||body.skus?.length!==slots.length||
   new Set(targets.map(t=>t.sku)).size!==targets.length||targets.some((t,i)=>!t.sku||!t.spu||t.spu!==values.spu||
    !body.skus.some(s=>s?.skuId===t.sku)||slots[i].number!==i+1||slots[i].configId!==t.configuration_id||
    t.url&&urlId(t.url)!==values.external_id))conflict(prior,old,true);
 const range=transferRange(body,targets);
 requireValue(
  (!body.actualSpu||body.actualSpu===values.spu)&&
  !body.associationConflict&&!body.simulated&&!body.pending&&
  // 新版预检尚未人工确认，仅预检允许 false，批准和写入必须已经确认。
  (body.reviewedDifferences===true||mode==='inspect'&&input.review?.method==='manual_v1'&&body.reviewedDifferences===false),'DETAIL_REVIEW_CHANGED',409);
 const result=await reviewTransfer(db,member,shop,id,mode,input,prior,targets,purgedRelease,range);
 if(mode!=='takeover')return result;
 await releaseArchivedMap(db,shop,prior.internal_id);
}

export async function detailMaps(store,member,shop,match,method,params,readBody){
 const [,id,preset,mode]=match,write=method==='PUT',full=params.get('view')==='full';
 requireValue(method==='GET'||(write&&id),'METHOD_NOT_ALLOWED',405);
 requireValue(params.has('shop_id')&&shop===store.shopId&&[...params.keys()].every(k=>
  params.getAll(k).length===1&&(k==='shop_id'||(!id&&k==='view'&&['summary','full'].includes(params.get(k))))));
 requireValue(!write||store.workspaceWritable,'WRITES_DISABLED',405);
 requireValue(!mode||write,'METHOD_NOT_ALLOWED',405);
 const input=write?await readBody():null;
 return store.tx(write,async db=>{
  const query=async(sql,args)=>(await db.query(sql,args)).rows;
  const [schema]=await query("SELECT to_regclass('intel_live.detail_maps') IS NOT NULL AND to_regclass('intel_live.detail_map_presets') IS NOT NULL AS ready");
  if(!schema.ready)throw unavailable();
  await store.catalog.bind(db,member);
  if(mode){
   await checkOperator(db,member,shop);
   requireValue(input?.source_kind==='manual_ui'&&input.expected_version===null,'DETAIL_REVIEW_REQUIRED',409);
  }
  const table=preset?'intel_live.detail_map_presets':'intel_live.detail_maps';
  if(!id){
   const all=await query(`SELECT ${meta},${fields}${full?',body,image_keys,anchor_keys':''} FROM intel_live.detail_maps WHERE shop_id=$1 ORDER BY internal_id`,[shop]);
   const presets=full?await query(`SELECT ${meta},body FROM intel_live.detail_map_presets WHERE shop_id=$1 ORDER BY internal_id`,[shop]):undefined;
   // 读路径只做投影；旧版遗留的完整归档行也不参加脚本匹配。
   const states=await ownership(db,shop,all.map(r=>r.internal_id)),records=[],archived=[],uncertain=[];
   for(const row of all){
    const state=states.get(row.internal_id);
    if(released(row)||state?.archived){
     if(full)archived.push({...row,external_id:original(row),reason:'link_archived',released:released(row)});
    }else{
     records.push(row);
     if(!state||state.uncertain)uncertain.push(row.internal_id);
    }
   }
   if(full){
    // 工作台索引过滤了草稿。无有效定位时，仍需告知桥接层同号候选是否处于争议状态。
    const live=await query(`SELECT product_id,spu,fields->>'productUrl' AS url FROM intel_live.configurations
     WHERE shop_id=$1 AND archived_at IS NULL`,[shop]);
    const status=await ownership(db,shop,[...new Set(live.map(c=>c.product_id))]);
    for(const c of live)if(status.get(c.product_id)?.uncertain)
     uncertain.push({id:c.product_id,spu:c.spu,external:urlId(c.url)});
   }
   return {records,presets,...(full?{archived,uncertain}:{})};
  }
  const where=' WHERE shop_id=$1 AND internal_id=$2';
  const [current]=await query(`SELECT *,version::text AS version FROM ${table}${where}`,[shop,id]);
  if(!write){
   if(current&&!preset&&(released(current)||(await ownership(db,shop,[id])).get(id)?.archived))return null;
   return current??null;
  }
  requireValue(object(input)&&object(input.body));
  const {expected_version:expected,body}=input;
  requireValue(expected===null||Number.isSafeInteger(expected)&&expected>=0||typeof expected==='string'&&/^\d{1,19}$/.test(expected));
  if(current?expected===null||BigInt(expected)!==BigInt(current.version):expected!==null)
   throw new Fault('VERSION_CONFLICT',409,{current:current?{version:current.version,updated_by_name:current.updated_by_name,updated_at:current.updated_at}:null});
  requireValue((preset&&body.shopId===undefined||body.shopId===shop)&&(preset&&body.workbenchProductId===undefined||body.workbenchProductId===id));
  const values={updated_by_uid:member.uid,updated_by_name:member.name||'',body:JSON.stringify(body)};
  if(!preset){
   Object.assign(values,projection(body,input.record_version,input.source_kind??'manual_ui'));
   const review=await checkOwner(db,shop,id,current,values,body,mode,member,input);
   if(review)return review;
   requireValue(!current||current.external_id===values.external_id,'EXTERNAL_ID_MISMATCH',409);
  }
  // 列名只来自上方固定投影，同店事务锁内完成比较与写入，快照只保留一代。
  const names=Object.keys(values),args=names.map((_,i)=>'$'+(i+3));
  const sql=current?`UPDATE ${table} SET version=version+1,updated_at=now(),${preset?'':'previous_snapshot=body,'}${names.map((k,i)=>k+'='+args[i])}${where}`:
   `INSERT INTO ${table}(shop_id,internal_id,${names}) VALUES($1,$2,${args})`;
  return (await query(sql+' RETURNING *,version::text AS version',[shop,id,...Object.values(values)]))[0];
 });
}
