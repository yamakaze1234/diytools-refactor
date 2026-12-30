import {memoryConsistencyHint} from './memory-consistency-dialog.js';
import {applyShortNameEdit,applyVersionEdit,syncPosterHeaderVersion} from './short-name-poster.js';
import {resetConfigCost} from './config-cost.js';
import {configHardwareIssues} from './component-hardware.js';
import {createSourceIndex} from './component-index.js';
import {doubleMemoryUpgrade,memoryUpgradeHidden,memoryUpgradeKey,displayUpgrade} from './memory-upgrade.js';
import {glowCaseWarnings,addonMatchesPart,addonHardwareWarning,hardwareUpgradeSelected,partHardwareWarning,selectHardwareUpgrade,upgradeDisplaySegments,withUpgradeHardware} from './hardware-upgrade.js';
/** 连续编辑只编排现有领域操作；业务保存、批量、同步仍由原工作台持有。 */
import {projectedRows,copyRows,planPasteRows,continuousSlotsFor,appendAccessoryRow,planRemoveRow,removeLastAccessoryRow,setAccessoryRowCount,filledAccessoryRowsBeyond} from './continuous-parts.js';
import {totals} from './core.js';
import {priceForTarget,snap99} from './batch-profit-price.js';
import {pricing,productInstallment} from './pricing.js';
import {actualParts} from './actual-parts.js';
import {parseArrival} from './price-profit-model.js';
import {replaceSourcePart} from './source.js';
import {markSourceFieldManual} from './source-follow.js';
import {productSearchDocument,rankProductMatches} from './product-search.js';
import {componentStockView} from './component-stock-view.js';
import {numberedConfigurations,isUpgradePage} from './config-order.js';
export {isUpgradePage} from './config-order.js';
import {erpDescription,partErpName} from './erp-part-description.js';
import {isSpecialComponent,normalizeSpecialComponent} from './special-components.js';
import {visibleNasCosts} from './nas-cost-overlay.js';
import {taxOverrideLines} from './tax-override-model.js';
import {changeOverviewTax,differentTax,overviewTableTotals,overviewTaxDifferenceCount,readOverviewFeeRate} from './overview-table-model.js';
import {detachInlineAddon,detectInlinePriceShift,inspectPartAddonStatus,overviewAddonContext,specialAddonEditKey,summarizeConfigAddonAlerts} from './overview-special-addon.js';
import {insertPartBySlot} from './part-slot-order.js';
const blank=(slot,lineId)=>({slot,lineId:lineId||crypto.randomUUID(),name:'',goodsId:'',qty:1,erp:null,tax:null,upgrade:''});
// 缺失槽位按规范槽位顺序插入，避免编辑或补填后落到数组末尾。
const ensure=(c,slot,actual)=>{const key=actual?'actualParts':'parts';c[key]??=actual?structuredClone(actualParts(c)):[];let i=c[key].findIndex(p=>p.slot===slot);if(i<0)i=insertPartBySlot(c[key],blank(slot));return i;};
// 空白展示行和同型号展示行随实际型号变动，独立选择的展示配件保留。
function sameModel(a,b){
 if(a.sourceId&&b.sourceId)return a.sourceId===b.sourceId;
 if(a.goodsId&&b.goodsId)return String(a.goodsId)===String(b.goodsId);
 return !!a.name&&a.name===b.name;
}
/** 单元格剪贴板保留来源、货号、纯文字和无来源的特殊占位。 */
export function clipboardActualPart(part){
 if(part?.sourceId)return {sourceId:part.sourceId};
 if(part?.goodsId)return {goodsId:String(part.goodsId)};
 return {text:part?.name||'',...(isSpecialComponent(part)?{specialComponent:true}:{})};
}

/** 粘贴文字时与选配件共用展示跟随口径，特殊项仍按零成本占位保存。 */
export function changeActualText(config,slot,name,specialComponent=false){
 const index=ensure(config,slot,true),old=config.actualParts[index];
 const d=ensure(config,slot,false),display=config.parts[d];
 const follows=(!display.sourceId&&!display.goodsId&&!display.name)||sameModel(display,old);
 const write=(part)=>normalizeSpecialComponent({...blank(slot,part.lineId),qty:part.qty,name,...(specialComponent?{specialComponent:true}:{})});
 config.actualParts[index]=write(old);
 if(follows)config.parts[d]=write(display);
}

/**
 * 同一 GoodID 有多个输出源时选哪个：本链接配置里用得最多的那个优先（唯一最多才算）；
 * 都没用过（或并列）时，核算价、ERP 价都一样就取第一个；价格不一样返回 error，不替人瞎选。
 */
