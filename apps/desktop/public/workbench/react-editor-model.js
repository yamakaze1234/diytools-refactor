import {configHardwareIssues} from './component-hardware.js';
/** 将既有业务计算转成只读展示模型；React 不重复实现核算、来源与升级规则。 */
import {addonCheck,addonChecks,addonItems} from './addon-data.js';
import {posterExtraRows} from './config-extras.js';
import {posterFontFamily} from './poster-fonts.js';
export function addonStatusModel(a,costs,originals=[]){
 const cents=v=>v==null?'待补充':'¥'+(v/100).toFixed(2);
 if(a.choices!==undefined)return {children:addonChecks(a).map(v=>({...addonStatusModel(v,costs,originals),text:v.text}))};
 if(!addonItems(a).length)return {textOnly:true};
 const r=addonCheck(a,costs,originals),quoted=/^[+＋]\s*(\d+(?:\.\d{1,2})?)\s*元/.exec(a.text||'');
 return {...r,name:(r.name||r.reason)+(a.goodsId?' · ID '+a.goodsId:''),mismatch:(a.qty??1)===1&&a.priceCents!=null&&!!quoted&&Math.round(Number(quoted[1])*100)!==a.priceCents,fields:[...r.fields].sort((a,b)=>Number(b.key==='tax')-Number(a.key==='tax')).map(f=>({...f,text:`${f.label}：原配件 ${cents(f.originalPriceCents)} ＋ 加购价 ${cents(a.priceCents)} − 新配件成本 ${cents(f.costCents)} ＝ 差价 ${cents(f.diffCents)}`}))};
}
export function editorModel(tab,c,{palette,fonts,selectedModule}={}){
 const model={tab,config:c,selectedModule,hardwareIssues:configHardwareIssues(c)};
 if(tab==='perks')return {...model,sections:['addons','benefits'].map(kind=>({kind,module:c.modules.find(module=>module.type===kind),rows:posterExtraRows(c,kind)}))};
 return {...model,palette,fonts,config:{...c,resolvedFont:posterFontFamily(c.fontFamily),modules:c.modules.map(m=>({...m,resolvedFont:m.fontFamily?posterFontFamily(m.fontFamily):''}))}};
}
