import {useId,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import type {Row} from './editor-controls';

const presets=['标准版','进阶版','豪华版','旗舰版','高级版'];

/** 始终使用表格所在文档的窗口坐标，兼容宿主 iframe 和虚拟行重新测量。 */
function positionMenu(anchor:HTMLElement,menu:HTMLElement){
 const view=anchor.ownerDocument.defaultView!;
 const sheet=anchor.closest('.ov-sheet-scroll');
 const place=()=>{
  const box=anchor.getBoundingClientRect(),clip=sheet?.getBoundingClientRect();
  const {innerHeight:h,innerWidth:w}=view;
  menu.hidden=!box.width||box.bottom<=Math.max(0,clip?.top??0)||box.top>=Math.min(h,clip?.bottom??h)||box.right<=0||box.left>=w;
  if(menu.hidden)return;
  const above=box.top-8,below=h-box.bottom-8,up=below<menu.scrollHeight+2&&above>below;
  menu.style.maxHeight=Math.max(0,up?above:below)+'px';
  menu.style.left=Math.max(4,Math.min(box.left,w-menu.offsetWidth-4))+'px';
  menu.style.top=(up?box.top-menu.offsetHeight-4:box.bottom+4)+'px';
 };
 place();
 const observer=new view.ResizeObserver(place);
 observer.observe(anchor);
 view.addEventListener('scroll',place,true);
 view.addEventListener('resize',place);
 return ()=>{
  observer.disconnect();
  view.removeEventListener('scroll',place,true);
  view.removeEventListener('resize',place);
 };
}

/** 草稿留在原生输入框，避免重绘重置中文组合串和文本撤销栈。 */
export function VersionCombo({c,model}:{c:Row;model:Row}){
 // 历史值只规整展示和选项，打开、失焦或取消不回写原文档。
 const raw=String(c.version??''),saved=raw.trim(),label=c.name+'版本',id=useId();
 const options=saved&&!presets.includes(saved)?[...presets,saved]:presets;
 const input=useRef<HTMLInputElement>(null),menu=useRef<HTMLDivElement>(null);
 const edited=useRef(false),composing=useRef(false),before=useRef(saved),firstClick=useRef(false);
 const [index,setIndex]=useState(-1),open=index>=0&&index<options.length;
 useLayoutEffect(()=>{
  const el=input.current!;
  if(el!==el.ownerDocument.activeElement)el.value=saved;
 },[saved]);
 useLayoutEffect(()=>{
  if(open)return positionMenu(input.current!.parentElement!,menu.current!);
 },[open]);
 useLayoutEffect(()=>{
  if(open)menu.current?.children[index]?.scrollIntoView({block:'nearest'});
 },[index,open]);
 // 鼠标选项和回车都只触发失焦，由同一处提交一次。
 function finish(value:string){
  const el=input.current!;
  el.value=value;
  el.blur();
  el.closest<HTMLElement>('.ov-sheet-scroll')?.focus({preventScroll:true});
 }
 return <div className="ov-version">
  <input ref={input} role="combobox" aria-label={label} aria-expanded={open} aria-autocomplete="list"
   aria-controls={open?id:undefined} aria-activedescendant={open?id+'-'+index:undefined}
   autoComplete="off" placeholder="未设置" title={saved} defaultValue={saved} data-ov-input-baseline={saved}
   onPointerDown={e=>{firstClick.current=e.currentTarget!==e.currentTarget.ownerDocument.activeElement;}}
   onMouseUp={e=>{if(firstClick.current){e.preventDefault();e.currentTarget.select();firstClick.current=false;}}}
   onFocus={e=>{edited.current=false;before.current=saved;e.currentTarget.select();}}
   onCompositionStart={()=>{composing.current=true;setIndex(-1);}}
   onCompositionEnd={()=>{composing.current=false;}}
   onInput={()=>{edited.current=true;setIndex(-1);}} onClick={()=>setIndex(-1)}
   onKeyDown={e=>{
    if(composing.current||e.nativeEvent.isComposing||e.keyCode===229)return;
    if(!['ArrowDown','ArrowUp','Escape','Enter'].includes(e.key))return;
    e.preventDefault();e.stopPropagation();
    if(e.key==='Escape'){edited.current=false;return finish(before.current);}
    if(e.key==='Enter')return finish(open?options[index]:e.currentTarget.value);
    const start=open?index:options.indexOf(e.currentTarget.value.trim());
    const step=e.key==='ArrowDown'?1:-1;
    setIndex(start<0?(step===1?0:options.length-1):(start+step+options.length)%options.length);
   }}
   onBlur={e=>{
    const el=e.currentTarget,next=el.value.trim();
    setIndex(-1);
    const changed=!composing.current&&next!==raw&&(edited.current||next!==before.current);
    composing.current=false;
    // 即使规整后与原值相同、没有触发重绘，也要去掉框中空格以显示占位符。
    el.value=changed&&model.field(c.id,'version',next)!==false?next:saved;
   }}/>
  <button type="button" tabIndex={-1} aria-label={label+'选项'} aria-expanded={open} aria-haspopup="listbox" aria-controls={open?id:undefined}
   onMouseDown={e=>e.preventDefault()} onClick={()=>{
    if(composing.current)return;
    input.current!.focus({preventScroll:true});
    setIndex(open?-1:Math.max(0,options.indexOf(saved)));
   }}>{open?'▴':'▾'}</button>
  {open&&createPortal(<div ref={menu} id={id} role="listbox" aria-label={label} className="ov-version-menu"
   onMouseDown={e=>e.preventDefault()}>
   {options.map((value,i)=><div key={value} id={id+'-'+i} role="option" title={value}
    aria-selected={saved===value} data-active={index===i} onClick={()=>finish(value)}>{value}</div>)}
  </div>,model.portalContainer)}
 </div>;
}