export function pickDuplicateSource(matches,configs=[]){
 const used=new Map();
 for(const config of configs)for(const part of [...(config.parts||[]),...actualParts(config)])if(part?.sourceId)used.set(part.sourceId,(used.get(part.sourceId)||0)+1);
 const ranked=[...matches].sort((a,b)=>(used.get(b.sourceId)||0)-(used.get(a.sourceId)||0));
 const top=used.get(ranked[0].sourceId)||0;
 if(top>0&&(used.get(ranked[1]?.sourceId)||0)<top)return {source:ranked[0]};
 const price=row=>JSON.stringify([row.tax??null,row.erp??null]);
 if(matches.every(row=>price(row)===price(matches[0])))return {source:matches[0]};
 return {error:`有 ${matches.length} 个同 GoodID 的输出源，核算价不同（${matches.map(row=>row.tax??'未填').join(' / ')}）`};
}

export function changeActual(config,slot,source){
 const index=ensure(config,slot,true),old=config.actualParts[index];
 if(!source){
  // 清空实际型号时同槽位的展示名称和逐项加购也一并清空。
  config.actualParts[index]={...blank(slot,old.lineId),qty:old.qty};
  const displayIndex=ensure(config,slot,false);
  config.parts[displayIndex]=blank(slot,config.parts[displayIndex].lineId);
  return;
 }
 const display=config.parts?.find(part=>part.slot===slot);
 const empty=!display||(!display.sourceId&&!display.goodsId&&!display.name);
 const follows=empty||sameModel(display,old);
 const qty=old.qty,oldUpgrade=old.upgrade;
 if(!old.sourceId||old.sourceId!==source.sourceId)replaceSourcePart({...config,parts:config.actualParts,addons:[]},index,source);
 if(!follows)return;
 const pos=ensure(config,slot,false),part=config.parts[pos];
 if(source.sourceId===part.sourceId&&part.name)return;
 const manualName=part.displayName||(part.sourceFollow?.name?.mode==='manual'?part.name:'');
 const manualUpgrade=part.sourceFollow?.upgrade?.mode==='manual'||(!part.sourceFollow?.upgrade&&part.upgrade&&part.upgrade!==oldUpgrade);
 const upgrade=part.upgrade;
 replaceSourcePart(config,pos,source);
 const next=config.parts[pos];
 if(empty)next.qty=qty;
 if(manualName){next.displayName=manualName;markSourceFieldManual(next,'name');}
 if(manualUpgrade){next.upgrade=upgrade;markSourceFieldManual(next,'upgrade');}
}
// 展示数量仅在型号和原数量都相同时跟随。
export function changeQuantity(config,slot,qty){
 const index=ensure(config,slot,true),part=config.actualParts[index],display=config.parts?.find(row=>row.slot===slot);
 if(display&&display.qty===part.qty&&sameModel(display,part))display.qty=qty;
 part.qty=qty;
}

// 加购没有独立来源时，沿用销售快照的显式槽位归属。
const incompatibleAddons=(config,part)=>(config.addons||[]).filter(addon=>
 addonMatchesPart(addon,part)&&addonHardwareWarning(addon,config,part.slot));

/** 总表呈现实际输出的过滤结果，也识别只有关联报价被过滤的情况。 */
export function addonAutoState(config,part){
 if(!String(part?.upgrade??'').trim()||part.overviewAddonHidden===true)return null;
 const memory=doubleMemoryUpgrade(part),memoryHidden=memoryUpgradeHidden(part);
 const related=incompatibleAddons(config,part),partWarning=partHardwareWarning(part,config);
 const hardware=partWarning||related.length>0;
 if(!memory&&!hardware)return null;
 const hardwarePending=partWarning&&!hardwareUpgradeSelected(part,config)||
  related.some(addon=>!hardwareUpgradeSelected(addon,config));
 const visible=displayUpgrade(part,config);
 const mode=memoryHidden||!visible.trim()?'collapsed':hardwarePending?'partial':'forced';
 return {mode,memory,hardware,memoryConfirmed:memory&&!memoryHidden,hardwareConfirmed:hardware&&!hardwarePending,
  segments:mode==='partial'?upgradeDisplaySegments(part,config):undefined};
}

/** 在撤销快照所覆盖的配置副本中，同时更新配件文案与相关报价的确认。 */
export function setAutoHiddenAddon(config,slot,show,catalog){
 const live=withUpgradeHardware(config,catalog);
 const part=live.parts?.find(part=>part.slot===slot);
 if(!part)throw Error('配件行已变化，请重新选择');
 const memory=doubleMemoryUpgrade(part),related=incompatibleAddons(live,part);
 const hardware=partHardwareWarning(part,live)||related.length>0;
 if(!memory&&!hardware)throw Error('加购状态已变化，请重新选择');
 if(memory){
  if(show)part.memoryUpgradeConfirmed=memoryUpgradeKey(part);
  else delete part.memoryUpgradeConfirmed;
 }
 if(hardware){
  // 写入指纹时同步真实配置的机箱资料，预览和保存回读使用相同机箱。
  config.parts=live.parts;
  if(live.actualParts)config.actualParts=live.actualParts;
  const targets=new Set(related);
  live.addons.forEach((addon,index)=>{
   if(!targets.has(addon))return;
   selectHardwareUpgrade(addon,config,show);
   config.addons[index]=addon;
  });
  selectHardwareUpgrade(part,config,show);
 }
 if(show)delete part.overviewAddonHidden;
}

