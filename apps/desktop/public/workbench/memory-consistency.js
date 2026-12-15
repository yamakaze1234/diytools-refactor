/** 仅检查当前配置的标配与实际输出文案，不读升级说明、加购包或福利。 */
import {actualParts} from './actual-parts.js';
import {categoryFromName,observedErpCategory} from './component-category.js';
import {isSpecialComponent} from './special-components.js';
import {maintenanceShortName,posterShortName} from './short-name-poster.js';

// 将 24GD5、32GDDR5 还原成容量与代际两个词，显存 GDDR6/7 仍作为整体排除。
const normalize=value=>String(value??'').normalize('NFKC').trim().toUpperCase()
 .replace(/(\d\s*GB?)(?=(?:DDR[345]|D[45])(?![A-Z0-9]))/g,'$1 ')
 // 只拆分独立容量后紧贴的四位频率。按配置段排除其他硬件，避免把型号拆成内存。
 .replace(/(?<![A-Z0-9.])(\d+\s*GB?)(\d{4})(?=(?:MHZ|MT\/S)?(?![A-Z0-9]))/g,(token,size,mhz,index,text)=>{
  const segment=text.slice(0,index).split(/[+丨|,;]/).pop();
  if(Number(mhz)<2133||/显卡|显存|GDDR|主板|固态|硬盘|SSD|NVME|无线|WI-?FI|网卡|网口/.test(segment))return token;
  return size+' '+mhz;
 });
const commonGb=new Set([8,12,16,24,32,48,64,96,128,192]);
const unique=values=>[...new Set(values)];
const ambiguous=reason=>({status:'ambiguous',reason});
export const formatMemoryGb=gb=>gb==null?'未识别':Number(gb.toFixed(2))+'G';

export function isMemoryPart(part){
 const name=normalize(part?.name||part?.displayName);
 if(!part||isSpecialComponent(part)||(!name&&!part.goodsId)||/^(?:无内存|不含内存|不配内存|自带内存)/.test(name))return false;
 if(part.slot==='内存')return true;
 // WPS 将重复部位放入配件列，主板的 DDR 支持和显卡的 GDDR 不能计作内存。
 if(!/^配件/.test(part.slot))return false;
 const erpCategory=observedErpCategory(part.erpCategory);
 if(erpCategory)return erpCategory==='内存';
 // 历史配件可能缺少 ERP 分类。沿用共享规则识别带 DDR 字样的定制马甲、主板等。
 // “灯条”也指 RGB 内存。仅在内存判断中略过该词，其他配件关键词仍由共享规则排除。
 const nameCategory=categoryFromName(name.replaceAll('灯条',' '));
 if(nameCategory&&nameCategory!=='内存')return false;
 if(/主板|显卡|显存|GDDR|RTX|GTX|RX\s*\d|固态|硬盘|SSD|NVME|电源|机箱|散热|水冷|风冷|风扇/.test(name))return false;
 if(/DDR[345]|内存|海力士\s*[AM]-?DIE|\d\s*GB?\s+D[45]\b|D(?:4[\s-]*[2-4]\d{3}|5[\s-]*[4-9]\d{3})/.test(name))return true;
 // 部分内存省略代际，时序后可带颗粒或版本后缀，例如 6000C38MG 白甲 16G。
 return /(?<![A-Z0-9])[2-9]\d{3}\s*CL?\s*\d{2}[A-Z]{0,2}(?![A-Z0-9])/.test(name)&&name.search(capacity)!==-1;
}

// 只移除有加价或选配语义的子句，普通加号是 CPU+显卡+内存+固态 的分隔符。
function standardText(value){
 return normalize(value)
  .replace(/[(【[]\s*\+\s*\d+\s*GB?\s*[)】\]]/g,' ')
  .replace(/[(【[][^)】\]]*(?:升级|升至|加购|加装|选配|可选|可加|补差|至高|最高|扩展|\+\s*\d+\s*[元块])[^)】\]]*[)】\]]/g,' ')
  .replace(/(?:\+\s*\d+\s*[元块]\s*)?(?:可|支持|另可?)?(?:升级|升至|加装|加购|选配|可选|扩展|拓展|至高|最高(?:支持)?)\s*(?:内存)?\s*(?:到|至|为)?\s*\+?\s*\d+(?:\.\d+)?\s*[GT]B?(?:\s*[X×*]\s*\d+)?(?:\s*[/|或]\s*\d+(?:\.\d+)?\s*[GT]B?(?:\s*[X×*]\s*\d+)?)*/g,' ')
  // 只有独立附加段或明确的加购词才能移除末尾容量，空格本身不切断配置串。
  .replace(/(?:^|[,;、丨|])\s*\+\s*\d+\s*GB?\s*内存|\+\s*\d+\s*GB?\s*(?:内存)?(?:升级|加购|选配|加装)/g,' ')
  .replace(/\d+(?:\.\d+)?\s*G\s*(?:HZ|BPS|网口|网卡|WI-?FI|无线|网络|以太网)/g,' ')
  .replace(/(?:WI-?FI|网卡|网口|网络)\s*\d+(?:\.\d+)?\s*G\b/g,' ');
}

