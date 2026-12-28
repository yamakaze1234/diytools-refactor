import {categoryFromErp} from './component-category.js';
import {boardType,boardCaseIssue,copyHardware,caseSupport} from './component-hardware.js';
import {choiceText} from './addon-data.js';
import {createSourceIndex} from './component-index.js';

// 仅识别普通延长线绑定的整套升级。缺报价键的旧文案只能改变展示，不能派生货号或报价。
const cableTargets=new Map([['44360','113933'],['41283','113933'],['79908','113932'],['77086','113932']]);
const fullSet=text=>{
 const value=String(text??'').normalize('NFKC').replace(/\s/g,'');
 return /(?:发光线|霓虹线|发光延长线)/.test(value)&&/全套|整套|主板[+＋和、与/]+显卡|显卡[+＋和、与/]+主板/.test(value);
};
function cableOwner(config,item,slot){
 const rows=config?.parts?.filter(p=>item.sourceId?p.sourceId===item.sourceId:p.slot===(slot||item.displaySlot||item.slot))||[];
 return rows.length===1&&cableTargets.has(String(rows[0].goodsId))?rows[0]:null;
}
function glowOption(option,part){
 const target=cableTargets.get(String(part?.goodsId));
 if(!target||option.mode==='add')return false;
 const ids=[option.goodsId,...(option.items||[]).map(i=>i.goodsId)].filter(Boolean).map(String);
 return ids.length?ids.includes(target):fullSet(option.label||option.text);
}
// 实际机箱优先；旧配置没有分离实际清单时才使用展示机箱，不能从所装主板推测机箱。
function glowCase(config){
 const actual=config?.actualParts?.filter(p=>p.slot==='机箱'&&(p.goodsId||p.name));
 const cases=actual??config?.parts?.filter(p=>p.slot==='机箱');
 if(cases?.length!==1)return {status:'unknown'};
 const box=cases[0];
 // 电源规格和否定描述不是机箱最高支持板型。
 const clean=value=>String(value??'').replace(/(?:电源(?:规格|类型)?|PSU)\s*[：:]?\s*(?:E[- ]?)?ATX/gi,'')
  .replace(/(?:不支持|不兼容|非)\s*(?:E[- ]?|M[- ]?)?(?:ATX|ITX)/gi,'');
 const info=caseSupport({...box,...Object.fromEntries(['name','erpModel','erpSpec','erpName'].map(k=>[k,clean(box[k])]))});
 const boards=(info.exact||[info.type]).map(v=>String(v).toUpperCase().replace(/[- ]/g,''));
 const status=boards.some(b=>['ATX','EATX'].includes(b))?'large':
  boards.length&&boards.every(b=>['MATX','ITX'].includes(b))?'small':'unknown';
 return {box,status,boards};
}
function hasGlow(part,config){
 return cableTargets.has(String(part?.goodsId))&&(fullSet(part.upgrade)||(config?.addons||[]).some(a=>
  addonMatchesPart(a,part)&&(a.choices||[a]).some(c=>c.enabled!==false&&glowOption(c,part))));
}
export function glowCaseWarnings(config){
 if(!config?.parts?.some(p=>!p.overviewAddonHidden&&hasGlow(p,config))||glowCase(config).status!=='unknown')return [];
 return [{status:'unknown',label:'全套发光线',message:'实际机箱支持板型待核，暂保留升级展示'}];
}

const attachedFields=new Set(['hardwareName','hardwareOverrides','hardwareFacts','erpCategory','erpSpec','erpModel']);
const ordered=value=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'
 ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const optionIdentity=items=>items?.map(item=>Object.fromEntries(Object.entries(item)
 .filter(([key])=>!attachedFields.has(key)).map(([key,value])=>[key,key==='items'?optionIdentity(value):value])));
const confirmationKey=([sourceId,goodsId,upgrade,text,choices,items,chassis])=>
 JSON.stringify(ordered([sourceId,goodsId,upgrade,text,optionIdentity(choices),optionIdentity(items),chassis]));
