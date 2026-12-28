import {createHash,randomUUID} from 'node:crypto';
import {Fault,requireValue} from './config.mjs';

const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const changed=()=>new Fault('DETAIL_REVIEW_CHANGED',409);

// 服务端逐店名单与当前运营权取交集，不使用客户端传入的身份、姓名或“空锁”结论。
export async function checkReviewer(db,member,shop,policy){
 const {workspaceId,uid}=member;
 requireValue(policy?.enabled===true&&workspaceId&&uid&&policy.reviewers?.some(r=>
  r.shop===shop&&r.workspaceId===workspaceId&&r.uid===uid),'FORBIDDEN',403);
 const {rows}=await db.query(`SELECT 1 FROM nas_business.members m JOIN nas_business.shop_roles r USING(workspace_id,uid)
  WHERE m.workspace_id=$1 AND m.uid=$2 AND m.enabled AND r.shop_id=$3 AND r.role='operations'`,[workspaceId,uid,shop]);
 requireValue(rows.length===1,'FORBIDDEN',403);
}

// 既有收据只允许本人查询和追加。独立动作与随机操作键隔离通用回执，核销采用签发时预留的唯一键。
export async function reviewTransfer(db,member,shop,id,mode,input,prior,targets,purgedRelease){
 const {body,review={}}=input;
 const {rows:former}=await db.query(`SELECT configuration_id,version::text,archived_at FROM intel_live.configurations
  WHERE shop_id=$1 AND product_id=$2 ORDER BY configuration_id FOR UPDATE`,[shop,prior.internal_id]);
 // 物理清理前后的确认不可互用，清理态仍绑定原旧定位版本和保留键。
 if((!former.length)!==Boolean(purgedRelease)||former.some(c=>!c.archived_at))throw changed();
 const oldState=purgedRelease?'released_purged':'archived';
 const scope={shop,external:body.productId,old:prior.internal_id,target:id,oldVersion:prior.version,expected:null,
  orderDigest:digest(targets),oldState,oldDigest:digest([oldState,prior.external_id,former]),selectionDigest:digest(body)};
 const fingerprint=digest(scope);
 if(mode==='inspect')return {...scope,fingerprint,count:targets.length};
 if(review?.fingerprint!==fingerprint)throw changed();
 const actor=[member.workspaceId,member.uid];
 async function append(key,action,extra){
  const result={detailTransfer:action,...scope,...extra};
  const {rows}=await db.query(`INSERT INTO intel_live.workspace_receipts(workspace_id,actor_uid,operation_id,shop_id,kind,request_sha256,result,created_at)
   VALUES($1,$2,$3,$4,'configurations',$5,$6,clock_timestamp()) RETURNING created_at`,[...actor,key,shop,fingerprint,JSON.stringify(result)]);
  await db.query(`INSERT INTO intel_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id)
   VALUES($1,$2,$3,1,$4,$5,NULL,1,$6)`,[...actor,key,id,action,randomUUID()]);
  return rows[0].created_at;
 }
 if(mode==='approve'){
  requireValue(review.allMachinesChecked===true&&review.noOutstanding===true&&review.oldClientsStopped===true,'DETAIL_REVIEW_REQUIRED',409);
  const grant=randomUUID();
  const at=await append(grant,'detail_transfer_approved',{consume:randomUUID(),allMachinesChecked:true,noOutstanding:true,oldClientsStopped:true});
  return {grant,fingerprint,expiresAt:new Date(+new Date(at)+300000).toISOString()};
 }
 if(mode!=='takeover'||!uuid.test(review.grant))throw changed();
 // 同一店写锁内再查签发者、内容摘要、服务端时钟和核销记录。先记账，后续失败整笔回滚。
 const {rows:[row]}=await db.query(`SELECT result FROM intel_live.workspace_receipts
  WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3 AND shop_id=$4 AND request_sha256=$5
  AND created_at<=clock_timestamp() AND created_at>clock_timestamp()-interval '5 minutes'`,
  [...actor,review.grant,shop,fingerprint]);
 const receipt=row?.result;
 if(receipt?.detailTransfer!=='detail_transfer_approved'||!uuid.test(receipt.consume)||receipt.target!==id||
    receipt.old!==prior.internal_id||receipt.shop!==shop||receipt.external!==body.productId)throw changed();
 const used=await db.query('SELECT 1 FROM intel_live.workspace_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3',[...actor,receipt.consume]);
 if(used.rows.length)throw changed();
 await append(receipt.consume,'detail_transfer_consumed',{grant:review.grant});
}
