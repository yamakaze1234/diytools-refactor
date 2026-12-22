import {VersionCombo} from './version-combo';
import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type ClipboardEvent,type KeyboardEvent,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {useVirtualizer,defaultRangeExtractor} from '@tanstack/react-virtual';
import {Autocomplete,AutocompleteContent,AutocompleteEmpty,AutocompleteInput,AutocompleteItem,AutocompleteList} from '@/components/reui/autocomplete';
import type {Row} from './editor-controls';
import {overviewTableTotals} from '../../public/workbench/overview-table-model.js';

const integers=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:0});
const precise=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const amount=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?integers.format(value):'—';
const normalize=(value:string)=>value.normalize('NFKC').replace(/[,，\s]/g,'');
const specialAddonTitle='独立加购（非维护表同步的数据）：独立保存于当前配置或本链接，不会同步改动输出源维护表及其他链接；绑定配件和价格后，销售端仍可正常勾选加购。';
type Draft={field:'price'|'rate'|'tax';index?:number;value:number}|null;
// 数据列：0=实际型号、1=数量；2=中间的配件类型列（只参与框选，不存数据）。
type Position={row:number;col:0|1|2};
/** 列在屏幕上的左右顺序：数量 0、配件类型 1、实际型号 2。 */
const visual=(col:number)=>col===1?0:col===2?1:2;
type RowSelection={slots:string[];anchor:string|null};

/** 简称框按实际宽度排字：先在一行里从 24px 往下缩，缩到 16px 还放不下就换成两行继续缩（最小 12px）。 */
function fitWidth(el:HTMLTextAreaElement|HTMLInputElement){
 if(!el.clientWidth)return;
 const css=getComputedStyle(el),padY=parseFloat(css.paddingTop)+parseFloat(css.paddingBottom);
 for(let size=24;size>=12;size--){
  const lines=size>=16?1:2;el.style.fontSize=size+'px';el.style.height=Math.ceil(size*1.25*lines+padY+2)+'px';
  if(el.scrollHeight<=el.clientHeight+1&&el.scrollWidth<=el.clientWidth+1)break;
 }
}

/** 11-30：简称框只是显示时折行，数据里不留换行——粘贴进来的换行当场换成空格，光标位置跟着挪。 */
function singleLine(el:HTMLTextAreaElement|HTMLInputElement){
 if(!/[\r\n]/.test(el.value))return;
 const caret=el.selectionStart??el.value.length,flat=(text:string)=>text.replace(/\s*[\r\n]+\s*/g,' ');
 const head=flat(el.value.slice(0,caret));el.value=flat(el.value);el.setSelectionRange(head.length,head.length);
}

/** 编辑以回车或失焦提交，取消或无效输入恢复最后一次已确认的值。 */
function CommitInput({value,label,className='',fallback='',numeric=false,onCommit,onDraft,onAdvance,fit=false,readLatest}:
 {value:unknown;label:string;className?:string;fallback?:string;numeric?:boolean;onCommit:(value:string)=>unknown;onDraft?:(value:number|null)=>void;onAdvance?:(direction:number)=>void;fit?:boolean;readLatest?:()=>string|undefined}){
 const node=useRef<HTMLInputElement&HTMLTextAreaElement>(null),before=useRef(''),cancelled=useRef(false),mouseSelect=useRef(false);
 const text=String(value??'');
 const advance=useRef(0),composing=useRef(false);
 const displayed=numeric?(value==null?'':amount(Number(value))):text;
 const latestDisplay=useRef(displayed);latestDisplay.current=displayed;
 // 同步读取后，迟到的相同投影不能重新全选，避免用户按 End 后追加变成整段替换。
 useLayoutEffect(()=>{
  const el=node.current;if(!el)return;
  if(el!==el.ownerDocument.activeElement)el.value=displayed;
  else if(fit&&text!==before.current&&el.value===before.current&&!composing.current){
   before.current=text;el.value=text;el.select();
  }
 },[displayed,fit,text]);
 // fit：字太长就按框的实际宽度缩小字号；框变宽变窄（窗口缩放、侧栏开合）也跟着重算，整句始终在框里。
 useLayoutEffect(()=>{
  const el=node.current;if(!fit||!el)return;
  let width=el.clientWidth;fitWidth(el);
  const view=el.ownerDocument.defaultView as (Window&typeof globalThis)|null;if(!view?.ResizeObserver)return;
  // 字号和高度变化也会触发观察器，仅在实际宽度变化后重新排字。
  const ro=new view.ResizeObserver(()=>{const next=el.clientWidth;if(next!==width){width=next;fitWidth(el);}});
  ro.observe(el);return()=>ro.disconnect();
 },[fit,displayed]);
 const Field=(fit?'textarea':'input') as 'input';
 return <Field ref={node} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}} className={className} {...(fit?{rows:1}:{})} onInput={fit?e=>{singleLine(e.currentTarget);fitWidth(e.currentTarget);}:undefined} aria-label={label} placeholder={fallback} inputMode={numeric?'decimal':undefined} defaultValue={displayed} data-ov-input-baseline={text}
  onPointerDown={e=>{mouseSelect.current=e.currentTarget!==e.currentTarget.ownerDocument.activeElement;}}
  onMouseUp={e=>{if(mouseSelect.current){e.preventDefault();e.currentTarget.select();mouseSelect.current=false;}}}
  onFocus={e=>{
   // Tab 会在下一帧前把焦点交给简称框，初始文字和提交基线必须来自同一次读取。
   const current=readLatest?.()??text;
   cancelled.current=false;before.current=current;e.currentTarget.value=current;e.currentTarget.select();
  }}
  onChange={e=>{const changed=normalize(e.currentTarget.value);onDraft?.(/^\d+(?:\.\d*)?$|^\.\d+$/.test(changed)&&Number.isFinite(Number(changed))?Number(changed):null);}}
  onKeyDown={e=>{if(e.nativeEvent.isComposing||!['Enter','Escape'].includes(e.key))return;e.preventDefault();cancelled.current=e.key==='Escape';advance.current=e.key==='Enter'?(e.shiftKey?-1:1):0;e.currentTarget.blur();}}
  onBlur={async e=>{const input=e.currentTarget,next=(fit?input.value.replace(/\s*[\r\n]+\s*/g,' '):input.value).trim(),direction=advance.current;advance.current=0;onDraft?.(null);
   let result:unknown=true;
   if(!cancelled.current&&next!==before.current){
    input.setAttribute('data-ov-commit-pending','');
    try{result=await onCommit(numeric?normalize(next):next);}
    finally{input.removeAttribute('data-ov-commit-pending');}
   }
   input.value=readLatest?.()??latestDisplay.current;if(fit)fitWidth(input);
   // 等异步写入和 React 局部绘制完成后，再进入同列下一条普通配件。
   if(result!==false&&direction&&onAdvance)requestAnimationFrame(()=>onAdvance(direction));
  }} />;
}

/** 总表与候选共用 ERP 标签；展示差异只在实际配件格中提示。 */
function ErpPartName({info}:{info:Row}){
 return <span className="ov-erp-name" title={info.raw||undefined}>
  {info.color&&<span className="ov-erp-color" data-color={info.color}>{info.color}</span>}
  <span>{info.main||'—'}</span>
  {info.tags?.map((tag:string)=><small key={tag} className="ov-erp-tag">{tag}</small>)}
  {info.spec&&<small className="ov-erp-spec">{info.spec}</small>}
  {info.missing&&<small className="ov-erp-spec">暂无 ERP 名称</small>}
  {info.issues?.length>0&&<small className="ov-erp-issue">⚠ {info.issues.join('；')}</small>}
 </span>;
}