const capacity=/(?<![A-Z0-9.])(\d+(?:\.\d+)?)\s*GB?(?![A-WYZ0-9])/g;
const tiers=/\d+(?:\.\d+)?\s*GB?(?:\s*[/|或]\s*\d+(?:\.\d+)?\s*GB?)+/;
const values=text=>[...text.matchAll(capacity)].map(m=>Number(m[1]));
const count=value=>({双:2,两:2,四:4}[value]??Number(value));

// 文案中的加号默认分隔硬件。只对括号明细、独立容量或明确的内存套条求和。
function isKitSum(text,sum){
 const left=text.slice(0,sum.index).trim(),right=text.slice(sum.index+sum[0].length).trim();
 if(left.endsWith('(')&&right.startsWith(')'))return true;
 if(left.includes('+')||right.includes('+'))return false;
 return !left||/^(?:\d+(?:\.\d+)?\s*GB?)$/.test(left)||/内存|套条|套装|DDR[345]/.test(left+right);
}

function parseSpec(text,{singlePart=false}={}){
 if(tiers.test(text))return ambiguous('multi_tier_part_name');
 // 外标总量和括号明细是同一套，二者矛盾时不能用其中一个覆盖另一个。
 const detail=text.match(/(\d+(?:\.\d+)?)\s*GB?\s*\(([^()]*\d\s*GB?[^()]*)\)/);
 if(detail){
  const inner=parseSpec(detail[2]);
  if(inner.status!=='resolved'||Math.abs(inner.unitGb-Number(detail[1]))>=0.01)return ambiguous('conflicting_kit_spec');
  if(values(text.replace(detail[0],' ')).some(n=>n!==inner.unitGb))return ambiguous('multiple_capacities');
  return {...inner,isKit:true};
 }
 const forward=text.match(/(?<![A-Z0-9.])(\d+(?:\.\d+)?)\s*GB?\s*(?:[X×*]\s*(\d+)|(双|两|四|\d+)[条根])/);
 const reverse=text.match(/(?<![A-Z0-9.])(?:(\d+)\s*[X×*根条]|(双|两|四)[条根]?)\s*(\d+(?:\.\d+)?)\s*GB?(?![A-Z0-9])/);
 if(forward||reverse){
  const sticks=forward?count(forward[2]||forward[3]):count(reverse[1]||reverse[2]);
  const gb=Number(forward?.[1]??reverse[3]);
  if(sticks<1||sticks>16||gb<2||gb>512)return ambiguous('invalid_kit');
  const more=values(text.replace((forward||reverse)[0],' '));
  if(more.some(n=>n!==gb*sticks))return ambiguous('conflicting_kit_spec');
  return {status:'resolved',unitGb:gb*sticks,isKit:sticks>1,sticks};
 }
 const sum=text.match(/(?<![A-Z0-9.])\d+(?:\.\d+)?\s*GB?(?:\s*\+\s*\d+(?:\.\d+)?\s*GB?)+(?![A-Z0-9])/);
 if(sum&&(singlePart||isKitSum(text,sum))){
  const amounts=values(sum[0]);
  if(amounts.some(n=>n<2||n>512))return ambiguous('invalid_kit');
  const unitGb=amounts.reduce((a,b)=>a+b,0);
  if(values(text.replace(sum[0],' ')).some(n=>n!==unitGb))return ambiguous('conflicting_kit_spec');
  return {status:'resolved',unitGb,isKit:true,sticks:amounts.length};
 }
 const amounts=unique(values(text).filter(n=>n>=2&&n<=1024&&![2.5,4,5].includes(n)));
 if(!amounts.length)return {status:'unknown',reason:'no_memory_capacity'};
 if(amounts.length>1)return ambiguous('multiple_capacities');
 return {status:'resolved',unitGb:amounts[0],isKit:/套条|套装|双通道/.test(text)};
}

