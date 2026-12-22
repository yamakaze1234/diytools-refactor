/** 换件记录的勾选只保存用户排除项。绑定证据仅用于本次点击，不能从历史缓存恢复。 */
export async function scanStockBindings(request,status,recordId,items,progress,signal){
 if(!status.supportsBindingScan)throw Error('请更新支持只读绑定筛查的 ERP 组件。');
 if(status.job?.active||['preview','needs_review'].includes(status.job?.phase))throw Error('请先处理现有 ERP 任务。');
 if(signal.aborted)return;
 let {job}=await request('match_preview',{matchingProtocol:2,bindingOnly:true,recordId,items});
 const id=job?.id,results=[];
 const verify=()=>{
  if(!id||job?.id!==id||job.recordId!==recordId||job.bindingOnly!==true||job.total!==items.length)
   throw Error('绑定筛查回执不符，请重新查询。');
 };
 verify();
 while(job.active){
  if(signal.aborted){await request('match_stop',{jobId:id});return;}
  progress('只读查询绑定 '+job.finished+' / '+items.length+' 套');
  await new Promise(resolve=>setTimeout(resolve,500));
  job=(await request('match_status')).job;verify();
 }
 if(job.phase!=='bindings')throw Error(job.message||'绑定筛查未完成，未提交更新。');
 // 分页仅影响展示，必须收齐并逐一比对本次勾选身份，再计算执行数量。
 for(;;){
  verify();
  if(job.phase!=='bindings'||job.offset!==results.length||!job.items?.length)throw Error('绑定筛查分页不完整。');
  for(const row of job.items){
   const input=items[results.length];
   if(!input||!Object.keys(input).every(k=>row[k]===input[k]))throw Error('绑定筛查身份不一致。');
   results.push(row);
  }
  if(results.length===items.length)break;
  if(signal.aborted){await request('match_clear',{jobId:id});return;}
  job=(await request('match_status',{offset:results.length,limit:50})).job;
 }
 return {id,results,blocks:job.bindingBlocks};
}

// 输入仅限原任务尚可操作的配置。完整 SPU 用字符串分组，不能用链接名或全店目录反查扩充。
export function stockMatchLinks(rows){
 const links=new Map();
 for(const row of rows){
  if(!row.shopId||!/^\d{1,24}$/.test(row.spu))continue;
  const key=JSON.stringify([row.shopId,row.spu]);
  if(!links.has(key))links.set(key,[]);
  links.get(key).push(row);
 }
 return [...links.values()];
}

