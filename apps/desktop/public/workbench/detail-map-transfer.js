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

// 独立人工确认。逐机核查、清结、停写三个条件都必须由当前操作人主动勾选。
export function askTransfer(info,map){
 const dialog=document.createElement('dialog');
 const title=document.createElement('h3');
 title.textContent='核验接管已归档链接的详情图定位';
 const notice=document.createElement('p');
 notice.style.whiteSpace='pre-line';
 notice.textContent=`店铺 ${map.shop} · 抖店 ${info.external}
原链接 ${info.old}（版本 ${info.oldVersion}） → 新链接 ${info.target}
仅保存新预览第 ${map.start}–${map.start+info.count-1} 张，共 ${info.count} 套。
本次核验和接管将记录当前登录账号。请本人逐项确认。
系统不能自动检查其他电脑或停止旧客户端。
有电脑缺席、结果不明或无法停写时，请取消并保持待核。`;
 dialog.append(title,notice);
 const checks=[];
 const cancel=document.createElement('button'),accept=document.createElement('button');
 for(const label of ['已逐台核对所有参与电脑的换图任务和原生提交凭证','已确认没有未结、未明或在途换图','所有旧端已停写，并将在本次接管完成前保持停写']){
  const line=document.createElement('label'),box=document.createElement('input');
  box.type='checkbox';checks.push(box);line.style.display='block';line.style.margin='12px 0';
  box.onchange=()=>{accept.disabled=!checks.every(b=>b.checked);};
  line.append(box,' '+label);dialog.append(line);
 }
 accept.disabled=true;accept.textContent='签发并立即接管（5 分钟内有效）';
 cancel.textContent='取消，保持待核';cancel.onclick=()=>dialog.close();accept.onclick=()=>dialog.close('ok');
 dialog.append(cancel,accept);document.body.append(dialog);
 return new Promise(resolve=>{
  dialog.onclose=()=>{dialog.remove();resolve(dialog.returnValue==='ok'&&checks.every(b=>b.checked));};
  dialog.showModal();
 });
}

export async function transferMap(item,map,call,invoke,checkCurrent,ask=askTransfer){
 // 旧采集格式可能没有 configId，仅按本次已预览的实际顺序补齐标识。服务端再从已存行复核。
 const slots=map.detail.filter(r=>['v1','v2'].includes(r.role));
 if(map.skippedConfigIds?.length||slots.length!==item.configs.length||
  slots.some((r,i)=>r.position!==map.start+i||r.number!==i+1||r.configId&&r.configId!==item.configs[i].id))
  throw Error('接管需要逐套对应的连续配置图区，请重新预览');
 for(const [i,r] of slots.entries())r.configId=item.configs[i].id;
 if(map.reviewedDifferences!==true)throw Error('请先确认预览图和配置归属');
 const send=(phase,review={})=>{
  if(!checkCurrent())throw Error('店铺、账号或预览已变化，请重新核对');
  return call('transfer-'+phase,item,{map,sourceKind:'manual_ui',expectedVersion:null,review});
 };
 const info=await send('inspect');
 if(info.shop!==item.shopId||info.external!==map.productId||info.target!==item.workbenchProductId||!info.fingerprint)
  throw Error('接管范围与预览不一致');
 await checkLocalTransfer(info,invoke);
 if(!checkCurrent()||!await ask(info,map))throw Error('接管取消，原归属仍待核');
 await checkLocalTransfer(info,invoke);
 const grant=await send('approve',{fingerprint:info.fingerprint,allMachinesChecked:true,noOutstanding:true,oldClientsStopped:true});
 await checkLocalTransfer(info,invoke);
 return send('takeover',grant);
}