export function createContinuousWorkbench(api){
 // 模板单卡在独立弹窗内渲染，不插入第二张总表，也不注册全局快捷键。
 const host=api.cardHost??document.createElement('section');
 if(!api.cardHost){host.id='continuous-workbench';document.querySelector('.tabs').after(host);}
 let epoch=0,clipboard=null,loading=false,lastError='',disposed=false;
 let renderedCanUndo,renderedCanRedo,historySyncQueued=false;
 const inlinePriceShifts=new Map();
 // 11-19：总表显示时，在页面任意位置按 Ctrl/⌘+Z 撤销、Ctrl+Y 或 Ctrl/⌘+Shift+Z 重做；输入框里交给浏览器自己处理。
 if(!api.cardHost)host.ownerDocument.addEventListener('keydown',event=>{
   if(disposed||host.hidden||document.querySelector('.workspace:is(.price-profit-active,.source-sheet-active,.inventory-check-active)')||document.body.classList.contains('host-template-mode')||event.defaultPrevented||event.isComposing||event.altKey||!(event.ctrlKey||event.metaKey))return;
  const target=event.target;if(target instanceof HTMLElement&&(target.isContentEditable||target.closest('input, textarea, select')))return;
  const key=event.key.toLowerCase(),redo=key==='y'||key==='z'&&event.shiftKey;
  if(key!=='z'&&key!=='y')return;
  if(document.querySelector('dialog[open]'))return;
  event.preventDefault();if(event.repeat)return;
  if(redo){if(api.canRedo())api.redo();}else if(api.canUndo())api.undo();
 });
 const configs=()=>api.available().filter(c=>c.productId===api.current()?.productId);
 const find=id=>api.configs().find(c=>c.id===id);
 const safe=fn=>{try{const result=fn();return result?.then?result.catch(e=>{api.toast(api.errorText?.(e)||e.message);return false;}):result;}catch(e){api.toast(api.errorText?.(e)||e.message);return false;}};
 function pickSource(id,slot,actual,sourceId){
  const row=api.catalog(find(id)?.shopId).find(p=>p.sourceId===sourceId&&!p.deletedAt);
  if(!row)throw Error('配件来源已变化，请重新搜索');
  api.update(id,c=>{if(actual)changeActual(c,slot,row);else replaceSourcePart(c,ensure(c,slot,false),row);},
   actual?'更换实际配件':'更换展示配件',actual);
  return true;
 }
 const lookupErp=api.erpSearch?async query=>(await api.erpSearch(query,null,Infinity)).map(row=>({
  ...row,...productSearchDocument(row,row),sourceId:'erp-only:'+row.goodsId,erpOnly:true,stock:componentStockView(row,[row]),
 })):null;
 let catalogVersion,costRevision=0,catalogRows=[],stockCosts=new Map(),sharedCosts=new Map(),sourcesById=new Map(),upgradeSources=[],sourceIndex;const projections=new Map();
 // 只复制展示和实际配件，保护原配置及其草稿基线。
 function withErpCosts(config,costs){
  const copyPart=part=>({...normalizeSpecialComponent(part)});
  // 配置详情在载入时已有本店核算价；模板快照缺少这一步，只在投影副本补齐。
  return visibleNasCosts({...config,parts:(config.parts||[]).map(copyPart),actualParts:actualParts(config).map(copyPart)},costs,{erpOnly:!api.templateRow});
 }
 function project(summary,settings,term,costs){
  const config=find(summary.id);
  if(!config)return {id:summary.id,name:summary.name,loading:true};
  const selected=api.selected().has(config.id),version=JSON.stringify([costRevision,config,settings,selected,term]);
  const cached=projections.get(config.id);
  if(cached?.version===version)return cached.value;
  const view=withErpCosts(config,costs);
  const rows=projectedRows(view),raw=totals(view,settings);
  const quote=pricing(view,{...settings,linkInstallment:term===null?null:undefined});
  // 11-30：板型检查和格子显示用同一份资料——成本表里的 ERP 原名 + 输出源上最新的维护资料；
  // 以前读配件自己记的名称（常是成本表名称，不含 ATX 等板型字样），格子写着 ATX 却提示「缺板型资料」。
  const hardwarePart=part=>{const live=withLiveHardware(part),cost=isSpecialComponent(part)?null:costs.get(String(part?.goodsId??''));return cost?{...live,erpName:partErpName(cost,part.erpName)}:live;};
  const hardwareView={...view,parts:(view.parts||[]).map(hardwarePart),actualParts:(view.actualParts||[]).map(hardwarePart)};
  if(rows.some(row=>String(row.part?.upgrade??'').trim())){
   const addons=overviewAddonContext(config,upgradeSources,stockCosts,sourceIndex);
   for(const row of rows){
    row.addonAuto=addonAutoState(addons.view,row.part);
    row.addonStatus=inspectPartAddonStatus(addons,row.part,row.addonAuto);
   }
  }
  // 总表模式隐藏了基本信息面板，卡片复用相同的非阻断提示和已有投影缓存。
  const value={...view,memoryHint:memoryConsistencyHint(config),hardwareIssues:[...configHardwareIssues(hardwareView),...glowCaseWarnings(hardwareView)],rows,addonAlerts:summarizeConfigAddonAlerts(rows),extras:rows.extras,slotIssues:rows.slotIssues,raw,totals:overviewTableTotals(view,raw,quote),pricing:quote,selected};
  projections.set(config.id,{version,value});
  return value;
 }
 // 一次构建库存索引和共享候选；每个输入框不再复制整份目录或逐条扫描成本表。
 const pickerCatalog=shop=>{
  const version=api.catalogVersion()+':'+shop;
  if(catalogVersion===version)return catalogRows;
  const costs=new Map();
  for(const row of api.costs()){
   if(!costs.has(row.goodsId))costs.set(row.goodsId,[]);
   costs.get(row.goodsId).push(row);
  }
  catalogRows=api.catalog(shop).map(part=>({...part,value:part.sourceId,label:part.name,
   ...productSearchDocument(part,costs.get(part.goodsId)?.[0]),
   stock:componentStockView(part,costs)}));
  // 行价与利润缓存使用目录版本号，避免旧卡片长时间保留整份成本索引。
  stockCosts=costs;
  sharedCosts=new Map([...costs].map(([id,rows])=>[id,rows[0]]));
  sourcesById=new Map(catalogRows.map(row=>[row.sourceId,row]));
  // 加购板型使用配置图的原始来源目录，避免把成本候选的类别和别名带进判断。
  upgradeSources=api.upgradeCatalog?.()??catalogRows;
  sourceIndex=createSourceIndex(upgradeSources);
  catalogVersion=version;costRevision++;
  return catalogRows;
 };
 // 读取当前来源的人工字段，包括清空后为空，避免旧配置副本盖回原颜色。
 const withLiveHardware=(part,sources=sourcesById)=>{
  const source=sources.get(part?.sourceId);
  return source&&source.goodsId===part?.goodsId?{...part,hardwareOverrides:source.hardwareOverrides,hardwareFacts:source.hardwareFacts}:part;
 };
 const shiftKey=(id,slot)=>JSON.stringify([id,slot]);
 function currentShift(id,slot){
  const key=shiftKey(id,slot),shift=inlinePriceShifts.get(key),config=find(id);
  if(shift&&(!config||shift.baseline!==specialAddonEditKey(config,slot))){inlinePriceShifts.delete(key);return null;}
  return shift;
 }
 const model=(cardId=null)=>{const editing=cardId?find(cardId):api.current(),visible=cardId?(api.cardAvailable?.()??api.available()).filter(c=>c.productId===editing?.productId&&c.shopId===editing?.shopId):configs(),details=visible.map(c=>find(c.id)).filter(Boolean),term=details.length===visible.length?productInstallment(details):undefined,settings=api.settings(editing?.shopId),ids=new Set(visible.map(c=>c.id));const catalog=pickerCatalog(editing?.shopId),cardCosts=stockCosts,cardSources=sourcesById,sharedIndex=sharedCosts;const cost=part=>isSpecialComponent(part)?null:cardCosts.get(String(part?.goodsId??''))?.[0];return {portalContainer:host.ownerDocument.body,cardId,active:editing?.id,productId:editing?.productId,viewer:api.isViewer?.()===true,loading,error:lastError,retry:()=>render(),configs:visible.map(c=>({...project(c,settings,term,sharedIndex),receiptPending:api.isPending?.(c.id)===true,taxOverrides:find(c.id)?taxOverrideLines(find(c.id),sharedIndex):[]})),
 restoreTaxes:id=>safe(()=>api.restoreTaxes(taxOverrideLines(find(id),sharedIndex).map(line=>({configId:id,lineKey:line.lineKey})))),
 catalog,rankProductMatches,manualTax:part=>cost(part)?.nasManualTax===true,stock:part=>componentStockView(part,cardCosts),different:part=>differentTax(part,cost(part)),globalTax:part=>cost(part)?.globalTax||null,baseTax:part=>cost(part)?.tax??part.taxOverride?.base??null,
 describePart:(part,shown,slot)=>erpDescription(withLiveHardware(part,cardSources),withLiveHardware(shown,cardSources),
  // 11-29：成本表里的 ERP 正式名优先；配件自带的 erpName 可能是选用/粘贴时写入的成本表名称，没有第二行规格。
  partErpName(cost(part),part?.erpName),slot),
 erpSearch:lookupErp,
 adoptErp:(id,slot,item)=>safe(async()=>pickSource(id,slot,true,await api.adoptErp(id,slot,item))),
 configurationBenefits:api.configurationBenefits,
 canUndo:api.canUndo(),canRedo:api.canRedo(),undo:api.undo,redo:api.redo,
 diffCount:overviewTaxDifferenceCount(details,new Map([...stockCosts].map(([id,rows])=>[id,rows[0]]))),
 manualTaxConfigCount:details.filter(config=>actualParts(config).some(part=>cost(part)?.nasManualTax===true)).length,term,
 installment:enabled=>safe(async()=>{await api.loadScope?.([...ids]);return api.updateMany([...ids],c=>{c.installment=enabled?24:0;},enabled?'开启整链分期':'关闭整链分期');}),
 fee:(id,value,all=false)=>safe(async()=>{const rate=readOverviewFeeRate(value);await api.loadScope?.(all?[...ids]:[id]);const selected=(all?[...ids]:[id]).map(find).filter(c=>c&&c.overviewFeeRate!==rate);if(selected.length)return api.updateMany(selected.map(c=>c.id),c=>{c.overviewFeeRate=rate;},all?'应用全部运营费率':'修改运营费率');}),
 activate:id=>{if(!cardId&&api.current()?.id!==id)api.activate(id);},
 select:(id,value)=>{api.select(id,value);draw();},
 removeRow:(id,slot)=>safe(()=>{const c=find(id);if(!c)throw Error('目标配置已变化');const after=planRemoveRow(c,slot);api.update(id,target=>Object.assign(target,after),'删除配件行',true);api.toast('配件已移除，可撤销');return true;}),
 addRow:id=>safe(()=>api.update(id,c=>appendAccessoryRow(c),'增加配件行')),
 removeLastRow:id=>safe(()=>api.update(id,c=>removeLastAccessoryRow(c),'减少配件行')),
 // 11-29：批量设定配件数——本链接每套配置的配件行都调到 n 行；减少时最后几行连内容一起删（先确认，可撤销）。
 setRowsAll:count=>safe(async()=>{
  const n=Number(count);if(!Number.isInteger(n)||n<0||n>20)throw Error('配件数须为 0–20');
  await api.loadScope?.([...ids]);
  // 11-30：颜值升级包这类展示页（海报不显示配件清单）不跟着改配件行。
  const targets=[...ids].map(find).filter(c=>c&&!isUpgradePage(c));
  if(!targets.length)throw Error('本链接没有可调整配件行的配置');
  const filled=targets.reduce((sum,c)=>sum+filledAccessoryRowsBeyond(c,n),0);
  if(filled&&!confirm(`设为 ${n} 行后，本链接共有 ${filled} 行已填内容的配件会被删除（展示和实际一起删）。可按 Ctrl+Z 撤销。继续？`))return;
  return api.updateMany(targets.map(c=>c.id),c=>setAccessoryRowCount(c,n),'批量设定配件数');
 }),
 // 11-29：批量设定配置数——多了在末尾补空白配置，少了把末尾多出的移入回收站。
 setConfigCount:(id,count)=>safe(()=>api.appendBlanks(id,Number(count))),
 // 11-30：按链接里全部配置的名字数（NAS 下没加载完的也算），不只数已加载的。
 configCount:numberedConfigurations(visible).length,
 duplicate:id=>safe(()=>api.duplicate(id)),
 insertBlank:id=>safe(()=>api.insertBlank(id)),
 remove:id=>safe(()=>api.remove(id)),
 // 快捷入口仍使用输出源维护会话，商品关联与计价不从展示文字反推。
 editSource:(id,slot)=>safe(()=>api.editSource(id,slot)),
 editSpecialAddon:(id,slot)=>safe(()=>api.editSpecialAddon(id,slot)),
 inlinePriceShift:currentShift,
 applyInlinePriceShift:(id,slot,action)=>safe(async()=>{
  const shift=currentShift(id,slot);
  if(!shift)return;
  if(action!=='dismiss')await api.commitSpecialAddon(id,slot,action,shift.draft,shift.baseline);
  inlinePriceShifts.delete(shiftKey(id,slot));
  if(cardId)api.refreshCard?.();else draw();
 }),
 // 11-19：到手价 ±100、取 99 结尾。
 priceStep:(id,delta)=>safe(()=>{const c=find(id);if(!c)throw Error('配置已变化');const now=Number(c.price);if(c.price==null||c.price===''||!Number.isFinite(now))throw Error('请先填写到手价');let next=now+delta;if(c.overviewPrice99)next=snap99(next);if(next<0)throw Error('到手价不能小于 0');api.update(id,x=>{x.price=next;},delta>0?'到手价 +100':'到手价 −100');}),
 // 整链取 99：和整链分期一样，一开整个链接的配置都按 99 结尾。
 price99:enabled=>safe(async()=>{await api.loadScope?.([...ids]);return api.updateMany([...ids],c=>{c.overviewPrice99=!!enabled;if(enabled&&c.price!=null&&Number.isFinite(Number(c.price))&&c.price!=='')c.price=snap99(Number(c.price));},enabled?'整链到手价取 99 结尾':'取消整链取 99');}),
 price99On:details.length>0&&details.every(c=>c.overviewPrice99===true),
 // 版本失焦已写入配置，React 投影可能尚未刷新。按 ID 取同一行的实时简称。
 readShortName:id=>{const c=find(id);return c&&(c.shortName||c.name);},
 field:(id,key,value)=>safe(()=>{
  if(!['name','shortName','version','price'].includes(key))throw Error('不支持的配置字段');
  let next=key==='price'?parseArrival(String(value).replace(/[,，]/g,'')):value;
  if(key==='price'&&next!=null&&find(id)?.overviewPrice99&&Number.isFinite(Number(next)))next=snap99(Number(next));
  if(find(id)?.[key]!==next){
   const clearPosterOverride=api.clearPosterOverride!==false;
   // 黑色简称栏与黄色版本下拉的同步写入同一笔 api.update，保证单次 checkpointConfig 支持一步 Ctrl+Z 回退。
   api.update(id,c=>{
    if(key==='shortName'){applyShortNameEdit(c,next,{clearPosterOverride});return;}
    if(key==='version'){applyVersionEdit(c,next,{clearPosterOverride});return;}
    if(key==='name'){const oldName=c.name;c.name=next;if(clearPosterOverride)syncPosterHeaderVersion(c,oldName,c.version);return;}
    c[key]=next;
   },'连续编辑配置');
  }
 }),
 partField:(id,slot,actual,key,value)=>safe(()=>{
  const config=find(id);
  if(!config||!continuousSlotsFor(config).includes(slot)||!['qty','displayName','upgrade','posterVisible','overviewAddonHidden'].includes(key))throw Error('不支持的配件字段');
  if(key==='qty'&&(!Number.isInteger(Number(value))||Number(value)<1||Number(value)>1000))throw Error('数量必须为 1–1000 的整数');
  const editingAddon=!actual&&key==='upgrade';
  const shift=editingAddon?detectInlinePriceShift(project(config,settings,term,sharedIndex).rows.find(row=>row.slot===slot)?.addonStatus,value):null;
  api.update(id,c=>{
   if(actual&&key==='qty'){changeQuantity(c,slot,Number(value));return;}
   const i=ensure(c,slot,actual),p=c[actual?'actualParts':'parts'][i];
   if(editingAddon){
    // 文案与旧报价的解除记录在同一检查点，撤销会一并恢复原绑定。
    if(!String(p.upgrade??'').trim()&&value)delete p.overviewAddonHidden;
    if(String(p.upgrade??'').trim()!==String(value).trim())detachInlineAddon(c,p);
   }
   if(key==='displayName'&&(!value||value===p.name))delete p.displayName;else p[key]=key==='qty'?Number(value):value;
   if(key==='displayName'||key==='upgrade')markSourceFieldManual(p,key==='displayName'?'name':'upgrade');
  },'连续编辑配件',actual);
  if(editingAddon){
   inlinePriceShifts.delete(shiftKey(id,slot));
   if(shift)inlinePriceShifts.set(shiftKey(id,slot),{...shift,baseline:specialAddonEditKey(find(id),slot)});
  }
 }),
 toggleAutoHiddenAddon:(id,slot,show)=>safe(()=>api.update(id,c=>{
  setAutoHiddenAddon(c,slot,show,api.upgradeCatalog?.()??api.catalog(c.shopId));
 },show?'打开自动隐藏的加购':'恢复加购自动隐藏')),
 pick:(id,slot,actual,sourceId)=>safe(()=>pickSource(id,slot,actual,sourceId)),
 // 与粘贴空型号共用逻辑，把同槽位两列的修改记为一次编辑。
 clearActual:(id,slot)=>safe(()=>{
  api.update(id,c=>{
   const part=actualParts(c).find(row=>row.slot===slot);
   if(!part||!(part.name||part.goodsId||part.sourceId))throw Error('实际配件已变化，请重新编辑');
   changeActual(c,slot);
  },'清空实际配件',true);
  api.toast('已清空实际配件，可撤销');
  return true;
 }),
 tax:(id,slot,value)=>safe(()=>{api.update(id,c=>{const p=c.actualParts?.find(p=>p.slot===slot);if(!p?.goodsId)throw Error('请先选择实际配件');changeOverviewTax(p,value,cost(p));},'修改配置独立核算价',true);}),
 taxReset:(id,slot)=>safe(()=>{api.update(id,c=>{const p=c.actualParts?.find(p=>p.slot===slot);if(!p?.goodsId)throw Error('请先选择实际配件');resetConfigCost(p,api.costs());},'恢复成本表核算价',true);api.toast('已恢复成本表价格，可撤销');}),
 taxGlobalRestore:(id,slot)=>safe(()=>{const c=find(id),p=c?.actualParts?.find(p=>p.slot===slot);if(!p?.goodsId)throw Error('请先选择实际配件');api.applyGlobalTax(p.goodsId,null,p.name,true);}),
 upgradeScope:(id,slot,scope)=>safe(()=>{const c=find(id),p=c?.parts?.find(p=>p.slot===slot);if(!p||!(p.sourceId||p.goodsId||p.name))throw Error('请先选择展示配件');if(!String(p.upgrade??'').trim())throw Error('请先填写加购描述');api.applyUpgrade(id,slot,scope);}),
 taxGlobal:(id,slot)=>safe(()=>{const c=find(id),p=c?.actualParts?.find(p=>p.slot===slot);if(!p?.goodsId)throw Error('请先选择实际配件');api.applyGlobalTax(p.goodsId,p.tax,p.name);}),
 pasteActual:(id,start,column,text,copiedCells)=>safe(()=>{
  const target=find(id);if(!target||!text&&!copiedCells?.length)throw Error('请先复制有效的型号或数量');
  const lines=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n');if(lines.at(-1)==='')lines.pop();
  const slots=continuousSlotsFor(target),sources=api.catalog(target.shopId).filter(row=>!row.deletedAt);
  const clean=value=>String(value??'').normalize('NFKC').trim().toLowerCase();
  const plan=(copiedCells??lines.map(line=>line.split('\t'))).flatMap((cells,index)=>{
   if(!Array.isArray(cells)||!cells.length)throw Error('剪贴板配件数据无效');
   const slot=slots[start+index],startCol=cells.length===2?0:column;
   if(!slot||startCol+cells.length>2)throw Error('粘贴区域超出本套配置');
   return cells.map((value,offset)=>{
    const col=startCol+offset,typed=clean(value);
    if(col===1){const qty=typed===''?1:Number(typed);if(!/^\d*$/.test(typed)||!Number.isInteger(qty)||qty<1||qty>1000)throw Error(slot+'数量必须为 1–1000 的整数');return {slot,qty};}
    const internal=value&&typeof value==='object';
    // 旧剪贴板的 diy-text 前缀继续兼容；已声明纯文字时不按同名货源重新绑定。
    const note=internal?value.text:typeof value==='string'&&value.startsWith('diy-text:')?value.slice(9):null;
    if(typeof note==='string'){
     const specialComponent=internal&&value.specialComponent===true,text=note.trim();
     return text||specialComponent?{slot,text,specialComponent}:{slot,clear:true};
    }
    if(!typed)return {slot,clear:true};
    const lookup=internal?clean(value.sourceId??value.goodsId):typed;
    let matches=internal&&value.goodsId?[]:sources.filter(row=>row.sourceId&&clean(row.sourceId)===lookup);
    if(!matches.length&&(!internal||value.goodsId))matches=sources.filter(row=>row.goodsId&&clean(row.goodsId)===lookup);
    if(!matches.length&&!internal)matches=sources.filter(row=>clean(row.name)===lookup);
    if(matches.length===1)return {slot,source:matches[0]};
    if(matches.length>1&&matches[0].goodsId&&matches.every(row=>row.goodsId===matches[0].goodsId))return {slot,matches,label:lookup};
    throw Error(slot+'「'+lookup.slice(0,30)+'」'+(matches.length?'匹配到 '+matches.length+' 个不同配件':'在输出源里找不到')+'，请在格子里直接搜索选择');
   });
  });
  const commit=()=>{
   const all=plan.some(item=>item.matches)?[...ids].map(find).filter(Boolean):[];
   for(const item of plan)if(item.matches){
    const picked=pickDuplicateSource(item.matches,all);
    if(picked.error)throw Error(item.slot+'「'+item.label.slice(0,30)+'」'+picked.error+'，请在格子里直接搜索选择');
    item.source=picked.source;
   }
   api.update(id,c=>{
    if(plan.some(item=>!continuousSlotsFor(c).includes(item.slot)))throw Error('粘贴区域已变化，请重新选择');
    for(const item of plan){
     if(Object.hasOwn(item,'text'))changeActualText(c,item.slot,item.text,item.specialComponent);
     else if(item.clear||item.source)changeActual(c,item.slot,item.source);
     else changeQuantity(c,item.slot,item.qty);
    }
   },'粘贴实际配件',true);
   api.toast('已粘贴 '+(copiedCells?.length??lines.length)+' 行 · 可撤销');
  };
  if(plan.some(item=>item.matches)&&[...ids].some(id=>!find(id)))return Promise.resolve(api.loadScope?.([...ids])).then(()=>{
   if([...ids].some(id=>!find(id)))throw Error('请等待本链接的配置加载后重试');
   return commit();
  });
  return commit();
 }),
 clipboardPart:clipboardActualPart,
 copy:(id,indexes)=>safe(()=>{clipboard=copyRows(find(id),indexes);return clipboard;}),
 paste:(id,start,payload=clipboard)=>safe(()=>{const c=find(id);if(!c)throw Error('目标配置已变化');const after=planPasteRows(c,start,payload,api.catalog(c.shopId));api.update(id,target=>Object.assign(target,after),'按位置粘贴配件',true);return true;}),
 detail:async(id,target)=>{await api.activate(id);if(api.current()?.id===id)api.tab(target);},
 notice:api.toast,
 // 11-19：在利润格填目标利润，反推到手价（四舍五入到元；勾了取 99 再按 99 规则取整）。
 priceForProfit:(id,kind,target)=>priceForProfit(find(id),kind,target,sharedIndex),
 targetProfit:(id,kind,value)=>safe(()=>{
  const text=String(value??'').normalize('NFKC').replace(/[,，\s]/g,'').replace(/^[−–]/,'-'),target=Number(text);
  if(text===''||text==='-'||!Number.isFinite(target))throw Error('请输入目标利润，可为负数');
  const c=find(id);if(!c)throw Error('配置已变化，请重新选择');
  const price=priceForProfit(c,kind,target,sharedIndex);
  if(price==null)throw Error('成本不完整，无法反推到手价');
  if(price<0)throw Error('目标利润过低，反推出的到手价小于 0');
  if(c.price!==price)api.update(id,next=>{next.price=price;},(kind==='tax'?'按核算利润':'按 ERP 利润')+'反推到手价');
 }),
 };};
 // 反推公式与 overviewTableTotals 同口径：
 // 核算利润 = 到手价 − 核算成本 − 分期费；ERP 利润 = 到手价 × 98% − ERP 总价（不扣分期）；分期费 = 到手价 × 分期费率。
 function priceForProfit(c,kind,target,costs){
  if(!c||!Number.isFinite(target))return null;
  const settings=api.settings(c.shopId);
  return priceForTarget(withErpCosts(c,costs),settings,kind,target);
 }
 function draw(){
  if(disposed)return;
  const title=document.querySelector('#product-panel .product-heading small'),allowed=api.canViewCost?.()!==false;
  // 撤权后连同分隔符、手动价提醒一起移除，避免复用旧标题的统计结果。
  if(!allowed)title?.querySelector('.overview-tax-status')?.remove();
  if(!api.current()||api.tab()!=='parts')return;
  const data=model();
  if(title&&allowed){
   let status=title.querySelector('.overview-tax-status');
   if(!status){status=document.createElement('span');status.className='overview-tax-status';title.append(status);}
   let count=status.querySelector('.overview-tax-count');if(!count){count=document.createElement('span');count.className='overview-tax-count';count.setAttribute('role','status');status.append(' · ',count);}
   // 复用实际 BOM 的核算结果，缺价时总额为 null，明确的零成本仍可正常统计。
   const complete=data.configs.length>0&&data.configs.every(c=>Number.isFinite(c.raw?.tax));
   count.textContent=data.loading||data.configs.some(c=>c.loading)?'核算价差异统计中…':
    !complete&&!data.diffCount?'核算价资料不全，无法统计差异':data.diffCount+' 套配置核算价有差异';
   count.toggleAttribute('data-has-difference',data.diffCount>0);
   let manual=status.querySelector('.overview-manual-tax');
   if(!manual){manual=document.createElement('span');manual.className='overview-manual-tax';manual.setAttribute('role','status');status.append(manual);}
   manual.hidden=!data.manualTaxConfigCount;
   manual.textContent=data.manualTaxConfigCount+' 套配置含手动核算价 · 同步成本表时保留';

  }
  renderedCanUndo=data.canUndo;
  renderedCanRedo=data.canRedo;
  api.render(host,data);
 }
 // 批量保存回执可能在表格绘制之后更新历史栈。同一轮只刷新一次，并跳过已由普通渲染更新的状态。
 const historyNeedsDraw=()=>!disposed&&!host.hidden&&api.current()&&api.tab()==='parts'&&
  !document.body.classList.contains('host-template-mode')&&
  (renderedCanUndo!==api.canUndo()||renderedCanRedo!==api.canRedo());
 function syncHistory(){
  if(historySyncQueued||!historyNeedsDraw())return;
  historySyncQueued=true;
  queueMicrotask(()=>{
   historySyncQueued=false;
   if(historyNeedsDraw())draw();
  });
 }
 // 加购福利页沿用总表外壳，只展示文字编辑区，不重复出现身份和核算表单。
 async function render(){const hasConfig=!!api.current(),tab=api.tab(),visible=hasConfig&&tab==='parts';document.body.classList.toggle('overview-mode',hasConfig&&(visible||['modules','perks','addon-packs','benefits'].includes(tab)));document.body.classList.toggle('continuous-mode',visible);host.hidden=!visible;if(!visible)return;const token=++epoch;loading=configs().some(c=>!find(c.id));lastError='';draw();try{for(const c of configs()){await api.load(c.id);if(token!==epoch||disposed)return;}loading=false;draw();}catch(e){if(token===epoch){loading=false;lastError=api.errorText?.(e)||e.message;draw();}}}
 const locate=id=>host.dispatchEvent(new CustomEvent('workbench-locate-config',{detail:id}));
 // 单卡与写配置总表共用模型、组件和所有领域写入动作，根由调用方按配置身份释放。
 return {render,draw,syncHistory,locate,host,renderCard:(container,id)=>api.renderCard(container,model(id)),releaseCard:container=>api.release(container),dispose(){disposed=true;epoch++;api.release(host);host.remove();}};
}
