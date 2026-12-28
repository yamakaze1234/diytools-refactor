import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {detailMaps} from '../src/detail-maps.mjs';
import {scopedDatabase,liveScopes} from '../src/shop-scope.mjs';
// 仅供归属测试装配空白迁移，不初始化试用数据。
export async function prepareTrial(db){
 if(!(db instanceof PGlite))throw Error('统一试用仅允许本机合成库');
 for(const file of ['027-quotation-identity-invalidation','028-cross-shop-cost-sync','029-manual-tax-protection',
  '030-incoming-stock','031-erp-category','033-source-default-tax-and-erp-name','035-source-shared-global-tax',
  '042-detail-maps','043-cost-sync-perf-and-parts-index','044-actor-directory-and-config-change-log']){
  await db.exec(await readFile(new URL('../sql/'+file+'.sql',import.meta.url),'utf8'));
 }
}

// 隔离管道已使用本机 PGlite 的串行事务，直接复用 042 查询/写入规则，不切换到外部服务。
export async function trialMap(db,shopId,id,map,expected=null,mode,review,preset=false){
 const scoped=scopedDatabase(db,shopId);
 const store={shopId,workspaceWritable:true,catalog:{bind:async()=>{}},tx:(_,use)=>use(scoped)};
 // 该名单仅存在于隔离管道，正式 HTTP 不加载此文件。
 const member={uid:'fixture_existing01',workspaceId:'workbench-main',name:'合成验收'};
 const policy={enabled:true,reviewers:[{...member,shop:'intel'}]};
 if(map)await scoped.query('SELECT pg_advisory_xact_lock(814518,$1::integer)',[liveScopes[shopId].writeLock]);
 const row=await detailMaps(store,member,shopId,[null,id,preset?'/preset':null,mode],map?'PUT':'GET',
  new URLSearchParams({shop_id:shopId}),()=>({body:map,expected_version:expected,record_version:'trial-v1',source_kind:'manual_ui',review}),policy);
 return row;
}

// 试用管道检查同店有效占用和未核清的保留键；不得退回空的旧公共表。
export async function trialSpuTaken(db,shop,id,spu){
 const result=await scopedDatabase(db,shop).query(`SELECT 1 FROM intel_live.detail_maps
  WHERE shop_id=$1 AND internal_id<>$2 AND (external_id=$3 OR spu=$3 OR split_part(external_id,':',2)=$3) LIMIT 1`,[shop,id,spu]);
 return result.rows.length>0;
}