const PartPicker=memo(function PartPicker({part,slot,c,model,initial,close}:{part:Row|null;slot:string;c:Row;model:Row;initial:string;close:()=>void}){
 const [query,setQuery]=useState<string>(part?.name||'');
 const [open,setOpen]=useState(false);
 const [erp,setErp]=useState<{query:string;rows:Row[];error:string}|null>(null);
 const [saving,setSaving]=useState(false);
 const pending=useRef(false);
 const hasPart=Boolean(part&&(part.name||part.goodsId||part.sourceId));
 useLayoutEffect(()=>{if(!open)setQuery(part?.name||'');},[part?.name,open]);
 // 先比较完整目录，再限制可见行数，避免漏掉目录后部的高库存配件。
 const rank=model.rankProductMatches;
 const existing=useMemo<Row[]>(()=>open?rank(model.catalog,query,slot):[],[rank,model.catalog,query,slot,open]);
 const erpSearch=model.erpSearch;
 useEffect(()=>{
  if(!open||query.trim().length<2||existing.length===50||!erpSearch)return;
  let current=true;
  const timer=setTimeout(async()=>{
   try{const rows=await erpSearch(query);if(current)setErp({query,rows,error:''});}
   catch{if(current)setErp({query,rows:[],error:'ERP 补充搜索暂不可用，可在 ERP 同步中设置连接。'});}
  },250);
  return()=>{current=false;clearTimeout(timer);};
 },[erpSearch,open,query,existing.length]);
 const matches=useMemo(()=>{
  if(!open||erp?.query!==query||!erp.rows.length||existing.length===50)return existing;
  const goods=new Set(model.catalog.map((row:Row)=>row.goodsId));
  return rank([...existing,...erp.rows.filter(row=>!goods.has(row.goodsId))],query,slot);
 },[existing,erp,query,slot,open,rank,model.catalog]);
 useLayoutEffect(()=>{setQuery(initial);setOpen(true);},[initial]);
 return <Autocomplete items={matches} filteredItems={matches} value={query} open={open} onOpenChange={(next,details)=>{
  // 清空后继续保留搜索框，方便直接输入新型号。
  if(!next&&(details.reason==='input-clear'||pending.current)){details.cancel();return;}
  setOpen(next);if(!next)close();
 }} onValueChange={(value,details)=>{
  setQuery(value);
  if(value===''&&hasPart&&details.reason==='input-change')model.clearActual(c.id,slot);
 }} itemToStringValue={(p:Row)=>p.name}>
 <AutocompleteInput render={<textarea rows={1} role="combobox"/>} className="ov-part-picker" size="sm" autoFocus
  aria-label={c.name+' '+slot+' 实际配件'} placeholder="搜索型号 / ERP ID" onFocus={e=>{model.activate(c.id);if(initial===part?.name)e.currentTarget.select();}} />
 <AutocompleteContent portalContainer={model.portalContainer} className="continuous-part-popup w-[min(650px,calc(100vw-2rem))]">
 {saving&&<small role="status">正在保存本店输出源…</small>}
 <AutocompleteEmpty>{erp?.query===query&&erp.error||'没有匹配配件，请调整关键词'}</AutocompleteEmpty><AutocompleteList>
 {(p:Row)=><AutocompleteItem key={p.sourceId} value={p} className={p.erpOnly?'ov-erp-candidate':undefined} onClick={async()=>{
  if(pending.current)return;
  if(!p.erpOnly){if(model.pick(c.id,slot,true,p.sourceId))close();return;}
  pending.current=true;setSaving(true);
  try{if(await model.adoptErp(c.id,slot,p))close();}
  finally{pending.current=false;setSaving(false);}
 }}>
 <div className="continuous-candidate"><strong><ErpPartName info={model.describePart(p,null,slot)}/></strong>
 <small>GoodID {p.goodsId||'未绑定'} · ERP ¥{amount(p.erp)}{p.erpOnly?' · 未建输出源，选中后创建':` · 含税 ¥${amount(p.tax)}`}</small>
 <span className="candidate-stock" data-stock-status={p.stock.status}>{p.stock.label}</span></div></AutocompleteItem>}
 </AutocompleteList></AutocompleteContent></Autocomplete>;
});

type AddonSegment={text:string;hidden:boolean};
/** 展示明细和加购初次单击全选；部分隐藏时，聚焦后仍编辑原始文案。 */
function EditableText({value,label,placeholder,onCommit,segments}:{value:string;label:string;placeholder?:string;onCommit:(value:string)=>void;segments?:AddonSegment[]}){
 const node=useRef<HTMLDivElement>(null),original=useRef(''),cancel=useRef(false),firstClick=useRef(false);
 const select=(element:HTMLElement)=>{const doc=element.ownerDocument,range=doc.createRange();range.selectNodeContents(element);const selection=doc.defaultView?.getSelection();selection?.removeAllRanges();selection?.addRange(range);};
 const updateText=useCallback((element:HTMLElement)=>{
  if(!segments){element.textContent=value;return;}
  const doc=element.ownerDocument;
  element.replaceChildren(...segments.map(({text,hidden})=>{
   if(!hidden)return doc.createTextNode(text);
   const span=doc.createElement('span');
   span.textContent=text;span.className='ov-addon-seg-hidden';span.title='当前机箱不支持此加购的主板板型，已自动隐藏';
   return span;
  }));
 },[value,segments]);
 useLayoutEffect(()=>{if(node.current&&node.current!==node.current.ownerDocument.activeElement)updateText(node.current);},[updateText]);
 return <div ref={node} role="textbox" tabIndex={0} aria-label={label} data-placeholder={placeholder} className="ov-editable" contentEditable="plaintext-only" data-ov-text-baseline={value.replace(/\s+/g,' ').trim()}
  onPointerDown={event=>{firstClick.current=event.currentTarget!==event.currentTarget.ownerDocument.activeElement;}}
  onMouseUp={event=>{if(firstClick.current){event.preventDefault();select(event.currentTarget);firstClick.current=false;}}}
  onFocus={event=>{original.current=value;cancel.current=false;if(segments)event.currentTarget.textContent=value;select(event.currentTarget);}}
  onKeyDown={event=>{if(!event.nativeEvent.isComposing&&['Enter','Escape'].includes(event.key)){event.preventDefault();cancel.current=event.key==='Escape';event.currentTarget.blur();}}}
  onBlur={event=>{const text=(event.currentTarget.innerText||'').replace(/\s+/g,' ').trim();
   updateText(event.currentTarget);
   if(!cancel.current&&text!==original.current)onCommit(text);
  }} />;
}

