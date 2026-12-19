/** 店铺服务承诺默认文案：允许维护新配置默认值，并按明确选项更新现有配置。 */
export const DEFAULT_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价双11';
export const LEGACY_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价双十一';
export const INTEL_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价15天';
const builtins=new Set([DEFAULT_SERVICE_TEXT,LEGACY_SERVICE_TEXT,INTEL_SERVICE_TEXT]);

export const usesTemplateService=c=>!!c?.shopId&&(c.productCategory==='主机模板'||c.isTemplate===true);

// 只替换模板中的完整内置值。旧版可能还在文字样式里保存了一份覆盖值。
export function templateService(config,modules,state){
 // 始终使用模板所属店铺，包括新增店铺。沿用店铺设置的缺省规则并保留显式空串。
 if(!usesTemplateService(config))return config;
 const text=defaultServiceText(state,config.shopId);
 const styles={...config.textStyles};
 const rows=modules.map(m=>{
  if(m.type!=='service')return m;
  const key=m.id+'.text',style=styles[key];
  if(builtins.has(style?.text)){
   styles[key]={...style};
   delete styles[key].text;
  }
  return builtins.has(m.text)?{...m,text}:m;
 });
 return {...config,modules:rows,textStyles:styles};
}
/** 读取店铺自定义服务承诺，缺失时使用内置默认文案。 */
export const defaultServiceText=(state,shopId)=>state.shopSettings?.[shopId]?.serviceText??DEFAULT_SERVICE_TEXT;

// Only explicit opt-in updates existing live configurations; preserve custom copy and styling.
/** 保存默认文案；只有 updateExisting 开启时才同步到已有配置。 */
export function saveServiceDefault(state,shopId,text,updateExisting=false){
 if(typeof text!=='string'||text.length>1000)throw Error('服务承诺最多 1000 字');
 const previous=defaultServiceText(state,shopId),matches=new Set([previous]);
 if(previous===DEFAULT_SERVICE_TEXT)matches.add(LEGACY_SERVICE_TEXT);
 const changed=[];
 if(updateExisting)for(const config of state.configs||[]){
  if(config.shopId!==shopId||config.deletedAt)continue;
  let updated=false;
  for(const module of config.modules||[])if(module.type==='service'&&matches.has(module.text)&&module.text!==text){module.text=text;updated=true;}
  if(updated)changed.push(config.id);
 }
 state.shopSettings??={};state.shopSettings[shopId]??={coupon:0};
 state.shopSettings[shopId].serviceText=text;
 return changed;
}
