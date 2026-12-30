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
 for(const [label,value] of [['店铺',map.shop],['商品',item.name],['SPU',map.spu],['配置图',`第 ${map.start}–${map.start+info.count-1} 张，共 ${info.count} 套`]]){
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

export async function transferMap(item,map,call,invoke,checkCurrent,expectedOld,root){
 // 旧采集格式可能没有 configId，仅按本次已预览的实际顺序补齐标识。服务端再从已存行复核。
 const slots=map.detail.filter(r=>['v1','v2'].includes(r.role));
 if(map.skippedConfigIds?.length||slots.length!==item.configs.length||
  slots.some((r,i)=>r.position!==map.start+i||r.number!==i+1||r.configId&&r.configId!==item.configs[i].id))
  throw Error('请为每套配置连续选择一张图，不可跳过或留间隔');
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
 if(!await askTransfer(info,map,item,root))return null;
 map.reviewedDifferences=true;
 await checkLocalTransfer(info,invoke);
 const grant=await send('approve',{fingerprint:info.fingerprint,method:'manual_v1',manualReviewed:true});
 await checkLocalTransfer(info,invoke);
 return send('takeover',grant);
}