function DisplayPart({row,c,model,addons}:{row:Row;c:Row;model:Row;addons:boolean}){
 const part=row.part,slot=row.slot,name=part?.displayName||part?.name||'',hidden=part?.posterVisible===false;
 const [showEmpty,setShowEmpty]=useState(false),editor=useRef<HTMLDivElement>(null);
 useLayoutEffect(()=>{if(showEmpty)editor.current?.querySelector<HTMLElement>('[contenteditable]')?.focus();},[showEmpty]);
 const sourceAction=!model.templateRow&&(row.actual?.sourceId||row.actual?.goodsId||row.actual?.name||part?.sourceId||part?.goodsId||part?.name)&&
  <button className="ov-edit-source" onClick={()=>model.editSource(c.id,slot)}>修改输出源</button>;
 if(hidden)return <div className="ov-display-line"><span className="ov-missing">展示明细已隐藏</span><button onClick={()=>model.partField(c.id,slot,false,'posterVisible',true)}>恢复展示</button>{sourceAction}</div>;
 // 空描述有独立的添加入口，原有描述仍可隐藏或显示。
 const hasAddon=Boolean(String(part?.upgrade??'').trim());
 const bracketed=/^【[\s\S]*】$/.test(String(part?.upgrade??'').trim());
 const auto=hasAddon&&part.overviewAddonHidden!==true?row.addonAuto:null;
 const collapsed=auto?.mode==='collapsed',forced=auto?.mode==='forced';
 const addonVisible=addons&&!collapsed&&(hasAddon?part.overviewAddonHidden!==true:showEmpty);
 const status=addonVisible?row.addonStatus:null;
 const unbound=status?.kind==='unbound',special=status?.kind==='special',loss=status?.lossOver50;
 const stateClass=loss?' ov-addon-loss':special?' ov-addon-special':unbound?' ov-addon-unbound':'';
 const editSpecial=()=>model.editSpecialAddon(c.id,slot);
 const shift=addonVisible&&!model.templateRow?model.inlinePriceShift?.(c.id,slot):null;
 const shortReason=auto?.memory&&!auto.memoryConfirmed?'2条内存重复升级':'主板机箱不兼容';
 const reasons=[
  auto?.memory&&!auto.memoryConfirmed&&'本配置已有 2 条内存，双条升级文案已自动隐藏。',
  auto?.hardware&&!auto.hardwareConfirmed&&'当前机箱不支持加购选项对应的主板板型，已自动隐藏不兼容项。',
 ].filter(Boolean).join('\n');
 const autoTitle=forced?'已手动打开显示，将输出到配置图与销售':auto?[reasons,part.upgrade].join('\n'):undefined;
 return <><div className="ov-display-line">
  <div className="ov-display-name"><EditableText value={name} placeholder="填写展示明细" label={slot+'展示明细'} onCommit={value=>model.partField(c.id,slot,false,'displayName',value)}/>
  {part?.qty>1&&<small>×{part.qty}</small>}</div>
  {(name||part?.upgrade)&&<button onClick={()=>model.partField(c.id,slot,false,'posterVisible',false)}>隐藏展示配件</button>}
  {!addons&&sourceAction}
 </div>
 {addons&&<div className={'ov-addon-line'+(auto?' ov-addon-auto-line':'')}>
  {collapsed&&<div className="ov-addon-collapsed" title={autoTitle}>⚠ {shortReason}·自动隐藏 · {part.upgrade}</div>}
  {addonVisible&&<div className={'ov-addon ov-addon-bracket'+(forced?' ov-addon-forced':'')+stateClass} ref={editor} title={status?.title||autoTitle}>
    {(loss||unbound)&&!model.templateRow?<button type="button" className="ov-addon-tag" onClick={editSpecial}
      title={status.title}>{loss?`⚠ 独立亏¥${Number((status.lossCents/100).toFixed(2))}`:'⚠ 仅文案'}</button>:
      special&&<span className="ov-addon-tag" title={status.title}>独立</span>}
    {!bracketed&&<span className="ov-bracket">【</span>}<EditableText value={hasAddon?part.upgrade:''} label={slot+'加购'} placeholder="填写加购描述" segments={auto?.segments}
      onCommit={value=>{setShowEmpty(false);model.partField(c.id,slot,false,'upgrade',value);}}/>{!bracketed&&<span className="ov-bracket">】</span>}
  </div>}
  <span className="ov-addon-apply">
   {sourceAction}
   {!model.templateRow&&(part?.sourceId||part?.goodsId||part?.name)&&<button type="button" className={unbound?'ov-addon-fix-btn':'ov-addon-special-btn'} title={specialAddonTitle} onClick={editSpecial}>
    {unbound?'补绑独立':hasAddon?'独立加购':'＋独立加购'}</button>}
   {!model.templateRow&&addonVisible&&hasAddon&&<><button onClick={()=>model.upgradeScope(c.id,slot,'link')}>本链接</button><button className="ov-addon-apply-all" onClick={()=>model.upgradeScope(c.id,slot,'all')}>全局</button></>}
   {auto&&<button type="button" className={forced?'ov-addon-auto-revert':'ov-addon-auto-btn'} onClick={()=>model.toggleAutoHiddenAddon(c.id,slot,!forced)}>
    {forced?'恢复自动隐藏':collapsed?'打开隐藏':'显示全部'}</button>}
   {!collapsed&&<button type="button" className="ov-addon-hide-btn" onClick={()=>{if(!hasAddon)setShowEmpty(v=>!v);else model.partField(c.id,slot,false,'overviewAddonHidden',addonVisible);}}>
     {hasAddon?(addonVisible?'隐藏加购':'显示加购'):(showEmpty?'收起输入框':'添加加购')}</button>}
  </span>
 </div>}
 {special&&<div className="ov-addon-special-meta" data-loss={loss||undefined}>{status.summary}</div>}
 {/* 提示只随本次内联提交显示，三种动作都使用当前配置行的草稿。 */}
 {shift&&<div className="ov-addon-inline-shift" role="status"><span>{shift.name} · ¥{shift.previous/100} → ¥{shift.priceCents/100}</span>
  <div>{([['single','转本套独立'],['link','转独立并同步本链接'],['dismiss','保持仅文案']] as const).map(([action,label])=>
   <button key={action} type="button" onClick={()=>model.applyInlinePriceShift(c.id,slot,action)}>{label}</button>)}</div>
 </div>}</>;
}

function AddonAuditBar({c,model}:{c:Row;model:Row}){
 const alerts=c.addonAlerts;
 if(!alerts?.firstSlot)return null;
 const {lossSlots,firstSlot,details}=alerts,hasLoss=lossSlots.length>0;
 return <div className="ov-addon-audit-bar" data-loss={hasLoss||undefined} role="status">
  <span><strong>⚠ 本配置加购提醒：</strong>{details}</span>
  {!model.templateRow&&<button type="button" onClick={()=>model.editSpecialAddon(c.id,firstSlot)}>{hasLoss?`调整「${firstSlot}」独立价`:`补绑「${firstSlot}」`}</button>}
 </div>;
}

