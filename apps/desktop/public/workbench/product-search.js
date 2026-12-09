/** 商品搜索复用控件：提供名称/ERP ID 搜索、候选展示和选择回调，并支持延迟加载。 */
import {categoryFromErp} from './component-category.js';
import {inventoryCategory,componentStock} from './inventory-check-data.js';
import {isSpecialComponent} from './special-components.js';
import {componentStockHtml} from './component-stock-view.js';
// 重挂载必须取消旧扫描和监听，避免重复候选与迟到结果。
const searchMounts=new WeakMap();
export function destroyProductSearch(root){searchMounts.get(root)?.destroy();}
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const normalize=value=>String(value??'').normalize('NFKC').trim().toLowerCase();

/** 名称、货号与品类随目录缓存，按键时只计算与本次查询有关的分值。 */
export function productSearchDocument(row,cost,description=''){
 const names=[...new Set([row.name,row.erpName,cost?.name,cost?.erpName].map(normalize).filter(Boolean))];
 const primarySearchText=names.join(' ');
 return {names,primarySearchText,category:inventoryCategory(row,cost),goodsKey:normalize(row.goodsId),
  searchText:[primarySearchText,normalize(row.goodsId),normalize(row.brand),normalize(cost?.brand),normalize(row.description),normalize(description)].join(' ')};
}

function productQuery(text,slot){
 const query=normalize(text);
 return {query,tokens:query.split(/\s+/).filter(Boolean),category:categoryFromErp(slot)};
}

