import {requireValue} from '../src/config.mjs';
import {projectGroups,companyStoreIds} from './cq360-test-contract.mjs';

// 隔离库存快照只复用样本货号，数量、仓库口径、成本和时间均由本服务生成。
export function mockInventory(samples,now) {
 const ids=new Set();
 for (const shop of Object.values(samples?.shops??{})) {
  const parts=shop.configurations.flatMap(config=>[...config.parts??[],...config.actualParts??[]]);
  for (const row of [...shop.costs,...shop.sources,...parts]) {
   if (typeof row.goodsId==='string'&&/^\d+$/.test(row.goodsId)) ids.add(row.goodsId);
  }
 }
 // 填充合成货号以实际跨过 1000 条分页边界。
 for (let index=0;index<1002;index++) ids.add(String(99001000+index));
 for (const id of ['000051','51','000052','000053']) ids.add(id);
 const compare=(a,b)=>a.length-b.length||a.localeCompare(b);
 const sorted=[...ids].sort(compare);
 const stamp=new Date(now()).toISOString(),stale=new Date(now()-48*3600_000).toISOString();
 const rows=sorted.map((goods_id,index)=>{
  const final=goods_id==='000051'?0:goods_id==='51'?17:goods_id==='000052'?3:goods_id==='000053'?null:index%17;
  return {goods_id,商品名称:'模拟货号 '+goods_id,商品编码:['000051','51'].includes(goods_id)?'DEMO-SAME':'SIM-'+goods_id,大分类:'其他配件',单价成本:goods_id==='000051'?0:(index+5)%500,总数量:(final??0)+2,可销数:goods_id==='000051'?2:final,
   最终可销:final,待入可销:final===null?null:final+2,同步时间:goods_id==='000052'?stale:stamp,
   通用成本:goods_id==='000051'?100:index%500,组价:goods_id==='000051'?0:index%3===0?null:10+index%500};
 });
 return (query,{groups,full,rights,shop,group,mode})=>{
  const ensure=(ok,code='INVALID_INVENTORY_REQUEST',status=400)=>requireValue(ok,code,status);
  const limit=Number(query.get('limit')),filter=query.get('goods_id');
  ensure(query.size===(filter?3:2)&&query.get('order')==='goods_id'&&Number.isSafeInteger(limit)&&limit>0&&limit<=1000&&
   (!filter||/^(?:gt|eq)\.\d{1,20}$/.test(filter)));
  const [operator,key]=filter?.split('.')??[];
  ensure(rights.includes('read'),'FORBIDDEN',403);
  const allowed=[...projectGroups].filter(([id])=>full||groups.includes(id));
  ensure(!group||allowed.some(([,record])=>record.name===group),'INVENTORY_GROUP_FORBIDDEN',403);
  if (mode==='timeout') ensure(false,'REQUEST_TIMEOUT',504);
  // 公司库存视图每个 goods_id 一行。包内模拟为公司库快照，店铺只用于校验工作台访问权。
  const canSeeCosts=rights.includes('cost');
  const applicable=group?allowed.filter(([,record])=>record.name===group):allowed;
  const pricesGroup=applicable.some(([,record])=>record.stores.includes(companyStoreIds.intel));
  const candidates=mode==='empty'?[]:rows.filter(row=>!key||(operator==='gt'?compare(row.goods_id,key)>0:row.goods_id===key));
  const source=mode==='partial'&&operator==='gt'?[]:candidates.slice(0,limit);
  const page=source.map(({通用成本,组价,...row})=>({
   ...row,商品名称:rights.includes('edit')&&mode!=='no-name'?row.商品名称:null,
   单价成本:canSeeCosts?row.单价成本:null,核算成本:canSeeCosts?((pricesGroup?组价:null)??通用成本):null,
  }));
  const range=page.length?`0-${page.length-1}/${candidates.length}`:`*/${candidates.length}`;
  console.error('cq360 mock inventory page',shop,operator??'first',page.length,group??'default');
  return {page,range,revision:mode==='drift'&&operator==='gt'?'refreshed':stamp};
 };
}