function HeadLine({c,model,draft,onDraft,actual,addons,view,mobile=false}:{c:Row;model:Row;draft:Draft;onDraft:(draft:Draft)=>void;actual:boolean;addons?:boolean;view?:ViewToggles;mobile?:boolean}){
 const raw=draft?.field==='tax'&&c.raw.tax!=null?{...c.raw,tax:c.raw.tax+(draft.value-(c.rows[draft.index!].actual?.tax??0))*(c.rows[draft.index!].actual?.qty??1)}:c.raw;
 const current=overviewTableTotals(c,raw,c.pricing,{price:draft?.field==='price'?draft.value:undefined,rate:draft?.field==='rate'&&draft.value<=30?draft.value:undefined});
 const rate=draft?.field==='rate'&&draft.value<=30?draft.value:c.totals.rate;
 const terms=c.pricing.term>0, allSame=model.configs.every((config:Row)=>config.loading||config.id===c.id||config.totals.rate===c.totals.rate);
 const showCosts=model.showCosts!==false;
 const summaries=showCosts?[['ERP总价',current.erp,'cost'],['含税总价',current.tax,'cost'],[rate+'%+100',current.fee,'fee'],['核算利润',current.taxProfit,'profit'],['ERP利润',current.erpProfit,'profit']]:[];
 const styles=(_:unknown,value:unknown,type:unknown)=>'ov-sum ov-'+type+(type==='profit'&&Number(value)<0?' ov-loss':'');
 // 11-29：显示开关（实际配件、显示加购）和整链设置（分期、取 99）放进每套配置的黑色区，和运营费率在一起；
 // 显示开关对全部配置生效，整链设置对整条链接生效，任意一套里点都一样。
 const toggles=view&&<div className="ov-view-toggles">
  <label><input type="checkbox" checked={actual} onChange={e=>view.setActual(e.currentTarget.checked)}/>实际配件</label>
  <label><input type="checkbox" checked={!!addons} onChange={e=>view.setAddons(e.currentTarget.checked)}/>显示加购</label>
  {!model.templateRow&&<><label title={model.term===null?'当前链接分期设置不一致':'整链开启按 24 期、到手价 10% 计算'}><input type="checkbox" disabled={model.loading} checked={model.term>0} onChange={e=>model.installment(e.currentTarget.checked)}/>整链分期（10%）</label>
  <label className="ov-price99"><input type="checkbox" disabled={model.loading} checked={model.price99On} onChange={e=>model.price99(e.currentTarget.checked)}/>整链取 99</label></>}
 </div>;
 const controls=<div className="ov-controls">{showCosts&&<div><label>运营费率 <CommitInput value={c.totals.rate} label={c.name+'运营费率'} className="ov-rate" onCommit={value=>model.fee(c.id,value)} onDraft={value=>onDraft(value==null?null:{field:'rate',value})}/>%</label>
  {!model.templateRow&&<button disabled={allSame||model.loading} onClick={()=>model.fee(c.id,c.totals.rate,true)}>应用全部</button>}
  {/* 分期手续费跟在「应用全部」右边，开分期时表头不再多出一行。 */}
  {terms&&<small className="ov-interest">分期手续费 −{amount(current.interest)}</small>}</div>}
  {toggles}</div>;
 const titleBar=<div className="ov-title-bar">{!actual&&!mobile&&controls}
    <div className="ov-config-badge"><label>{!model.templateRow&&<input type="checkbox" aria-label={'选择'+c.name} checked={c.selected} onChange={e=>model.select(c.id,e.currentTarget.checked)}/>}{c.name}</label>
    <VersionCombo key={c.id} c={c} model={model}/></div><CommitInput value={c.shortName||c.name} label={c.name+'简称'} className="ov-short-name" fit readLatest={()=>model.readShortName(c.id)} onCommit={value=>model.field(c.id,'shortName',value)}/>
    {c.memoryHint&&<strong className="memory-hint" title={c.memoryHint}>⚠ {c.memoryHint}</strong>}
   </div>;
 const priceLabel=<>到手价<span className="ov-price-tags">{terms?' · 分期':''}{c.overviewPrice99?' · 99':''}</span></>;
 const profit=(label:unknown,value:unknown)=>label==='核算利润'||label==='ERP利润'?<CommitInput numeric className="ov-profit-input" value={value} label={c.name+label} onCommit={text=>model.targetProfit(c.id,label==='核算利润'?'tax':'erp',text)}/>:amount(value);
 const price=<span className="ov-price-box"><CommitInput numeric value={c.price} label={c.name+'到手价'} onCommit={value=>model.field(c.id,'price',value)}
  onDraft={value=>onDraft(value==null?null:{field:'price',value})}/><span className="ov-price-step"><button aria-label={c.name+'到手价增加100'} onClick={()=>model.priceStep(c.id,100)}>▲</button><button aria-label={c.name+'到手价减少100'} onClick={()=>model.priceStep(c.id,-100)}>▼</button></span></span>;
 if(mobile)return <div className="ov-mobile-head">{titleBar}{controls}<dl className="ov-mobile-sums">
  {summaries.map(([label,value,type])=><div key={String(label)} className={styles(label,value,type)}><dt>{label}</dt><dd>{profit(label,value)}</dd></div>)}
  <div className="ov-sum ov-price"><dt>{priceLabel}</dt><dd>{price}</dd></div>
 </dl></div>;
 return <thead>
  <tr className="ov-sum-labels">{summaries.map(([label,value,type])=><th key={String(label)} className={styles(label,value,type)}>{label}</th>)}
  <th className="ov-sum ov-price" colSpan={showCosts?1:4}>{priceLabel}</th>
  {actual&&<th rowSpan={2} className="ov-dark">{controls}</th>}
  <th rowSpan={2} className="ov-dark ov-title">{titleBar}</th></tr>
  <tr className="ov-sum-values">{summaries.map(([label,value,type])=><td key={String(label)} className={styles(label,value,type)}>{profit(label,value)}</td>)}
   <td className="ov-sum ov-price" colSpan={showCosts?1:4}>{price}</td></tr>
  <tr className="ov-columns">{showCosts&&<><th>ERP 单价</th><th>含税单价</th></>}<th>GoodID</th><th>库存</th><th>数量</th><th>配件</th>
   {actual&&<th className="ov-name-column">实际配件</th>}<th className="ov-name-column ov-display-head">展示明细</th></tr>
 </thead>;
}

