import {createContinuousWorkbench} from './continuous-workbench.js';
import {syncAutoShortName,syncPosterShortName} from './short-name-poster.js';

// 模板和来源可以有相同 ID。沿用普通页的总表、选件和快捷键，只把副本交给编辑模型。
export function editSavedTemplateRow({title,row,renderer,catalog,costs,settings,showCosts,preview,save}){
 if(document.querySelector('dialog.saved-template-dialog'))return;
 const dialog=document.createElement('dialog');
 dialog.className='saved-template-dialog';
 dialog.setAttribute('aria-label',title);
 if(!preview)dialog.dataset.noPreview='true';
 const shell=document.createElement('div');
 shell.className='saved-template-shell';
 const main=document.createElement('main'),side=document.createElement('aside');
 main.className='main saved-template-editor';
 main.innerHTML=`<section class="product-panel">
  <div class="product-heading"><strong></strong><small role="status"></small></div>
  <div class="product-actions"><button type="button" data-cancel>取消</button>
   <button type="button" data-save class="primary">保存到原模板</button></div></section>
  <div class="tabs"><button type="button" class="active">配置总表</button><div class="tabs-tools" data-pp-card></div></div>
  <section data-pp-card></section>`;
 const get=selector=>main.querySelector(selector);
 get('strong').textContent=title;
 const host=get('section[data-pp-card]'),tools=get('.tabs-tools'),submit=get('[data-save]'),cancel=get('[data-cancel]');
 const notice=message=>{get('[role=status]').textContent=message;};
 side.className='preview-side saved-template-preview';
 side.innerHTML=`<div class="preview-head"><h2>模板预览</h2></div>
  <div class="ov-preview-modes" role="group" aria-label="预览类型"><button type="button" data-mode="long">清单图</button><button type="button" data-mode="padded">SKU 补白</button><button type="button" data-mode="dedicated">SKU 专用</button></div>
  <div class="template-poster"></div>`;
 const stage=side.querySelector('.template-poster');
 const initialSnapshot=JSON.stringify(row);
 let current=structuredClone(row),busy=false,mode='long',generation=0,frame,suppressCancel=false;
 const undo=[],redo=[],rows=()=>[current];
 const isDirty=()=>JSON.stringify(current)!==initialSnapshot;
 function refreshPreview(){
  if(!preview)return;
  const ticket=++generation;
  for(const b of side.querySelectorAll('button'))b.setAttribute('aria-pressed',String(mode===b.dataset.mode));
  cancelAnimationFrame(frame);
  frame=requestAnimationFrame(async()=>{
   if(!stage.clientWidth)return;
   try{
    const {canvas}=await preview(current,mode,stage.clientWidth);
    if(ticket===generation)stage.replaceChildren(canvas);
   }catch{if(ticket===generation)stage.textContent='模板预览暂不可用';}
  });
 }
 const observer=new ResizeObserver(refreshPreview);
 side.onclick=e=>{if(e.target.dataset.mode){mode=e.target.dataset.mode;refreshPreview();}};
 function update(id,mutate){
  if(busy||!dialog.open||current.id!==id)return;
  const next=structuredClone(current);
  mutate(next);
  if(JSON.stringify(next)===JSON.stringify(current))return;
  if(next.emptyLinkDraft&&[...next.parts,...next.actualParts].some(p=>p.name||p.goodsId||p.displayName))delete next.emptyLinkDraft;
  if(next.shortName!==current.shortName)syncPosterShortName(next);
  syncAutoShortName(next);
  undo.push(current);redo.length=0;current=next;
  queueMicrotask(draw);
 }
 const editor=createContinuousWorkbench({
  templateRow:true,cardHost:host,configs:rows,available:rows,current:()=>current,
  catalog:()=>catalog,catalogVersion:()=>0,costs:()=>costs,settings:()=>settings,
  selected:()=>new Set(),canUndo:()=>undo.length>0,canRedo:()=>redo.length>0,toast:notice,
  undo:()=>step(undo,redo),redo:()=>step(redo,undo),update,
  updateMany:(ids,mutate)=>{if(ids.length===1)update(ids[0],mutate);},
  // 配件选择器和版本下拉必须挂载在顶层弹窗内，避免被弹窗遮罩压在底层。
  renderCard:(container,model)=>renderer.continuous(container,{...model,portalContainer:dialog,toolsHost:tools,templateRow:true,showCosts}),
  release:container=>renderer.release(container)
 });
 function draw(){
  if(!dialog.open)return;
  notice(isDirty()?'本套修改尚未保存':'仅编辑当前模板，不会修改来源链接');
  editor.renderCard(host,current.id);
  refreshPreview();
 }
 function step(from,to){
  if(busy||!from.length)return;
  to.push(current);current=from.pop();draw();
 }
 // 模板列表留在背景，不跳页；关闭后恢复列表滚动、勾选和原触发按钮焦点。
 const positions=['.host-template-scroll','.host-template-appearance','#config-list'].map(selector=>{
  const el=document.querySelector(selector);return [selector,el?.scrollLeft||0,el?.scrollTop||0];
 });
 const origin=document.activeElement;
 function leave(){
  generation++;cancelAnimationFrame(frame);observer.disconnect();
  editor.releaseCard(host);
  if(dialog.open)dialog.close();
  dialog.remove();
  document.body.classList.remove('template-row-mode');
  for(const [selector,x,y] of positions)document.querySelector(selector)?.scrollTo(x,y);
  const target=origin?.isConnected?origin:[...document.querySelectorAll('[data-host-template-edit]')].find(b=>b.dataset.hostTemplateEdit===row.id);
  target?.focus({preventScroll:true});
 }
 function requestClose(){
  if(busy)return;
  if(isDirty()&&!confirm('当前模板配置有未保存修改，确定放弃修改并关闭？'))return;
  leave();
 }
 // 输入框、选件弹窗和版本下拉优先消费 Esc，不直接触发弹窗关闭。
 dialog.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||event.isComposing)return;
  const target=event.target;
  const inField=Boolean(target instanceof HTMLElement&&target.closest('input,textarea,select,[contenteditable]'));
  const hasPopup=Boolean(dialog.querySelector('[data-slot="autocomplete-popup"],.ov-version-menu'));
  if(inField||hasPopup){
   suppressCancel=true;
   setTimeout(()=>{suppressCancel=false;},0);
  }
 },true);
 dialog.addEventListener('keydown',event=>{
  if(busy||event.defaultPrevented||event.isComposing||event.altKey||!(event.ctrlKey||event.metaKey))return;
  const target=event.target;
  if(target instanceof HTMLElement&&(target.isContentEditable||target.closest('input,textarea,select')))return;
  const key=event.key.toLowerCase();
  if(key!=='z'&&key!=='y')return;
  event.preventDefault();
  if(event.repeat)return;
  if(key==='y'||event.shiftKey)step(redo,undo);
  else step(undo,redo);
 });
 // 统一接管原生 cancel 事件，防止未保存修改被 Esc 静默丢弃。
 dialog.addEventListener('cancel',event=>{
  event.preventDefault();
  if(busy||suppressCancel)return;
  requestClose();
 });
 cancel.onclick=()=>requestClose();
 submit.onclick=async()=>{
  if(busy)return;
  if(!isDirty()){leave();return;}
  busy=true;shell.inert=true;submit.disabled=cancel.disabled=true;notice('正在保存模板…');
  try{await save(current);leave();}
  catch(error){notice(error.message);}
  finally{busy=false;shell.inert=false;submit.disabled=cancel.disabled=false;}
 };
 shell.append(main);
 if(preview)shell.append(side);
 dialog.append(shell);
 document.body.append(dialog);
 document.body.classList.add('template-row-mode');
 dialog.showModal();
 if(preview)observer.observe(stage);
 try{draw();cancel.focus({preventScroll:true});}catch(error){leave();throw error;}
}
