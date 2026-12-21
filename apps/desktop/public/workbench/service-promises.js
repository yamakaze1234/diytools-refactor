/** 店铺服务承诺默认文案：允许维护新配置默认值，并按明确选项更新现有配置。 */
export const DEFAULT_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价双11';
export const LEGACY_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价双十一';
export const INTEL_SERVICE_TEXT='官方直营 | 直播装机 | 顺丰包邮 | 保价15天';

export const usesTemplateService=c=>c?.productCategory==='主机模板'||c?.isTemplate===true;

// 模板画布只读取所属店设置，旧正文和逐字覆盖都不再提供承诺内容。
export function templateService(config,modules,text=''){
 if(!usesTemplateService(config))return config;
 const clearText=values=>{
  const styles={...values};
  for(const module of modules.filter(row=>row.type==='service')){
   const key=module.id+'.text';
   if(styles[key]&&Object.hasOwn(styles[key],'text')){
    styles[key]={...styles[key]};
    delete styles[key].text;
   }
  }
  return styles;
 };
 return {...config,modules:modules.map(module=>module.type==='service'?{...module,text}:module),
  textStyles:clearText(config.textStyles),skuTextStyles:clearText(config.skuTextStyles)};
}

export const templateServiceText=settings=>{
 const text=settings&&Object.hasOwn(settings,'serviceText')?settings.serviceText:null;
 return typeof text==='string'&&text.length<=1000&&text.trim()?text:'';
};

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