type ViewToggles={setActual:(value:boolean)=>void;setAddons:(value:boolean)=>void};
const ConfigTable=memo(function ConfigTable({c,model,actual,addons,selections,view}:{c:Row;model:Row;actual:boolean;addons:boolean;selections:Map<string,RowSelection>;view?:ViewToggles}){
 // 仅保留槽位身份，不保留配置文档或DOM；离屏卸载后仍可恢复行选区。
 const cached=selections.get(c.id);
 const [selectedSlots,setSelectedSlots]=useState<string[]>(()=>cached?.slots||[]);
 const selected=c.rows.filter((row:Row)=>selectedSlots.includes(row.slot)).map((row:Row)=>row.index) as number[];
 const rowAnchor=useRef<string|null>(cached?.anchor??c.rows[0]?.slot??null);
 const setSelected=(update:number[]|((old:number[])=>number[]))=>{
  const indexes=typeof update==='function'?update(selected):update;
  const slots=c.rows.filter((row:Row)=>indexes.includes(row.index)).map((row:Row)=>row.slot) as string[];
  selections.set(c.id,{slots,anchor:selections.get(c.id)?.anchor||null});setSelectedSlots(slots);
 };
 const [draft,setDraft]=useState<Draft>(null);
 const [range,setRange]=useState<{anchor:Position;end:Position}|null>(null);
 const [copied,setCopied]=useState<{top:number;bottom:number;vl:number;vr:number}|null>(null);
 const [picker,setPicker]=useState<{row:number;input:string}|null>(null);
 const dragging=useRef(false),table=useRef<HTMLTableElement>(null);
 const advance=(index:number,column:string,direction:number)=>{
  const rows=table.current?.tBodies[0]?.rows;if(!rows)return;
  for(let next=index+direction;next>=0&&next<rows.length;next+=direction){
   const part=c.rows[next].actual;
   if(!part||part.specialComponent||!part.name&&!part.goodsId&&!part.sourceId)continue;
   const input=rows[next].querySelector<HTMLInputElement>(column);
   if(input){input.focus({preventScroll:true});input.select();input.scrollIntoView({block:'nearest'});return;}
  }
 };
 const position=(target:HTMLElement)=>{const td=target.closest<HTMLElement>('[data-ov-cell]');return td?{row:Number(td.dataset.ovRow),col:Number(td.dataset.ovCell) as 0|1|2}:null;};
 // 11-29：框选按屏幕顺序（数量 → 配件类型 → 型号）连成一块；复制粘贴仍只取数量和型号两列。
 const vbox=range&&{top:Math.min(range.anchor.row,range.end.row),bottom:Math.max(range.anchor.row,range.end.row),vl:Math.min(visual(range.anchor.col),visual(range.end.col)),vr:Math.max(visual(range.anchor.col),visual(range.end.col))};
 const bounds=vbox&&(vbox.vl===0||vbox.vr===2)?{top:vbox.top,bottom:vbox.bottom,left:vbox.vr===2?0:1,right:vbox.vl===0?1:0}:null;

 // 复制框随来源选区保留；别处复制或 Escape 时清除，支持连续粘贴。
 // 桌面程序里工作台在 iframe 中、React 宿主在外层窗口，事件只在表格所在的文档里冒泡，监听必须挂在 ownerDocument 上。
 useEffect(()=>{
  const doc=table.current?.ownerDocument??document;
  const clear=(event:Event)=>{if(event.type==='keydown'&&(event as globalThis.KeyboardEvent).key!=='Escape')return;if(event.type!=='copy'||!table.current?.contains(event.target as Node)||!event.defaultPrevented)setCopied(null);};
  doc.addEventListener('copy',clear);doc.addEventListener('keydown',clear);
  return()=>{doc.removeEventListener('copy',clear);doc.removeEventListener('keydown',clear);};
 },[]);
 // 选中框只留在当前操作的那套配置里：别的配置被激活后，这里的选区清掉（复制框不受影响，仍可连续粘贴）。
 useEffect(()=>{if(model.active!==c.id)setRange(null);},[model.active,c.id]);
 function focusCell(pos:Position){
  table.current?.querySelector<HTMLElement>('[data-ov-row="'+pos.row+'"][data-ov-cell="'+pos.col+'"]')?.focus({preventScroll:true});
 }
 function startEditing(pos:Position,value?:string){
  if(pos.col===2)return;
  if(pos.col===0)setPicker({row:pos.row,input:value??c.rows[pos.row].actual?.name??''});
  else{
   const input=table.current?.querySelector<HTMLInputElement>('[data-ov-row="'+pos.row+'"][data-ov-cell="1"] input');
   if(input){input.focus();if(value!==undefined)input.value=value;}
  }
 }
 function onGridKey(e:KeyboardEvent<HTMLTableElement>){
  const target=e.target as HTMLElement;
  const pos=position(target);
  if(!pos||target.closest('input,textarea,select,[contenteditable="true"]')||e.ctrlKey||e.metaKey||e.altKey||e.nativeEvent.isComposing)return;
  // 配件类型按钮只接管方向键，保留 Enter/空格的原生选行行为。
  if(target.closest('button')&&!e.key.startsWith('Arrow'))return;
  // 清空复用网格粘贴的事务和撤销记录，编辑框内按键照常输入。
  if(e.key==='Backspace'||e.key==='Delete'){
   e.preventDefault();
   if(pos.col===2&&!bounds)return;
   const box=bounds&&pos.row>=bounds.top&&pos.row<=bounds.bottom&&(pos.col===2||pos.col>=bounds.left&&pos.col<=bounds.right)?
    bounds:{top:pos.row,bottom:pos.row,left:pos.col as 0|1,right:pos.col as 0|1};
   const row=Array<string>(box.right-box.left+1).fill(' ').join('\t');
   model.pasteActual(c.id,box.top,box.left,Array<string>(box.bottom-box.top+1).fill(row).join('\n'));
   return;
  }
  const delta:Record<string,[number,number]>={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,1],ArrowRight:[0,-1]};
  const move=delta[e.key];
  if(move){e.preventDefault();const order=[1,2,0] as const,v=Math.max(0,Math.min(actual?2:1,visual(pos.col)-move[1]));
   const next={row:Math.max(0,Math.min(c.rows.length-1,pos.row+move[0])),col:order[v]};
   setRange(old=>({anchor:e.shiftKey&&old?old.anchor:next,end:next}));focusCell(next);
  }else if(e.key==='Process'&&pos.col===0){
   // 中文输入法起笔：先打开搜索框，让拼音直接落进框里。
   startEditing(pos,'');
  }else if(e.key==='Enter'||e.key==='F2'||e.key.length===1&&(pos.col===0||/^\d$/.test(e.key))){
   e.preventDefault();startEditing(pos,e.key.length===1?e.key:undefined);
  }
 }
 function copy(e:ClipboardEvent){
  const target=e.target as HTMLElement;
  if(target.matches('input,textarea,select'))return;
  const row=target.closest<HTMLElement>('[data-row-slot]');
  // 只框了配件类型列：等同于选中这几行，按整行复制。11-30：焦点须在配件类型列（按钮或格子）上，卡片里别的按钮上按 Ctrl+C 不接管。
  const slotRows=!bounds&&vbox&&(row||position(target)?.col===2)?c.rows.slice(vbox.top,vbox.bottom+1).map((item:Row)=>item.index):null;
  if(row||slotRows){
   setCopied(null);
   const payload=model.copy(c.id,slotRows&&(!row||slotRows.length>1)?slotRows:selected.length?selected:[Number(row!.dataset.rowSlot)]);
   if(!payload)return;
   e.preventDefault();e.clipboardData.setData('application/x-diy-workbench-rows',JSON.stringify(payload));
   e.clipboardData.setData('text/plain',payload.rows.map((item:Row)=>[item.actual?.name||'',item.actual?.qty??1].join('\t')).join('\r\n'));
  }else if(position(target)&&bounds){
   e.preventDefault();
   const data=c.rows.slice(bounds.top,bounds.bottom+1).map((item:Row)=>[item.actual?.name||'',item.actual?.qty??1].slice(bounds.left,bounds.right+1).join('\t'));
   e.clipboardData.setData('text/plain',data.join('\r\n'));
   const cells=c.rows.slice(bounds.top,bounds.bottom+1).map((item:Row)=>[model.clipboardPart(item.actual),item.actual?.qty??1].slice(bounds.left,bounds.right+1));
   e.clipboardData.setData('application/x-diy-workbench-cells',JSON.stringify({text:data.join('\r\n'),cells}));
   setCopied({...vbox!});
  }
 }
 // 粘贴文本：工作台内部复制带输出源 ID 时按 ID 精确对应，外部（Excel / WPS）按文本匹配。
 function pasteText(e:ClipboardEvent,row:number,col:number){
  e.preventDefault();let text=e.clipboardData.getData('text/plain');
  // 11-29：Windows 剪贴板会改换行符/去掉末尾换行，按规整后的文本比对，避免跨链接粘贴时退回按名称匹配（同名货源会报「无法唯一匹配」）。
  const same=(a:string,b:string)=>a.replace(/\r\n?/g,'\n').replace(/\n+$/,'')===b.replace(/\r\n?/g,'\n').replace(/\n+$/,'');
  let cells:unknown[][]|undefined;
  try{
   const payload=JSON.parse(e.clipboardData.getData('application/x-diy-workbench-cells'));
   if(typeof payload.text==='string'&&same(payload.text,text)){
    if(Array.isArray(payload.cells)&&payload.cells.length&&payload.cells.every(Array.isArray))cells=payload.cells;
    else if(typeof payload.sourceText==='string')text=payload.sourceText;
   }
  }catch{}
  model.pasteActual(c.id,row,col,text,cells);
 }
 function paste(e:ClipboardEvent){
  const target=e.target as HTMLElement;
  if(target.matches('input,textarea,select'))return;
  const pos=position(target),row=target.closest<HTMLElement>('[data-row-slot]');
  const slotIndex=row?Number(row.dataset.rowSlot):pos?.col===2?c.rows[pos.row]?.index:undefined;
  if(pos&&pos.col!==2&&!row)pasteText(e,pos.row,pos.col);
  else if(slotIndex!==undefined){
   const raw=e.clipboardData.getData('application/x-diy-workbench-rows');
   if(raw){e.preventDefault();try{model.paste(c.id,slotIndex,JSON.parse(raw));}catch{model.notice('剪贴板配件数据无效');}}
   // 配件标题格按型号格处理：单列粘型号，两列粘型号和数量。
   else if(e.clipboardData.getData('text/plain'))pasteText(e,slotIndex,0);
  }
 }
 // 逻辑列顺序为型号、数量，画面顺序相反；配件标题属于两者之间的连续选区。
 const selectionProps=(row:number,col:number)=>{
  const v=visual(col),inside=(box:typeof copied)=>box&&row>=box.top&&row<=box.bottom&&v>=box.vl&&v<=box.vr;
  const selectedCell=inside(vbox),copiedCell=inside(copied);
  const edge=(box:NonNullable<typeof copied>,side:string)=>side==='t'?row===box.top:side==='b'?row===box.bottom:side==='l'?v===box.vl:v===box.vr;
  return {'data-ov-selected':selectedCell||undefined,...Object.fromEntries(['t','b','l','r'].map(side=>['data-sel-'+side,selectedCell&&edge(vbox!,side)||undefined])),
   'data-cp':copiedCell||undefined,...Object.fromEntries(['t','b','l','r'].map(side=>['data-cp-'+side,copiedCell&&edge(copied!,side)||undefined]))};
 };
 const gridProps=(row:number,col:0|1)=>({'data-ov-cell':col,'data-ov-row':row,tabIndex:0,...selectionProps(row,col)});
 const benefits=model.configurationBenefits?.(c)??[];
 return <section className="ov-config" data-continuous-config={c.id} data-active={model.active===c.id||undefined}
  onFocusCapture={()=>model.activate(c.id)} onCopy={copy} onPaste={paste}>
  {/* 单套提醒和价格页使用相同明细，恢复也回到原业务检查点。 */}
  {!model.templateRow&&model.showCosts!==false&&c.taxOverrides?.length>0&&<div className="ov-tax-reminder"><strong>本套单独核算价：{c.taxOverrides.length} 项</strong>
   <span>{c.taxOverrides.map((line:any)=>`${line.slot} ${line.value} / 共用 ${line.base??'待补基准'}`).join('；')}</span>
   <button type="button" onClick={()=>model.restoreTaxes(c.id)}>恢复本套共用价</button></div>}
  <AddonAuditBar c={c} model={model}/>
  <HeadLine c={c} model={model} draft={draft} onDraft={setDraft} actual={actual} addons={addons} view={view} mobile/>
  {benefits.length>0&&<section className="addon-pack-overview"><strong>福利点</strong>
   {benefits.map((text:string,i:number)=><p key={i}>{text}</p>)}
  </section>}
  <table ref={table} className="ov-table" aria-label={c.name+'配置总表'}
   onPointerDown={e=>{
    const target=e.target as HTMLElement,pos=position(target);
    model.activate(c.id);
    if(!pos||target.closest('input,textarea,button')&&pos.col!==2)return;
    // 配件类型列：按钮照常获得焦点（单击仍是选中整行），同时作为框选起点，拖到数量/型号列就连成一块。
    if(pos.col!==2){e.preventDefault();focusCell(pos);}
    dragging.current=true;
    // 11-30：Shift+点配件类型＝选连续几行，选框也只框配件类型列（和要复制的整行一致），不再和别的列的旧选框拼成一块。
    setRange(old=>({anchor:e.shiftKey&&old?(pos.col===2?{row:old.anchor.row,col:2}:old.anchor):pos,end:pos}));
   }}
   onPointerMove={e=>{
    if(!dragging.current||!(e.buttons&1))return;
    const pos=position(e.target as HTMLElement);if(pos){setRange(old=>old?{anchor:old.anchor,end:pos}:{anchor:pos,end:pos});if(pos.col!==2)focusCell(pos);}
   }} onPointerUp={()=>{dragging.current=false;}} onPointerCancel={()=>{dragging.current=false;}}
   onDoubleClick={e=>{const pos=position(e.target as HTMLElement);if(pos)startEditing(pos);}}
   onKeyDown={onGridKey}>
   <colgroup>{model.showCosts!==false&&<col className="ov-unit" span={2}/>}<col className="ov-good"/><col className="ov-stock"/><col className="ov-qty"/><col className="ov-slot"/>
    {actual&&<col className="ov-actual-col"/>}<col/></colgroup>
   <HeadLine c={c} model={model} draft={draft} onDraft={setDraft} actual={actual} addons={addons} view={view}/>
   <tbody>{c.rows.map((row:Row,index:number)=>{
    const part=row.actual,stock=part?.name||part?.goodsId||part?.specialComponent?model.stock(part):null;
    const manualTax=part&&model.manualTax?.(part);
    const changed=part&&model.different(part),global=part&&model.globalTax(part),base=changed?model.baseTax(part):null,baseline=base??part?.tax;
    const taxDraft=draft?.field==='tax'&&draft.index===index?draft.value:undefined;
    const taxDifferent=taxDraft===undefined?changed:taxDraft!==(base??part?.tax);
    const label=c.name+' '+row.slot;
    const qty=part?.qty??1,subtotal=qty>1,shownTax=taxDraft??part?.tax;
    // 单价和乘数分开排，含税单价复用原输入框和提交逻辑。
    const multiplier=<span>× {qty}</span>;
    const taxUnit=!model.templateRow&&part?.goodsId&&stock?.status!=='special'?<CommitInput className="ov-tax-input" value={part.tax} label={label+'含税单价'} numeric
       onCommit={value=>model.tax(c.id,row.slot,value)} onAdvance={direction=>advance(index,'.ov-tax-input',direction)} onDraft={value=>setDraft(value==null?null:{field:'tax',index,value})}/>:amount(part?.specialComponent?0:part?.tax);
    return <tr key={row.slot} className={[row.slot==='风扇'?'ov-divider':'',subtotal?'ov-multiple-qty':''].filter(Boolean).join(' ')}>
     {model.showCosts!==false&&<><td className="ov-number" data-metric="ERP 单价">{subtotal?<><span className="ov-line-total">{amount(typeof part?.erp==='number'?part.erp*qty:null)}</span><span className="ov-line-calc"><span>{amount(part?.erp)}</span>{multiplier}</span></>:amount(part?.erp)}</td>
     <td className={'ov-number ov-tax'+(taxDifferent||global||manualTax?' ov-tax-changed':'')+(global?' ov-tax-global-changed':'')} data-metric="含税单价" title={manualTax?'店铺手动核算价，同步成本表时保留':global?'全局改价：原价 '+amount(global.base)+' → '+amount(global.value)+' · '+new Date(global.at).toLocaleString('zh-CN'):taxDifferent?'原含税单价 '+(baseline==null?'—':precise.format(baseline)):undefined}>
      {subtotal&&<span className="ov-line-total">{amount(typeof shownTax==='number'?shownTax*qty:null)}</span>}
      {subtotal?<span className="ov-line-calc"><span>{taxUnit}</span>{multiplier}</span>:<span>{taxUnit}</span>}
      {manualTax&&<span className="ov-manual-tax-tag">手动价 · 同步保留</span>}
      {!model.templateRow&&(taxDifferent||global)&&<div className="ov-tax-actions">{taxDifferent&&<><button className="ov-tax-global" onClick={()=>model.taxGlobal(c.id,row.slot)}>全局</button><button className="ov-tax-global ov-tax-reset" onClick={()=>model.taxReset(c.id,row.slot)}>恢复</button></>}{global&&<><span className="ov-tax-global-tag">全局</span><button className="ov-tax-global ov-tax-reset" onClick={()=>model.taxGlobalRestore(c.id,row.slot)}>全局恢复</button></>}</div>}
     </td></>}
     <td className="ov-number" data-metric="GoodID">{part?.goodsId||'—'}</td>
     <td className={'ov-number'+(stock?.status==='out'&&!stock.incomingLabel?' ov-stock-out':'')} data-metric="库存" title={stock?.detail}>{stock?.status==='special'?'—':stock?.value==null?(stock?'未知':'—'):amount(stock.value)}{stock?.incomingLabel&&<small className="ov-stock-incoming">{stock.incomingLabel}</small>}</td>
     <td className="ov-number ov-quantity" data-metric="数量" {...gridProps(index,1)}>
      <CommitInput value={part?.qty??1} label={label+'实际数量'} numeric onCommit={value=>model.partField(c.id,row.slot,true,'qty',value)} onAdvance={direction=>advance(index,'.ov-quantity input',direction)}/>
     </td>
     <th scope="row" data-ov-cell={2} data-ov-row={index} tabIndex={-1} {...selectionProps(index,2)}><button type="button" data-row-slot={row.index} aria-pressed={selected.includes(row.index)} onClick={e=>{
      const anchor=c.rows.find((item:Row)=>item.slot===rowAnchor.current)?.index??row.index;
      setSelected(old=>e.shiftKey?c.rows.filter((item:Row)=>item.index>=Math.min(anchor,row.index)&&item.index<=Math.max(anchor,row.index)).map((item:Row)=>item.index):e.ctrlKey||e.metaKey?old.includes(row.index)?old.filter(i=>i!==row.index):[...old,row.index]:[row.index]);
      if(!e.shiftKey){rowAnchor.current=row.slot;const saved=selections.get(c.id);if(saved)saved.anchor=row.slot;}
     }}>{row.slot}</button></th>
     {actual&&<td className="ov-actual" aria-label={label+' 实际配件'} {...gridProps(index,0)}>
      {picker?.row===index?<PartPicker part={part} slot={row.slot} c={c} model={model} initial={picker.input} close={()=>{setPicker(null);requestAnimationFrame(()=>{const doc=table.current?.ownerDocument,active=doc?.activeElement;if(!active||active===doc?.body)focusCell({row:index,col:0});});}}/>:<span className={part?.name?'ov-actual-name':'ov-missing'}><ErpPartName info={model.describePart(part,row.part,row.slot)}/></span>}
     </td>}
     <td className="ov-display"><DisplayPart row={row} c={c} model={model} addons={addons}/></td>
    </tr>;
   })}</tbody>
  </table>
  <div className="ov-row-tools">
   <button className="ov-add-row" aria-label={c.name+' 新增配件'} onClick={()=>model.addRow(c.id)}>＋ 增加配件</button>
   <button onClick={()=>model.removeLastRow(c.id)}>－ 减少配件</button>
   {!model.templateRow&&<CountButton label="批量设定配件数" unit="行" prefix="每套配件" initial={c.rows.filter((row:Row)=>/^配件\d/.test(String(row.slot))).length} min={0} max={20} title="本链接每套配置的配件行都调成 N 行；减少时从最后一行起删" onApply={n=>model.setRowsAll(n)}/>}
   <span className="ov-row-tools-gap"><ConfigNotices c={c}/></span>
   {!model.templateRow&&<><button onClick={()=>model.duplicate(c.id)}>复制当前配置</button>
   <button onClick={()=>model.insertBlank(c.id)}>＋ 插入空白配置</button>
   <button className="ov-delete-config" onClick={()=>model.remove(c.id)}>删除当前配置</button>
   <CountButton label="批量设定配置数" unit="套" prefix="本链接共" initial={model.configCount||1} min={1} max={60} title="不足的在链接末尾补空白配置；多出的从末尾起移入回收站" onApply={n=>model.setConfigCount(c.id,n)}/></>}
  </div>
 </section>;
});

