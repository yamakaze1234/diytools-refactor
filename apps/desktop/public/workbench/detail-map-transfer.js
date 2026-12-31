import {createReplaceStore} from './detail-replace-store.js';

// 接管前查本机全部历史和原生凭证，旧键、目标键、抖店编号任一命中都拦截。
// 本机无记录仅表示可以继续人工核对，不能替代其他电脑的检查。
export async function checkLocalTransfer(scope,invoke,store){
 const {shop,old,target,external}=scope;
 if(!shop||!old||!target||!external||(!store&&!globalThis.indexedDB))throw Error('无法核对本机任务，接管已暂停');
 const matches=row=>[old,target].includes(row?.workbenchProductId)||
  [row?.doudianProductId,row?.productId,row?.commitIntent?.doudianProductId].includes(external);
 const jobs=await (store??createReplaceStore(shop)).listJobs(shop);
 const disk=await invoke({action:'replace-read-intents',shopId:shop,strict:true});
 if(!Array.isArray(jobs)||!Array.isArray(disk?.intents))throw Error('读取本机任务或原生凭证失败，接管已暂停');
 const busy=jobs.some(job=>job.shopId===shop&&job.mode!=='sandbox-demo'&&job.links.some(l=>
  matches(l)&&(!['committed','manual_done','failed','blocked'].includes(l.status)||l.commitIntent&&l.status!=='committed'||
   l.status==='committed'&&l.skippedItems?.length)));
 if(busy||disk.intents.some(l=>!l||l.shopId!==shop||!l.workbenchProductId||!l.doudianProductId||matches(l)))
  throw Error('本机仍有未结换图或未核验提交凭证，请先在换图任务核对');
}

// 仅复核当前定位。其他设备的任务状态无法由本机确认，不要求操作人代为声明。
export function askTransfer(info,map,item,root=document.body){
 const dialog=document.createElement('dialog');
 dialog.id='dd-transfer';
 dialog.setAttribute('aria-labelledby','dd-transfer-title');
 const add=(tag,text,parent=dialog)=>{
  const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;
 };
 add('h2','更新详情图定位').id='dd-transfer-title';
 const list=add('dl','');
 for(const [label,value] of [['店铺',map.shop],['商品',item.name],['SPU',map.spu],['配置图',`第 ${map.start}–${info.end} 张，共 ${info.count} 套，间隔原图 ${info.gaps.length?info.gaps.join('、'):'无'}`]]){
  add('dt',label,list);add('dd',value,list);
 }
 add('p','请核对商品和图序。确认后，此链接将使用当前预览的定位。');
 const actions=add('footer','');
 const cancel=add('button','取消',actions),accept=add('button','确认并更新定位',actions);
 cancel.autofocus=true;accept.className='primary';
 cancel.onclick=()=>dialog.close();accept.onclick=()=>dialog.close('ok');
 root.append(dialog);
 return new Promise(resolve=>{
  dialog.onclose=()=>{dialog.remove();resolve(dialog.returnValue==='ok');};
  dialog.showModal();
 });
}