export function stockMatchPicker({rows,excluded,remember,esc,run}){
 const dialog=document.createElement('dialog');
 dialog.className='stock-match-picker';
 dialog.innerHTML=`<header><strong>仅更新已匹配的原套餐</strong><button data-close>关闭</button></header>
 <p>仅查询所选链接在本次任务中的配置，核实绑定后直接更新。未绑定、异常和共用套餐跳过，不新建、不改绑、不修复订单。</p>
 <div><select aria-label="显示范围"><option value="all">全部链接</option><option value="bound" disabled>已匹配候选</option></select>
 <button data-all>全选</button><button data-none>全不选</button><span data-count></span></div>
 <section></section><p role="status"></p><footer><button data-stop hidden>停止查询</button><button class="primary" data-submit></button></footer>`;
 const $=s=>dialog.querySelector(s),list=$('section'),submit=$('[data-submit]'),mode=$('select');
 const status=$('[role=status]'),stop=$('[data-stop]');
 let scan=new Map(),controller=null,registered=false;
 const picked=r=>!excluded.has(r.configId);
 const links=stockMatchLinks(rows);
 const bound=r=>scan.get(r.configId)?.action==='bound';
 // 筛选只收窄可提交范围，不改变其他链接的勾选。旧版曾逐套取消的链接保留半选状态。
 const scope=link=>mode.value==='all'?link:link.filter(bound);
 const visible=()=>links.filter(link=>scope(link).length);
 const chosenRows=()=>visible().flatMap(link=>scope(link).filter(picked));
 function count(){
  const groups=visible().map(scope),chosen=groups.filter(group=>group.some(picked)).length;
  const total=groups.flat(),selected=total.filter(picked).length;
  $('[data-count]').textContent='已选 '+chosen+' / '+groups.length+' 个链接 · '+selected+' / '+total.length+' 套';
  submit.textContent='查询后直接更新已匹配（'+chosen+' 个链接 · '+selected+' 套）';
  submit.disabled=registered||!!controller||!selected;
 }
 function draw(){
  const groups=visible();
  list.innerHTML=groups.map((link,i)=>{
   const first=link[0],items=scope(link),selected=items.filter(picked).length;
   const results=link.map(r=>scan.get(r.configId)).filter(Boolean);
   const reasons=[...new Set(results.map(r=>r.reason).filter(Boolean))];
   const summary=results.length?' · 已绑定候选 '+link.filter(bound).length+' 套':'';
   const partial=selected&&selected<items.length?' · 已选 '+selected+' 套':'';
   return `<label><input type="checkbox" value="${i}" ${selected===items.length?'checked':''}>
    <span>${esc(first.product||'未命名链接')}<small>SPU ${esc(first.spu)}</small></span>
    <small title="${esc(reasons.join('、'))}">本次任务 ${link.length} 套${summary}${partial}</small></label>`;
  }).join('');
  list.querySelectorAll('input').forEach((box,i)=>{
   box.indeterminate=!box.checked&&scope(groups[i]).some(picked);
  });
  count();
 }
 function change(groups,choose,focusIndex){
  // 整条取消时一并排除同链接的未绑定项；候选模式恢复时不带回旧记录里手动排除的配置。
  for(const group of groups){
   for(const {configId} of choose?scope(group):group)choose?excluded.delete(configId):excluded.add(configId);
  }
  remember([...excluded]);draw();
  if(focusIndex!==undefined)list.querySelectorAll('input')[focusIndex]?.focus({preventScroll:true});
 }
 list.onchange=e=>{
  const index=Number(e.target.value);
  change([visible()[index]],e.target.checked,index);
 };
 mode.onchange=draw;
 $('[data-all]').onclick=()=>change(visible(),true);
 $('[data-none]').onclick=()=>change(visible(),false);
 $('[data-close]').onclick=()=>dialog.close();
 dialog.oncancel=e=>{if(controller)e.preventDefault();};
 stop.onclick=()=>{controller.abort();stop.disabled=true;};
 submit.onclick=async()=>{
  if(controller||registered)return;
  const chosen=chosenRows();
  if(!chosen.length)return;
  controller=new AbortController();
  for(const el of dialog.querySelectorAll('button,input,select'))el.disabled=true;
  stop.hidden=false;stop.disabled=false;status.textContent='正在核对 ERP 连接…';
  try{
   const sent=await run({items:chosen.map(({configId,shopId,spu,sku})=>({configId,shopId,spu,sku})),
    signal:controller.signal,registered:()=>{registered=true;},progress:text=>status.textContent=text,
    screened:results=>{
     scan=new Map(results.map(r=>[r.configId,r]));
     mode.options[1].disabled=false;
     // 超限时直接列出可缩减的候选，切回全部仍保留取消项。
     mode.value=results.some(r=>r.action==='bound')?'bound':'all';
     stop.hidden=true;
    }});
   if(sent)dialog.close();
   else if(controller.signal.aborted)status.textContent='已停止查询，未提交更新。';
  }catch(error){status.textContent=error.message+(registered?' 请关闭清单并回读原任务，勿重复提交。':'');}
  finally{
   controller=null;
   for(const el of dialog.querySelectorAll('button,select'))el.disabled=false;
   stop.hidden=true;draw();
  }
 };
 draw();document.body.append(dialog);dialog.showModal();
 return new Promise(resolve=>dialog.onclose=()=>{dialog.remove();resolve();});
}