/** 11-29：点开后就地输入一个数，回车或「确定」执行，Esc 取消；不弹窗。 */
function CountButton({label,prefix,unit,initial,min,max,title,onApply}:{label:string;prefix:string;unit:string;initial:number;min:number;max:number;title:string;onApply:(value:number)=>unknown}){
 const [open,setOpen]=useState(false),[value,setValue]=useState(String(initial)),[error,setError]=useState('');
 if(!open)return <button type="button" title={title} onClick={()=>{setValue(String(initial));setError('');setOpen(true);}}>{label}</button>;
 // 11-30：超出范围或不是整数时就地提示，不再点了没反应。
 const apply=()=>{const n=Number(value);if(value.trim()===''||!Number.isInteger(n)||n<min||n>max){setError(`请输入 ${min}–${max} 的整数`);return;}setOpen(false);onApply(n);};
 return <span className="ov-count-form" title={title}>
  <span>{prefix}</span>
  <input type="number" aria-label={label} aria-invalid={error?true:undefined} min={min} max={max} value={value} autoFocus onFocus={e=>e.currentTarget.select()}
   onChange={e=>{setValue(e.currentTarget.value);setError('');}} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();apply();}else if(e.key==='Escape'){e.preventDefault();setOpen(false);}}}/>
  <span>{unit}</span>
  <button type="button" className="ov-count-ok" onClick={apply}>确定</button>
  <button type="button" onClick={()=>setOpen(false)}>取消</button>
  {error&&<span className="ov-count-error" role="alert">{error}</span>}
 </span>;
}