export function parsePartMemoryGb(part,{useDisplayName=false}={}){
 const qty=Number(part.qty??1);
 if(!Number.isInteger(qty)||qty<1||qty>1000)return ambiguous('invalid_qty');
 const override=part.capacityOverrides?.memoryGb;
 const spec=!useDisplayName&&Number.isFinite(override)&&override>0
  ?{status:'resolved',unitGb:override,source:'override'}
  :{...parseSpec(standardText(useDisplayName?part.displayName||part.name:part.name),{singlePart:true}),source:'name'};
 if(spec.status!=='resolved')return spec;
 return {...spec,qty,totalGb:spec.unitGb*qty,kitMultipliedByQty:!!spec.isKit&&qty>1};
}

export function resolveConfigMemory(config,{side='actual'}={}){
 const parts=side==='actual'?actualParts(config):config.parts||[];
 const rows=parts.filter(isMemoryPart).map(part=>({part,...parsePartMemoryGb(part)}));
 if(!rows.length)return {status:'none',totalGb:null,rows};
 const invalid=rows.find(row=>row.status!=='resolved');
 if(invalid)return {status:'unknown',reason:invalid.reason,totalGb:null,rows};
 return {status:'resolved',totalGb:rows.reduce((sum,row)=>sum+row.totalGb,0),rows,warnings:rows.filter(row=>row.kitMultipliedByQty)};
}

// 裸型号只接受明确的独显系列。6800、7700 等与内存频率或 CPU 重合，需 RX 前缀或 XT 等后缀。
const gpuModel=/(?<![A-Z0-9])(?:(?:RTX|GTX|RX)\s*(?:PRO\s*)?[A-Z]?\d{3,4}|(?:ARC\s*)?(?:A(?:310|380|580|750|770)|B5[78]0)|16[56]0|20[678]0|30[56789]0|40[6789]0|50[56789]0|6[679][05]0|7[689]00|90[67]0|(?:5600|6800|7700)\s*XT)/;
// 型号后允许 TiS 等后缀和短系列词，但不跨加号、数字或内存标签。
const gpuSuffix=/\s*(?:D(?:\s*V2)?|TI(?:\s*S(?:UPER)?)?|S(?:UPER)?|XTX?|GRE)?\s*(?:(?!内存|标配|主板|DDR)[A-Z一-龥]){0,6}/;
const vram=/\s*(?:4|6|8|10|11|12|16|20|24|32|48|96)\s*GB?(?![A-Z0-9])/;
const gpuWithVram=new RegExp(gpuModel.source+gpuSuffix.source+vram.source,'g');
function maskVram(match,index,text){
 // 频率和处理器后的容量属于标配，即使数值碰巧也是显卡型号。
 if(/(?:DDR[345]|D[45]|[RI][3579]|锐龙|RYZEN|CPU)\s*-?\s*$/.test(text.slice(0,index)))return match;
 if(/^\s*(?:内存(?!\s*\d)|DDR[345]|D[45])/.test(text.slice(index+match.length)))return match;
 return ' ';
}

export function extractClaimedMemory(raw){
 // 先遮住与显卡型号直接相连的显存和固态容量，不能跨越加号吞掉下一段。
 const textBeforeFilter=standardText(raw)
  .replace(gpuWithVram,maskVram)
  .replace(/\d+\s*GB?\s*(?:显存|显卡|独显|GDDR|固态|硬盘|SSD|NVME|M\.2|机械|HDD)(?!\s*\d+\s*[GT])|(?:显存|显卡|独显|固态|硬盘|SSD|NVME|M\.2|机械|HDD)\s*\d+\s*GB?/g,' ')
  .replace(/(?<!\d)[4-9]\d{3}G\b/g,' ')
  // 三段、四段配置末尾的 128G 通常是固态。显式内存、单件套条不走此规则。
  .replace(/(\+[^+]*\d\s*GB?\s*)\+\s*128\s*GB?(?=\s*(?:$|[丨|]|[^\s+丨|]{1,12}版(?:\s|$)))/,'$1');
 const text=textBeforeFilter.replace(capacity,(match,n,index)=>{
   // 未标明内存的 256G、512G 等通常是固态，显式 256G 内存则保留。
   const explicit=/^(?:\s*(?:内存|DDR[345]|D[45]|套条|双条))/.test(textBeforeFilter.slice(index+match.length))
    ||/(?:内存|DDR[345]|D[45])\s*$/.test(textBeforeFilter.slice(0,index));
   return commonGb.has(Number(n))||explicit?match:' ';
  });
 const tier=text.match(tiers);
 if(tier)return {status:'multi_tier',tiersGb:unique(values(tier[0])),raw};
 const spec=parseSpec(text);
 if(spec.status==='unknown')return {status:'absent',claimedGb:null};
 if(spec.status==='ambiguous')return {...spec,candidates:unique(values(text)),raw};
 return {status:'resolved',claimedGb:spec.unitGb,raw};
}

