import {mountAddonChoices} from './addon-choices-ui.js';
import {addonChoiceStatusHtml,mountAddonFields} from './addon-ui.js';
import {destroyProductSearch} from './product-search.js';
import {checkSpecialChoice,specialAddonDraft,specialAddonOriginals} from './overview-special-addon.js';

const money=cents=>cents==null?'待填':'¥'+Number((cents/100).toFixed(2));
const unitPrice=value=>Number.isFinite(value)&&value>=0?'¥'+value.toFixed(2):'待核对';

export function openSpecialAddon({context,part,status,getCosts,openDialog,closeDialog,errorText,commit}){
 const {choices,combinations,sourcePrice,canRestore,owner}=specialAddonDraft(context,part,status);
 const [original]=specialAddonOriginals(context,owner,{});
 openDialog(status?.kind==='unbound'?'补绑独立加购':'独立加购',`<div class="ov-special-editor">
  <p class="ov-special-scope">仅作用于本配置 / 本链接 · 非维护表同步</p>
  <section class="sq-identity" aria-label="原配件身份"><div class="sq-identity-line">
   <strong data-special-original-name></strong><span class="sq-price" data-special-original-price></span>
  </div></section>
  ${sourcePrice?`<p class="ov-special-prefill">已沿用手写价 ${money(sourcePrice.manual)} · 输出源 ${money(sourcePrice.original)} <button type="button" data-special-source-price>改回输出源价</button></p>`:''}
  <div data-special-choices></div><div data-special-combinations></div>
  <footer class="ov-special-footer"><p class="error" role="status" data-special-error></p><div class="actions">
   ${canRestore?'<button type="button" data-special-save="restore">恢复跟随输出源</button>':''}
   <div class="ov-special-save-actions"><button type="button" data-special-cancel>取消</button>
    <button type="button" data-special-save="single">仅保存本套</button>
    <button type="button" data-special-save="link" class="primary ef-cut">保存并同步本链接</button>
  </div></div></footer></div>`);
 const dialog=document.querySelector('#dialog'),root=dialog.querySelector('.ov-special-editor');
 dialog.classList.add('source-quick-dialog','overview-special-dialog');
 // 身份条采用当前有效实际件成本，无法唯一匹配时保留展示配件身份及待核对状态。
 root.querySelector('[data-special-original-name]').textContent=`原配件：${part.slot} · ${original?.name||part.displayName||part.name||'未命名'}`;
 root.querySelector('[data-special-original-price]').textContent=`GoodID #${original?.goodsId||part.goodsId||'—'} · ERP ${unitPrice(original?.erp)} · 核算 ${unitPrice(original?.tax)}`;
 const editor=mountAddonChoices(root.querySelector('[data-special-choices]'),{initial:choices,getCosts,special:true,
  checkChoice:choice=>checkSpecialChoice(context,owner,choice)});
 const combinationFields=combinations.map((initial,index)=>{
  const node=document.createElement('section');node.className='addon-card ov-special-combination';
  node.innerHTML=`<header><strong>组合方案 ${index+1}</strong><button type="button" data-special-remove>移除组合</button></header>
   <label>加购方式<select><option value="replace">替换原配件</option><option value="add">加装配件</option></select></label>
   <label data-special-original>原配件替换数<input type="number" min="1" max="100000" step="1"></label><div data-special-combo-fields></div>`;
  root.querySelector('[data-special-combinations]').append(node);
  const mode=node.querySelector('select'),quantity=node.querySelector('[data-special-original] input');
  mode.value=initial.mode??'replace';quantity.value=String(initial.originalQty??1);
  const withMode=addon=>({...addon,mode:mode.value,originalQty:Number(quantity.value),sourceId:owner.sourceId||'overview-original'});
  const fields=mountAddonFields(node.querySelector('[data-special-combo-fields]'),{initial,getCosts,
   renderStatus:addon=>{const option=withMode(addon);return addonChoiceStatusHtml(option,getCosts(),specialAddonOriginals(context,owner,option));}});
  const refresh=()=>{quantity.parentElement.hidden=mode.value==='add';fields.refresh();};
  mode.onchange=quantity.oninput=refresh;refresh();
  node.querySelector('[data-special-remove]').onclick=()=>{
   node.querySelectorAll('.product-search').forEach(destroyProductSearch);node.remove();
  };
  return {node,read:()=>withMode(fields.read())};
 });
 const reset=root.querySelector('[data-special-source-price]');
 if(reset)reset.onclick=()=>{
  const input=root.querySelector(`[data-choice="${CSS.escape(choices[0].id)}"] [data-choice-price]`);
  if(input){input.value=sourcePrice.original==null?'':String(sourcePrice.original/100);editor.refresh();}
  reset.parentElement.hidden=true;
 };
 // 关闭和替换弹窗时，宿主统一释放搜索控件。提交期间锁住弹窗底部动作。
 const buttons=[...root.querySelectorAll('[data-special-save]')],message=root.querySelector('[data-special-error]');
 const cancel=root.querySelector('[data-special-cancel]'),actions=[...buttons,cancel];
 cancel.onclick=closeDialog;
 for(const button of buttons)button.onclick=async()=>{
  actions.forEach(item=>{item.disabled=true;});message.textContent='';
  try{
   const action=button.dataset.specialSave;
   const draft=action==='restore'?null:{choices:editor.read(!!root.querySelector('[data-choice]')),
    combinations:combinationFields.filter(field=>root.contains(field.node)).map(field=>field.read())};
   await commit(action,draft);
   if(dialog.open&&dialog.contains(root))closeDialog();
  }catch(error){message.textContent=errorText?.(error)||error.message;}
  finally{actions.forEach(item=>{item.disabled=false;});}
 };
}