/** 卡片底部提示：原来每条单独占一行（展示、实际各一行），现在合并成工具条中间的提示条，点名缺资料的配件。 */
function ConfigNotices({c}:{c:Row}){
 const merged=new Map<string,{status:string;labels:string[];text:string}>();
 for(const issue of (c.hardwareIssues||[]) as Row[]){
  const parts=(issue.parts||[]) as Row[];
  // 展示名和实际名常不同，按配件 ID 合并；名字取较短的那个（一般是 ERP 名）。
  const key=issue.status+'|'+(parts.length?parts.map(p=>p.slot+p.goodsId).join(','):String(issue.message)),old=merged.get(key);
  const text=issue.status==='unknown'&&parts.length?'缺板型资料：'+parts.map(p=>p.slot+'「'+p.name+'」').join('、')+'，在「维护」里补上后自动消失':String(issue.message);
  if(old){old.labels.push(String(issue.label));if(text.length<old.text.length)old.text=text;}else merged.set(key,{status:String(issue.status),labels:[String(issue.label)],text});
 }
 const notes=[...merged.values()].map(n=>({tone:n.status==='error'?'error':'warn',text:(n.labels.length>1?'':n.labels[0]+'：')+n.text}));
 if(c.extras.parts.length+c.extras.actualParts.length)notes.push({tone:'info',text:'含额外或重复槽位，原配置数据保留'});
 if(!notes.length)return null;
 return <>{notes.map((note,index)=><span key={index} className={'ov-notice ov-notice-'+note.tone} title={note.text}>{note.tone==='error'?'✕ ':note.tone==='warn'?'⚠ ':''}{note.text}</span>)}</>;
}

/** 浏览版与运营版使用相同的配件、价格和利润投影，浏览版不挂载编辑器。 */
function ViewerConfiguration({config,showCosts=true}:{config:Row;showCosts?:boolean}){
 const name=config.shortName||config.name;
 const parts=[['展示配件',config.parts,true],['实际配件',config.actualParts,false]] as const;
 // 复用总表计算的独立、未绑定及亏损标记，浏览版只渲染状态文本。
 const statuses=new Map((config.rows as Row[]).map(row=>[row.part?.slot,row.addonStatus]));
 return <section className="ov-config" data-continuous-config={config.id} aria-label={name}>
  <h2>{name}</h2>
  {/* 待查配置不挂载可编辑单元格，保留可滚动的内容与同链其他编辑器。 */}
  {config.receiptPending&&<p role="status">本套保存回执待核对，暂时只读。点击「保存到服务端」可继续原提交。</p>}
  <p>到手价 {amount(config.price)}{showCosts&&<> · ERP 成本 {amount(config.totals.erp)} · 含税成本 {amount(config.totals.tax)} · 核算利润 {amount(config.totals.taxProfit)}</>}</p>
  <p>SPU {config.spu||'—'} · SKU {config.skuId||'—'}</p>
  {parts.map(([label,items,display])=><table key={label} className="ov-table">
   <caption>{label}</caption>
   <thead><tr><th scope="col">槽位</th><th scope="col">型号</th><th scope="col">数量</th><th scope="col">加购</th></tr></thead>
   <tbody>{(items as Row[]).map((part,index)=>{
    const status=display?statuses.get(part.slot):null;
    const badge=status?.lossOver50?`⚠ 独立亏¥${Number((status.lossCents/100).toFixed(2))}`:
     status?.kind==='special'?'独立':status?.kind==='unbound'?'⚠ 仅文案':null;
    return <tr key={part.lineId||index}>
     <th scope="row">{part.slot}</th><td>{part.displayName||part.name||'—'}</td><td>{part.qty??'—'}</td>
     <td>{badge&&<span className="ov-addon-tag" title={status?.title}>{badge}</span>}{part.upgrade||'—'}</td>
    </tr>;
   })}</tbody>
  </table>)}
  {config.addons?.length>0&&<details><summary>加购与选配</summary><ul>
   {(config.addons as Row[]).map((addon,index)=><li key={addon.id||index}>
    {addon.name||addon.text||addon.title||addon.slot||'加购项'}
   </li>)}
  </ul></details>}
  <ConfigNotices c={config}/>
 </section>;
}

/** 价格展开区挂载的就是总表卡片，选择记录随该 React root 一起释放。 */
export function ConfigurationCard({model}:{model:Row}){
 const selections=useRef(new Map<string,RowSelection>());
 const c=model.configs.find((c:Row)=>c.id===model.cardId);
 return <div className="reui-continuous">{c&&!c.loading&&(model.viewer||c.receiptPending?<ViewerConfiguration config={c} showCosts={model.showCosts}/>:<ConfigTable c={c} model={model} actual addons selections={selections.current}/>)}</div>;
}