// 只检查实际生效的文字层。补白方图绘制长图，专用方图独立使用 skuTextStyles。
function outputTexts(config,{channels=['shortName','poster','sku'],useMaintenanceShortName=false,shortNameText=config.shortName,skuMode=null}){
 const texts=[];
 if(channels.includes('shortName'))texts.push(['shortName',useMaintenanceShortName?maintenanceShortName(config):shortNameText]);
 if(!channels.some(channel=>channel==='poster'||channel==='sku'))return texts;
 const base=posterShortName({...config,parts:config.parts||[]});
 if(!base)return texts;
 function add(channel,styles){
  const custom=styles?.['header.subtitle'];
  if(!custom?.hidden)texts.push([channel,custom?.text??base]);
 }
 if(channels.includes('poster'))add('poster',config.textStyles);
 if(channels.includes('sku')){
  if(skuMode!=='dedicated')add('padded',config.textStyles);
  if(skuMode!=='padded')add('sku',config.skuTextStyles);
 }
 return texts;
}

export function checkConfigMemoryConsistency(config,options={}){
 const actual=resolveConfigMemory(config),display=resolveConfigMemory(config,{side:'display'});
 const issues=[],base=actual.status==='none'?display:actual,actualGb=base.totalGb;
 function add(code,channel,claimedGb,severity='error',extra={}){
  issues.push({code,channel,severity,claimedGb,actualGb,overPromise:claimedGb!=null&&actualGb!=null&&claimedGb>actualGb,...extra});
 }
 if(actual.totalGb!=null&&display.totalGb!=null&&actual.totalGb!==display.totalGb)
  add('DISPLAY_ACTUAL_MEMORY_MISMATCH','display',display.totalGb);
 for(const row of display.rows){
  if(!row.part.displayName||row.totalGb==null)continue;
  const alias=parsePartMemoryGb(row.part,{useDisplayName:true});
  if(alias.status==='resolved'&&alias.totalGb!==row.totalGb)
   add('DISPLAY_NAME_MEMORY_MISMATCH','displayName',alias.totalGb,'error',{actualGb:row.totalGb,overPromise:alias.totalGb>row.totalGb,part:row.part});
 }
 if([actual,display].some(side=>side.status==='unknown'||side.warnings?.length))
  add('MEMORY_CAPACITY_AMBIGUOUS','parts',null,'warning');
 if(actualGb!=null)for(const [channel,text] of outputTexts(config,options)){
  const claim=extractClaimedMemory(text);
  if(claim.status==='resolved'&&claim.claimedGb!==actualGb)
   add(channel==='shortName'?'SHORTNAME_MEMORY_MISMATCH':'POSTER_SUBTITLE_MEMORY_MISMATCH',channel,claim.claimedGb,'error',{text});
  if(claim.status==='multi_tier'){
   const included=claim.tiersGb.includes(actualGb);
   add(included?'MULTI_TIER_INCLUDE_ACTUAL':'MULTI_TIER_EXCLUDE_ACTUAL',channel,null,included?'warning':'error',{...claim,overPromise:Math.min(...claim.tiersGb)>actualGb});
  }
  if(claim.status==='ambiguous')add('TEXT_MEMORY_AMBIGUOUS',channel,null,'warning',claim);
 }
 const canSync=display.status==='resolved'&&!issues.some(issue=>issue.channel.startsWith('display'))
  &&issues.some(issue=>issue.channel!=='parts');
 return {config,actual,display,issues,canSync};
}

export function checkConfigsMemoryConsistency(configs,options={}){
 return configs.map(c=>checkConfigMemoryConsistency(c,options)).filter(row=>row.issues.length);
}