/** 手动展示只确认当前文案、选项与机箱；内容或机箱变化后重新提示。 */
export function hardwareUpgradeKey(item,config){
 const owner=cableOwner(config,item,item.slot);
 if(owner&&hasGlow(owner,config)){
  // 机箱、绑定或文案变化后作废旧确认，不影响既有主板确认键。
  const {box,boards}=glowCase(config);
  const bindings=(config.addons||[]).filter(a=>addonMatchesPart(a,owner)).map(a=>
   [a.sourceId,a.goodsId,a.text,optionIdentity(a.choices),optionIdentity(a.items)]);
  return confirmationKey([item.sourceId,item.goodsId,item.upgrade,item.text,item.choices,item.items,
   ['glow',box?.goodsId,box?.sourceId,box?.name,boards,box?.hardwareOverrides?.caseBoards,owner.goodsId,owner.upgrade,bindings]]);
 }
 const cases=config?.parts?.filter(p=>p.slot==='机箱');
 const actualCase=cases?.some(p=>p.goodsId)?null:config?.actualParts?.find(p=>p.slot==='机箱'&&p.goodsId);
 const chassis=(actualCase?[...(cases||[]),actualCase]:cases)?.map(p=>[p.goodsId,p.name,p.hardwareOverrides,p.hardwareFacts]);
 return confirmationKey([item.sourceId,item.goodsId,item.upgrade,item.text,item.choices,item.items,chassis]);
}
export function hardwareUpgradeSelected(item,config){
 if(typeof item.hardwareUpgradeConfirmed!=='string')return false;
 const key=hardwareUpgradeKey(item,config);
 if(item.hardwareUpgradeConfirmed===key)return true;
 // 兼容旧确认和数据库回读的字段顺序；来源附加的识别资料不属于加购选项本身。
 try{return confirmationKey(JSON.parse(item.hardwareUpgradeConfirmed))===key;}catch{return false;}
}
export function selectHardwareUpgrade(item,config,show){if(show)item.hardwareUpgradeConfirmed=hardwareUpgradeKey(item,config);else delete item.hardwareUpgradeConfirmed;}
/** 比较默认结果，确保手动展示后仍保留提示和切回默认的入口。 */
export const partHardwareWarning=(part,config)=>partUpgradeText({...part,hardwareUpgradeConfirmed:undefined,overviewAddonHidden:false},config)!==(part.upgrade||'');
export const addonHardwareWarning=(addon,config,slot)=>displayedAddon({...addon,hardwareUpgradeConfirmed:undefined},config,slot).text!==
 (addon.choices?addon.choices.filter(c=>c.enabled).map(choiceText).join(''):(addon.text||''));

/** 有来源时只按来源关联；独立加购必须显式标记槽位。 */
export const addonMatchesPart=(addon,part,slot=part.slot)=>addon.sourceId?addon.sourceId===part.sourceId:
 !!slot&&String(addon.displaySlot??addon.slot??'').trim()===slot;