export function ContinuousWorkbench({model}:{model:Row}){
 const sheet=useRef<HTMLDivElement>(null);
 const selections=useRef(new Map<string,RowSelection>());
 // 切换链接或删除配置时清理轻量选择记录，避免长期保留已离开的配置身份。
 useEffect(()=>{const ids=new Set(model.configs.map((c:Row)=>c.id));for(const id of selections.current.keys())if(!ids.has(id))selections.current.delete(id);},[model.configs]);
 const [focusedId,setFocusedId]=useState<string|null>(null);
 const [actual,setActual]=useState(true),[addons,setAddons]=useState(true),[query,setQuery]=useState(''),[locateId,setLocateId]=useState<string|null>(null);
 const view=useMemo<ViewToggles>(()=>({setActual,setAddons}),[]);
 // 搜索、撤销重做、快捷操作放到页签行（图片样式右边），不再单独占一行；找不到页签行时仍放在表格上方。
 const [tabsSlot,setTabsSlot]=useState<HTMLElement|null>(null);
 useLayoutEffect(()=>{setTabsSlot(model.toolsHost??sheet.current?.ownerDocument.getElementById('ov-tabs-tools')??null);},[model.toolsHost]);
 const list=useMemo(()=>{const text=query.trim().toLowerCase();return text?model.configs.filter((c:Row)=>(c.name+' '+(c.shortName||'')+' '+(c.version||'')+' '+JSON.stringify(c.rows||[])).toLowerCase().includes(text)):model.configs;},[model.configs,query]);
 const virtual=list.length>6,focusedIndex=list.findIndex((c:Row)=>c.id===focusedId);
 // 大链接按整套配置测高，保留焦点所在表格。
 const rangeExtractor=useCallback((range:Parameters<typeof defaultRangeExtractor>[0])=>{const indexes=defaultRangeExtractor(range);if(focusedIndex>=0&&!indexes.includes(focusedIndex))indexes.push(focusedIndex);return indexes.sort((a,b)=>a-b);},[focusedIndex]);
 const getItemKey=useCallback((index:number)=>list[index].id,[list]);
 const virtualizer=useVirtualizer({count:list.length,getScrollElement:()=>sheet.current,estimateSize:()=>780,getItemKey,overscan:1,rangeExtractor,enabled:virtual});
 // 换链接时定位到新链接的编辑项，清掉上一链接的搜索和滚动位置。
 useLayoutEffect(()=>{setQuery('');setLocateId(model.active??null);},[model.productId]);
 useLayoutEffect(()=>{
  const host=sheet.current?.closest('#continuous-workbench');if(!host)return;
  const locate=(event:Event)=>{setQuery('');setLocateId((event as CustomEvent<string>).detail);};
  host.addEventListener('workbench-locate-config',locate);return()=>host.removeEventListener('workbench-locate-config',locate);
 },[]);
 useLayoutEffect(()=>{
  const node=sheet.current;if(!node||!locateId)return;
  if(virtual){const index=list.findIndex((c:Row)=>c.id===locateId);if(index>=0)virtualizer.scrollToIndex(index,{align:'start',behavior:'auto'});setLocateId(null);return;}
  // 冷载时目标可能最先返回。前面的占位卡展开后会改变目标位置，等真实卡片出现再校正。
  const index=list.findIndex((c:Row)=>c.id===locateId);
  if(index<0||list.slice(0,index+1).some((c:Row)=>c.loading))return;
  const target=[...node.querySelectorAll<HTMLElement>('[data-continuous-config]')].find(item=>item.dataset.continuousConfig===locateId);
  if(!target)return;
  let frame=0,last=-1,stable=0;
  const correct=()=>{
   if(!target.isConnected)return;
   const top=node.scrollTop+target.getBoundingClientRect().top-node.getBoundingClientRect().top-2;
   node.scrollTo({top,left:0,behavior:'instant'});
   stable=Math.abs(top-last)<0.5?stable+1:0;last=top;
   if(stable>=2)setLocateId(null);else frame=requestAnimationFrame(correct);
  };
  correct();
  return()=>cancelAnimationFrame(frame);
 },[locateId,list,virtual,virtualizer]);
 const renderConfig=(c:Row):ReactNode=>c.loading?<p role="status">正在加载 {c.name}</p>:
  model.viewer||c.receiptPending?<ViewerConfiguration config={c} showCosts={model.showCosts}/>:<ConfigTable c={c} model={model} actual={actual} addons={addons} selections={selections.current} view={view}/>;
 const toolbarContent=<>
  <div className="ov-toolbar">
   <div className="ov-search"><input type="search" aria-label="筛选当前链接配置" placeholder={model.templateRow?'搜索当前模板配置 / 配件名称':'搜索当前链接配置 / 配件名称'} value={query} onChange={e=>setQuery(e.currentTarget.value)}/></div>
   {!model.viewer&&<><div className="ov-history" role="group" aria-label="配置总表编辑记录">
    <button type="button" title="撤销（Ctrl / ⌘ + Z）" aria-keyshortcuts="Control+Z Meta+Z" disabled={!model.canUndo} onClick={model.undo}>撤销</button>
    <button type="button" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z" disabled={!model.canRedo} onClick={model.redo}>重做</button>
   </div>
   {/* 操作说明原来单独占一行，收成提示图标，鼠标停留显示。 */}
   <span className="ov-hint" tabIndex={0} role="note" aria-label="总表快捷操作说明">快捷操作 ?<span className="ov-hint-pop">
    <b>编辑</b>双击格子或直接打字，改实际配件、数量、含税单价<br/>
    <b>清除</b>把型号删空，这一格就清掉<br/>
    <b>选区</b>按住 Shift 点格子，或按住鼠标拖动<br/>
    <b>复制粘贴</b>Ctrl+C（Mac 为 ⌘+C）复制选区；两列数据（型号＋数量）点数量格、配件格或实际配件格都能贴<br/>
    <b>撤销</b>Ctrl+Z 撤销，Ctrl+Shift+Z 重做（Mac 用 ⌘）；Esc 取消复制框
   </span></span></>}
  </div>
 </>;
 return <div className="reui-continuous" onKeyDown={event=>{
  // 表内快捷键复用配置撤销，输入框和可编辑文字保留浏览器自己的撤销。
  if(event.defaultPrevented||event.nativeEvent.isComposing||!(event.ctrlKey||event.metaKey)||event.altKey||!['z','y'].includes(event.key.toLowerCase()))return;
  // React 宿主与表格在不同窗口，使用表格自身的 HTMLElement 类型。
  const target=event.target,frame=event.currentTarget.ownerDocument.defaultView;
  if(!frame||!(target instanceof frame.HTMLElement)||target.isContentEditable||target.closest('input, textarea, select'))return;
  event.preventDefault();
  if(event.repeat)return;
  if(event.shiftKey||event.key.toLowerCase()==='y'){if(model.canRedo)model.redo();}
  else if(model.canUndo)model.undo();
 }}>
  {tabsSlot?createPortal(toolbarContent,tabsSlot):toolbarContent}
  {model.error&&<p role="alert">{model.error} <button onClick={()=>model.retry()}>重试加载</button></p>}
  {!list.length&&<p>没有匹配的配置 <button onClick={()=>setQuery('')}>清空搜索</button></p>}
  <div ref={sheet} className="ov-sheet-scroll" data-product-id={model.productId} data-last-configuration={list.at(-1)?.id} aria-label="连续配置表" tabIndex={0}
   onFocusCapture={event=>setFocusedId((event.target as HTMLElement).closest<HTMLElement>('[data-continuous-config]')?.dataset.continuousConfig||null)}
   onBlurCapture={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))setFocusedId(null);}}>
   <div className="ov-content" style={virtual?{height:virtualizer.getTotalSize(),position:'relative'}:undefined}>
    {virtual?virtualizer.getVirtualItems().map(item=><div key={item.key} data-index={item.index} ref={virtualizer.measureElement} style={{position:'absolute',top:0,left:0,width:'100%',transform:'translateY('+item.start+'px)'}}>{renderConfig(list[item.index])}</div>):list.map((c:Row)=><div key={c.id}>{renderConfig(c)}</div>)}
   </div>
  </div>
 </div>;
}