// 接管严格按声明的分段展开。不能用已选图之间的空洞反推间隔，也不接受自动纠正尾间隔。
export function transferSelection(item,map){
 const {counts,start,detail,layoutBands:bands,skus}=map;
 const fail=()=>{throw Error('配置图与分段、间隔或 SKU 不一致，请逐张核对，不可漏选或跳过配置');};
 if(!Array.isArray(detail)||!Number.isSafeInteger(start)||start<1||(map.skippedConfigIds!==undefined&&(!Array.isArray(map.skippedConfigIds)||map.skippedConfigIds.length))||
    !Array.isArray(counts)||counts.length!==2||!counts.every(Number.isSafeInteger)||counts[0]<1||counts[1]<0||
    counts[0]+counts[1]!==item.configs.length||!Array.isArray(skus)||skus.length!==item.configs.length)fail();
 const ids=new Set(skus.map(s=>s?.skuId));
 if(ids.size!==skus.length||new Set(item.configs.map(c=>c.skuId)).size!==skus.length||
    item.configs.some(c=>!c.skuId||!ids.has(c.skuId)))fail();
 // 旧记录可缺少辅助映射；若提供，必须与实际配置及图位一致，防止回读时出现不同归属。
 for(const field of ['bindingConfigs','mappedConfigs']){
  const list=map[field];
  if(list===undefined)continue;
  if(!Array.isArray(list)||list.length!==item.configs.length||list.some((c,i)=>{
   const target=item.configs[i];
   return c?.id!==target.id||(c.skuId!=null&&c.skuId!==target.skuId)||
    (field==='mappedConfigs'&&(c.number!==i+1||detail[c.position-1]?.number!==i+1));
  }))fail();
 }
 const legacy=bands===undefined;
 const parts=legacy?(counts[1]?[{count:counts[0],gapAfter:1},{count:counts[1],gapAfter:0}]:[{count:counts[0],gapAfter:0}]):bands;
 if(!Array.isArray(parts)||!parts.length||(!legacy&&counts[1]!==0))fail();
 const gaps=[],slots=[];
 let pos=start;
 for(const [i,part] of parts.entries()){
  const {count,gapAfter=0}=part||{};
  if(!Number.isSafeInteger(count)||count<1||!Number.isSafeInteger(gapAfter)||gapAfter<0||
     (i===parts.length-1&&gapAfter)||pos+count+gapAfter-1>detail.length)fail();
  for(let k=0;k<count;k++,pos++){
   const row=detail[pos-1],cfg=item.configs[slots.length];
   if(!cfg||row?.role!==(legacy&&i?'v2':'v1')||row.number!==slots.length+1||
      (row.configId!=null&&row.configId!==cfg.id)||(row.skuId!=null&&row.skuId!==cfg.skuId))fail();
   slots.push(row);
  }
  for(let k=0;k<gapAfter;k++,pos++)gaps.push(pos);
 }
 if(slots.length!==item.configs.length||gaps.some(p=>detail[p-1]?.role!=='gap')||detail.some((row,i)=>!row||row.position!==i+1||row.pending||
    ((i+1<start||i+1>=pos||row.role==='gap')&&
     (row.role!==(i+1<start||i+1>=pos?'original':'gap')||row.number!=null||row.configId!=null||row.skuId!=null))))fail();
 return {slots,end:pos-1,gaps};
}

export async function transferMap(item,map,call,invoke,checkCurrent,expectedOld,root){
 const {slots,end,gaps}=transferSelection(item,map);
 // 仅旧预览允许缺少配置标识，实际提交逐位补齐并由服务端独立核验。
 for(const [i,r] of slots.entries())r.configId=item.configs[i].id;
 // 预检只核对范围，不把脚本携带的标志或旧勾选当成本次确认。
 map.reviewedDifferences=false;
 const send=(phase,review={})=>{
  if(!checkCurrent())throw Error('店铺、账号或预览已变化，请重新核对');
  return call('transfer-'+phase,item,{map,sourceKind:'manual_ui',expectedVersion:null,review});
 };
 const info=await send('inspect',{method:'manual_v1'});
 if(!expectedOld||info.old!==expectedOld||info.count!==slots.length||info.shop!==item.shopId||info.external!==map.productId||info.target!==item.workbenchProductId||!info.fingerprint)
  throw Error('定位归属或图序已变化，请重新核对');
 await checkLocalTransfer(info,invoke);
 if(!checkCurrent())throw Error('预览已变化，请重新核对');
 if(!await askTransfer({...info,end,gaps},map,item,root))return null;
 map.reviewedDifferences=true;
 await checkLocalTransfer(info,invoke);
 const grant=await send('approve',{fingerprint:info.fingerprint,method:'manual_v1',manualReviewed:true});
 await checkLocalTransfer(info,invoke);
 return send('takeover',grant);
}