// 从同店候选输出源中解析无冲突的硬件来源，支持单条直接匹配及多别名板型一致时补齐。
function consistentHardwareSource(matches){
 if(!matches?.length)return null;
 if(matches.length===1)return matches[0];
 const categories=new Set(matches.map(row=>categoryFromErp(row.erpCategory)).filter(Boolean));
 const types=new Set(matches.map(row=>boardType(row)).filter(Boolean));
 if(categories.size>1||types.size!==1)return null;
 return matches.find(row=>row.hardwareOverrides?.boardType||row.hardwareFacts?.boardType)||matches[0];
}
/** 只隐藏已知不兼容项；原始文案与用户勾选状态均不改变。 */
export function upgradeHiddenReason(item,config,fallbackSlot,binding=item){
 const owner=cableOwner(config,binding,fallbackSlot);
 if(owner&&glowOption(item,owner)&&glowCase(config).status==='small')return '小机箱默认隐藏全套发光线升级';
 const box=config?.parts?.find(p=>p.slot==='机箱'&&p.goodsId)||config?.actualParts?.find(p=>p.slot==='机箱'&&p.goodsId);if(!box)return '';
 const hasItemInfo=item.items?.some(p=>p.hardwareName||p.name||p.hardwareOverrides?.boardType||p.hardwareFacts?.boardType);
 const candidates=item.items?.length&&hasItemInfo?item.items:[item];
 for(const p of candidates){
  // 非主板配件不参与板型判断；自由文案不能仅凭类似型号的字符串猜测。
  const name=p.hardwareName||p.name||p.label||p.text||'';
  const category=categoryFromErp(p.erpCategory)||p.slot||fallbackSlot;
  if(category&&category!=='主板')continue;
  if(!/主板/.test(name)&&/水冷|散热|冷头/.test(name))continue;
  const boardContext=category==='主板'||/主板|大板|小板/.test(name)||!!p.hardwareName;
  const explicit=String(p.label||p.text||'').toUpperCase().match(/(E-ATX|M-ATX|MATX|ITX|ATX)\s*(?:大板|小板|主板)/);
  const type=p.hardwareOverrides?.boardType||p.hardwareFacts?.boardType||(boardContext?boardType({name}):null)||(explicit?explicit[1].replace('M-ATX','MATX'):null);
  if(type){const issue=boardCaseIssue({hardwareOverrides:{boardType:type}},box);if(issue.status==='error')return issue.message+'，此加购不展示';}
 }return '';
}
const splitUpgradeText=value=>String(value||'').split(/(【[^】]*】)/g);
export function compatibleUpgradeText(value,config,slot,binding){
 // 每个【加购选项】独立过滤；没有分段的文字作为一个整体保留或隐藏。
 return splitUpgradeText(value).filter(segment=>!upgradeHiddenReason({text:segment,slot},config,slot,binding)).join('');
}
export function displayedAddon(a,config,slot){
 const fallbackSlot=slot||a.displaySlot||a.slot;
 const selected=hardwareUpgradeSelected(a,config);
 if(a.choices){const choices=a.choices.filter(c=>c.enabled&&(selected||!upgradeHiddenReason(c,config,fallbackSlot,a)));return {...a,note:choices.length?a.note:'',text:choices.map(choiceText).join('')};}
 const text=selected?a.text:!a.goodsId&&!a.items?.length&&cableOwner(config,a,fallbackSlot)
  ?compatibleUpgradeText(a.text,config,fallbackSlot||cableOwner(config,a,fallbackSlot)?.slot,a)
  :upgradeHiddenReason(a,config,fallbackSlot)?'':compatibleUpgradeText(a.text,config,fallbackSlot,a);return {...a,text,note:text?a.note:''};
}
export function attachAddonHardware(config,catalog,index){
 if(!config.addons?.length)return;
 const shop=config.shopId||'intel';
 index??=createSourceIndex(catalog);
 const apply=item=>{
  if(!item?.goodsId)return;
  // 只检查本店同货号的在用来源，排除归档别名以保留原有的板型消歧规则。
  const source=consistentHardwareSource(index.byGoodsId(shop,item.goodsId).filter(row=>!row.deletedAt));
  if(source){copyHardware(source,item);item.hardwareName=source.name;}
 };
 for(const a of config.addons||[]){
  // 选项及嵌套组合配件一并挂载最新硬件资料，避免 choice.items 丢失主板板型信息。
  if(a.choices){
   for(const choice of a.choices){
    apply(choice);
    for(const item of choice.items||[])apply(item);
   }
  }else{
   for(const item of a.items||[])apply(item);
   apply(a);
  }
 }
}

/** 兼容检查用最新机箱及加购资料，保留配置原有的来源、名称和报价。 */
export function withUpgradeHardware(config,catalog,index=createSourceIndex(catalog)){
 const shop=config.shopId||'intel';
 const withChassis=part=>{
  if(part.slot!=='机箱'||!part.goodsId)return part;
  const direct=index.bySourceId(shop,part.sourceId).at(-1);
  const matches=index.byGoodsId(shop,part.goodsId);
  const exact=matches.filter(row=>row.name===part.name||row.originalName===part.name);
  const source=direct?.goodsId===part.goodsId?direct:exact.length===1?exact[0]:matches.length===1?matches[0]:null;
  if(!source)return part;
  const next={...part};copyHardware(source,next);return next;
 };
 const view={...config,parts:config.parts?.map(withChassis),addons:structuredClone(config.addons||[])};
 if(Array.isArray(config.actualParts))view.actualParts=config.actualParts.map(withChassis);
 attachAddonHardware(view,catalog,index);
 return view;
}

export function partUpgradeText(part,config){
 if(part.overviewAddonHidden===true)return '';
 let value=part.upgrade||'';
 if(hardwareUpgradeSelected(part,config))return value;
 for(const addon of config?.addons||[]){
  if(!addonMatchesPart(addon,part)||!addon.text||!value.includes(addon.text))continue;
  value=value.replace(addon.text,displayedAddon(addon,config,part.slot).text);
 }
 return compatibleUpgradeText(value,config,part.slot,part);
}

/** 按实际输出保留的片段做标记，兼容规则继续由 partUpgradeText 决定。 */
export function upgradeDisplaySegments(part,config){
 const visible=partUpgradeText(part,config);
 let offset=0;
 return splitUpgradeText(part.upgrade).filter(Boolean).map(text=>{
  const index=visible.indexOf(text,offset);
  if(index>=0)offset=index+text.length;
  return {text,hidden:index<0};
 });
}
