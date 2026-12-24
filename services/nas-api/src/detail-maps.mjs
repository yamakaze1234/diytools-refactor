import {Fault,requireValue} from './config.mjs';

// 路由只在已有运营权限检查之后匹配，禁止默认选店。
export const detailRoute=/^\/api\/v1\/operations\/workspace\/detail-maps(?:\/([A-Za-z0-9_-]{1,128})(\/preset)?)?$/;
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

export async function detailMaps(store,member,shop,match,method,params,readBody){
 const [,id,preset]=match,write=method==='PUT',full=params.get('view')==='full';
 requireValue(method==='GET'||(write&&id),'METHOD_NOT_ALLOWED',405);
 requireValue(params.has('shop_id')&&shop===store.shopId&&[...params.keys()].every(k=>
  params.getAll(k).length===1&&(k==='shop_id'||(!id&&k==='view'&&['summary','full'].includes(params.get(k))))));
 requireValue(!write||store.workspaceWritable,'WRITES_DISABLED',405);
 const input=write?await readBody():null;
 return store.tx(write,async db=>{
  const query=async(sql,args)=>(await db.query(sql,args)).rows;
  const [schema]=await query("SELECT to_regclass('intel_live.detail_maps') IS NOT NULL AND to_regclass('intel_live.detail_map_presets') IS NOT NULL AS ready");
  if(!schema.ready)throw unavailable();
  await store.catalog.bind(db,member);
  const table=preset?'intel_live.detail_map_presets':'intel_live.detail_maps';
  if(!id){
   const records=await query(`SELECT ${meta},${fields}${full?',body,image_keys,anchor_keys':''} FROM intel_live.detail_maps WHERE shop_id=$1 ORDER BY internal_id`,[shop]);
   const presets=full?await query(`SELECT ${meta},body FROM intel_live.detail_map_presets WHERE shop_id=$1 ORDER BY internal_id`,[shop]):undefined;
   return {records,presets};
  }
  const where=' WHERE shop_id=$1 AND internal_id=$2';
  const [current]=await query(`SELECT *,version::text AS version FROM ${table}${where}`,[shop,id]);
  if(!write)return current??null;
  requireValue(object(input)&&object(input.body));
  const {expected_version:expected,body}=input;
  requireValue(expected===null||Number.isSafeInteger(expected)&&expected>=0||typeof expected==='string'&&/^\d{1,19}$/.test(expected));
  if(current?expected===null||BigInt(expected)!==BigInt(current.version):expected!==null)
   throw new Fault('VERSION_CONFLICT',409,{current:current?{version:current.version,updated_by_name:current.updated_by_name,updated_at:current.updated_at}:null});
  requireValue((preset&&body.shopId===undefined||body.shopId===shop)&&(preset&&body.workbenchProductId===undefined||body.workbenchProductId===id));
  const values={updated_by_uid:member.uid,updated_by_name:member.name||'',body:JSON.stringify(body)};
  if(!preset){
   Object.assign(values,projection(body,input.record_version,input.source_kind??'manual_ui'));
   const [owner]=await query('SELECT internal_id FROM intel_live.detail_maps WHERE shop_id=$1 AND external_id=$2 AND internal_id<>$3',[shop,values.external_id,id]);
   if(owner)throw new Fault('EXTERNAL_ID_CONFLICT',409,{internal_id:owner.internal_id});
   requireValue(!current||current.external_id===values.external_id,'EXTERNAL_ID_MISMATCH',409);
  }
  // 列名只来自上方固定投影，同店事务锁内完成比较与写入，快照只保留一代。
  const names=Object.keys(values),args=names.map((_,i)=>'$'+(i+3));
  const sql=current?`UPDATE ${table} SET version=version+1,updated_at=now(),${preset?'':'previous_snapshot=body,'}${names.map((k,i)=>k+'='+args[i])}${where}`:
   `INSERT INTO ${table}(shop_id,internal_id,${names}) VALUES($1,$2,${args})`;
  return (await query(sql+' RETURNING *,version::text AS version',[shop,id,...Object.values(values)]))[0];
 });
}