// 先比较精确货号、部位与主名称命中，再比较现存或待入数量。
function scoreMatch(row,doc,{query,tokens,category},stock){
 const {value,incoming}=stock??{};
 const tier=value>0?3:incoming>0?2:value!=null?1:0;
 let position=Infinity;
 for(const name of doc.names)for(const token of tokens){
  const index=name.indexOf(token);
  if(index>=0&&index<position)position=index;
 }
 return {row,id:!!query&&doc.goodsKey===query,slot:!!category&&category===doc.category,
  primary:tokens.every(token=>doc.primarySearchText.includes(token)),tier,quantity:(tier===2?incoming:value)??0,
  exact:!!query&&doc.names.includes(query),prefix:!!query&&doc.names.some(name=>name.startsWith(query)),
  position,source:!row.erpOnly,length:query?(doc.names[0]?.length??Infinity):0};
}
function sortedRows(matches,limit){
 // 原生稳定排序在所有分值相同时保留输入顺序。
 return matches.sort((a,b)=>b.id-a.id||b.slot-a.slot||b.primary-a.primary||b.tier-a.tier||
  b.quantity-a.quantity||b.exact-a.exact||b.prefix-a.prefix||a.position-b.position||
  b.source-a.source||a.length-b.length).slice(0,limit).map(match=>match.row);
}
export function rankProductMatches(rows,text,slot,limit=50){
 const terms=productQuery(text,slot),matches=[];
 for(const row of rows){
  if(!row.deletedAt&&terms.tokens.every(token=>row.searchText.includes(token)))matches.push(scoreMatch(row,row,terms,row.stock));
 }
 return sortedRows(matches,limit);
}
/** 绑定搜索框和候选列表；商品与成本由读取回调提供，选中结果交给 onChange。 */
export function mountProductSearch(root,{getRows,getCosts,showStock=!!getCosts,slot,idKey='goodsId',selected='',label='选择商品',placeholder='输入商品名称或 ERP ID',inputId,inputElement,describe=r=>r.goodsId?'ERP ID '+r.goodsId:'',onChange=()=>{},showEmpty=false,emptySelection='尚未选择商品',deferred=false,stableRows=false,compact=false,inlineSelection=false,preserveSelection=false,renderCompactSelection,dropdown=false}){
 destroyProductSearch(root);
 let value=String(selected||''),searching=compact?!selected:!inputElement,revision=0,timer,frame,pendingKey='',cachedRows,documents=new WeakMap();
 const initialText=inputElement?.value||'';
 root.classList.add('product-search');const markup=`<label class="field">${esc(label)}<input ${inputId?`id="${esc(inputId)}"`:''} data-product-query type="search" placeholder="${esc(placeholder)}" autocomplete="off"></label><div class="product-picked" data-product-picked></div><div class="product-results" data-product-results aria-label="${esc(label)}搜索结果"></div><small data-product-count class="hint" role="status"></small>`;
 if(inputElement){root.insertAdjacentHTML('beforeend',markup.slice(markup.indexOf('<div class="product-picked"')));}else root.innerHTML=markup;
 const input=inputElement||root.querySelector('[data-product-query]'),results=root.querySelector('[data-product-results]'),picked=root.querySelector('[data-product-picked]'),count=root.querySelector('[data-product-count]');
 const selectedRow=()=>getRows().find(r=>String(r[idKey])===value);
 function cancel(){revision++;clearTimeout(timer);cancelAnimationFrame(frame);pendingKey='';results.removeAttribute('aria-busy');}
 function costIndex(){const raw=getCosts?.();if(raw instanceof Map)return raw;const map=new Map();if(Array.isArray(raw))for(const row of raw){if(!map.has(row.goodsId))map.set(row.goodsId,[]);map.get(row.goodsId).push(row);}return map;}
 function documentFor(row,cost){let doc=stableRows&&documents.get(row);if(!doc||doc.cost!==cost){const description=describe(row);doc={...productSearchDocument(row,cost,description),description,cost};if(stableRows)documents.set(row,doc);}return doc;}
 function renderMatches(matches,total,costs){
  if(preserveSelection)input.setAttribute('aria-expanded',String(matches.length>0));
  results.innerHTML=matches.map(r=>`<button type="button" class="product-result ${String(r[idKey])===value?'selected':''}" data-product-id="${esc(r[idKey])}" aria-pressed="${String(r[idKey])===value}"><strong>${esc(r.name)}</strong><small>${esc(documentFor(r,costs.get(r.goodsId)?.[0]).description)}</small>${showStock?componentStockHtml(r,costs):''}</button>`).join('');
  if(inputElement&&!matches.length)results.innerHTML='<p class="hint">没有匹配配件，请更换名称或 ERP ID。</p>';
  count.textContent=matches.length?`找到 ${total} 项${total>50?'，当前显示前 50 项，请补充关键词缩小范围':''}`:'没有匹配商品，请更换名称或 ID。';
  results.removeAttribute('aria-busy');const key=pendingKey;pendingKey='';if(key==='Enter'&&matches.length===1)results.querySelector('button')?.click();else if(key==='ArrowDown')results.querySelector('button')?.focus();
 }
 function paint(){
  cancel();const ticket=revision;
  if(preserveSelection)input.setAttribute('aria-expanded','false');
  if(!deferred)results.innerHTML='';count.textContent='';
  if(inputElement&&!searching&&!value){results.innerHTML='';picked.textContent=emptySelection;return;}
  const allRows=getRows();if(cachedRows!==allRows){cachedRows=allRows;documents=new WeakMap();}
  const row=value?allRows.find(r=>String(r[idKey])===value):null;
  // 加购卡片的已选商品使用紧凑信息条，重选时才展开原搜索控件。
  root.classList.toggle('product-search-selected',compact&&!!row&&!searching);
  // The editor hides this selection summary; do not format it on every keystroke.
  if(inputElement&&!value)picked.textContent=emptySelection;
  else {picked.innerHTML=compact&&row&&renderCompactSelection?renderCompactSelection(row,getCosts?.()):`<span>${value?row?`${compact?'':'已选：'}${esc(row.name)} · ${esc(describe(row))}`:`原关联 ${esc(value)}（未找到）`:esc(emptySelection)}</span>${row&&showStock?componentStockHtml(row,costIndex()):''}${value?compact?'<button type="button" data-product-reselect>重选</button>':'<button type="button" data-product-clear>清除选择</button>':''}`;
   picked.querySelector('[data-product-reselect]')?.addEventListener('click',()=>{searching=true;input.value='';paint();input.focus();});
   picked.querySelector('[data-product-clear]')?.addEventListener('click',()=>{value='';input.value='';paint();onChange(null);input.focus();});}
  if(inputElement&&!searching){results.innerHTML='';return;}
  if(compact&&row&&!searching){results.innerHTML='';count.textContent='';return;}
  const terms=productQuery(input.value,slot),{query,tokens}=terms;
  if(!query&&!showEmpty){results.innerHTML='';count.textContent='输入后直接显示匹配商品，点击一项选中。';return;}
  const matches=[],costs=costIndex();let offset=0;
  function scan(){
   if(ticket!==revision||(deferred&&!root.isConnected))return;
   const start=performance.now();
   while(offset<allRows.length){const r=allRows[offset++];if(!r.deletedAt){const doc=documentFor(r,costs.get(r.goodsId)?.[0]);if(tokens.every(t=>doc.searchText.includes(t))){
     const stock=getCosts&&!isSpecialComponent(r)?componentStock(r.goodsId,costs):null;
     matches.push(scoreMatch(r,doc,terms,stock));
    }}
    if(deferred&&offset%100===0&&performance.now()-start>=4){timer=setTimeout(scan,0);return;}}
   renderMatches(sortedRows(matches,50),matches.length,costs);
  }
  if(deferred){results.setAttribute('aria-busy','true');count.textContent='正在搜索…';frame=requestAnimationFrame(()=>{timer=setTimeout(scan,0);});}else scan();
 }
 results.onclick=e=>{const button=e.target.closest('[data-product-id]');if(!button||!results.contains(button)||results.hasAttribute('aria-busy'))return;const row=getRows().find(r=>String(r[idKey])===button.dataset.productId&&!r.deletedAt);if(!row)return;value=String(row[idKey]);if(inputElement){input.value=row.name;searching=false;}if(compact){input.value='';searching=false;}paint();onChange(row);};
 function search(composing){
  searching=true;if(!preserveSelection)value='';
  if(composing){cancel();results.innerHTML='';count.textContent='';return;}
  paint();if(!preserveSelection)onChange(null);
 }
 input.oninput=e=>search(e.isComposing);
 const compositionEnd=()=>search(false);
 input.addEventListener('compositionend',compositionEnd);
 // 行内选件的输入框显示最新已选型号；其它入口继续保留原有回显。
 const restoreText=()=>inlineSelection?selectedRow()?.name||'':preserveSelection?'':initialText;
 const focusOut=e=>{
  if(root.contains(e.relatedTarget))return;
  const restore=()=>{input.value=restoreText();searching=false;paint();};
  // “重选”重绘已选按钮后会马上聚焦输入框，等焦点稳定再判断是否已离开控件。
  if(preserveSelection)queueMicrotask(()=>{if(root.isConnected&&!root.contains(document.activeElement))restore();});
  else restore();
 };
 if(inputElement)input.onfocus=()=>{input.select();if(dropdown){searching=true;paint();}};
 if(inputElement||preserveSelection)root.addEventListener('focusout',focusOut);
 const outside=event=>{if(searching&&!root.contains(event.target))focusOut(event);};
 if(dropdown)document.addEventListener('pointerdown',outside);
 function cancelSearch(event){
  event.preventDefault();input.value=restoreText();searching=false;paint();
 }
 // 工作表抽屉中按 Escape 或失焦只关候选，原商品绑定要等实际选中后才改变。
 input.onkeydown=e=>{if(e.isComposing)return;if(e.key==='Escape'&&(inputElement||preserveSelection&&searching)){cancelSearch(e);}else if(e.key==='ArrowDown'){e.preventDefault();if(results.hasAttribute('aria-busy'))pendingKey=e.key;else results.querySelector('button')?.focus();}else if(e.key==='Enter'){e.preventDefault();if(results.hasAttribute('aria-busy'))pendingKey=e.key;else{const buttons=results.querySelectorAll('button');if(buttons.length===1)buttons[0].click();}}};
 results.onkeydown=e=>{if(e.key==='Escape'&&preserveSelection){cancelSearch(e);(picked.querySelector('button')??input).focus();return;}if(!['ArrowDown','ArrowUp'].includes(e.key))return;const buttons=[...results.querySelectorAll('button')],i=buttons.indexOf(document.activeElement);e.preventDefault();buttons[Math.max(0,Math.min(buttons.length-1,i+(e.key==='ArrowDown'?1:-1)))]?.focus();};
 const api={value:()=>value,row:selectedRow,query:()=>input.value,clear:()=>{value='';input.value='';searching=true;paint();onChange(null);},refresh:()=>{documents=new WeakMap();paint();},destroy:()=>{
  cancel();input.removeEventListener('compositionend',compositionEnd);root.removeEventListener('focusout',focusOut);
  if(dropdown)document.removeEventListener('pointerdown',outside);
  input.oninput=null;input.onfocus=null;input.onkeydown=null;results.onclick=null;results.onkeydown=null;
  picked.remove();results.remove();count.remove();searchMounts.delete(root);
 }};
 searchMounts.set(root,api);paint();return api;
}
