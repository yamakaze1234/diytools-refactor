/** 本店默认图片样式与图片显示店名纯辅助模块：统一校验、归一化与出图投影，按店严格隔离并与 ERP 店铺名解耦。 */
import {posterModules} from './core.js';
import {usesTemplateService} from './service-promises.js';
import {SHOP_DEFAULT_META,shopPalette,shopServiceColor,shopServiceTextColor,shopUpgradeColor} from './poster-theme.js';

export const POSTER_SHOP_NAME_MAX=60;
export const POSTER_BRAND_TEXT_MAX=32;
export const POSTER_FOOTER_TEXT_MAX=120;
export const POSTER_UPGRADE_SIZE_MIN=10;
export const POSTER_UPGRADE_SIZE_MAX=24;
export const POSTER_TEMPLATE_THEMES=Object.freeze(['light','dark']);
export const POSTER_TEMPLATE_FONTS=Object.freeze(['阿里巴巴普惠体','抖音美好体']);
export const POSTER_TEMPLATE_SKU_MODES=Object.freeze(['padded','dedicated']);
export const POSTER_TEMPLATE_UPGRADE_WEIGHTS=Object.freeze([400,500,600,700]);
export const POSTER_PALETTE_KEYS=Object.freeze(['bg','panel','text','accent','muted','line','serviceBg']);
export const POSTER_TEMPLATE_KEYS=Object.freeze([
 'brandText','brands','theme','fontFamily','skuMode','palette','themes',
 'upgradeColor','upgradeSize','upgradeWeight',
 'caseVisible','showUpgrades','showAddons','showService','footerText'
]);

const CONTROL_CHAR_RE=/[\x00-\x1f\x7f]/;
const HEX_COLOR_RE=/^#[0-9a-fA-F]{6}$/;
const ALLOWED_TEMPLATE_KEYS=new Set(POSTER_TEMPLATE_KEYS);
const ALLOWED_PALETTE_KEYS=new Set(POSTER_PALETTE_KEYS);
const FORBIDDEN_PROTO_KEYS=new Set(['__proto__','constructor','prototype']);

const isPlainObject=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype);
const shopMeta=shopId=>Object.hasOwn(SHOP_DEFAULT_META,shopId)?SHOP_DEFAULT_META[shopId]:{id:shopId,name:'',brandText:'',defaultTheme:'light'};

// 只允许内嵌 PNG，限制解码尺寸，避免引用本机路径或远程地址。
export const BRAND_PNG_MAX_BYTES=256*1024;
const PNG_PREFIX='data:image/png;base64,';
export function validBrandPng(src){
 if(typeof src!=='string'||src.length>PNG_PREFIX.length+4*Math.ceil(BRAND_PNG_MAX_BYTES/3)||!src.startsWith('data:image/png;base64,iVBORw0KGgo'))return false;
 try{
  // 边界相邻的文件可能有相同编码长度，按解码字节数判定，并拒绝非标准编码。
  const encoded=src.slice(PNG_PREFIX.length),bytes=atob(encoded);
  if(bytes.length>BRAND_PNG_MAX_BYTES||btoa(bytes)!==encoded)return false;
  const view=new DataView(Uint8Array.from(bytes.slice(0,24),c=>c.charCodeAt(0)).buffer);
  return bytes.slice(12,16)==='IHDR'&&bytes.slice(-8,-4)==='IEND'&&[16,20].every(i=>view.getUint32(i)>0&&view.getUint32(i)<=2048);
 }catch{return false;}
}
function normalizeBrands(raw,strict){
 if(raw===undefined)return {};
 const brands={};
 if(isPlainObject(raw)&&Object.keys(raw).every(k=>POSTER_TEMPLATE_THEMES.includes(k))){
  for(const key of POSTER_TEMPLATE_THEMES){
   const b=raw[key];
   if(!isPlainObject(b)||Object.keys(b).some(k=>!['mode','text','fontFamily','color','size','png'].includes(k))
    ||!['default','text','png','off'].includes(b.mode)
    ||typeof b.text!=='string'||CONTROL_CHAR_RE.test(b.text)||b.text.length>POSTER_BRAND_TEXT_MAX
    ||(b.mode==='text'&&!b.text.trim())||!POSTER_TEMPLATE_FONTS.includes(b.fontFamily)
    ||!isValidHexColor(b.color)||!Number.isInteger(b.size)||b.size<10||b.size>96
    ||(b.png!==''&&!validBrandPng(b.png))||(b.mode==='png'&&!b.png))continue;
   brands[key]={mode:b.mode,text:b.text,fontFamily:b.fontFamily,color:b.color,size:b.size,png:b.png};
  }
 }
 if(brands.light&&brands.dark)return {brands};
 if(strict)throw Error('请检查两套品牌标识的文字、字体、颜色、大小（10–96）及 PNG 图片');
 return {};
}

/** 校验合法 6 位十六进制颜色 `#rrggbb`。 */
export function isValidHexColor(value){
 return typeof value==='string'&&HEX_COLOR_RE.test(value.trim());
}

/** 规范化 6 位十六进制颜色为小写格式。 */
function normalizeHexColor(value,fallback,strict,label){
 if(value===undefined||value===null||value===''){
  if(strict)throw Error(`${label}必须为合法 #rrggbb 颜色`);
  return fallback;
 }
 if(!isValidHexColor(value)){
  if(strict)throw Error(`${label}必须为合法 #rrggbb 颜色`);
  return fallback;
 }
 return value.trim().toLowerCase();
}

/** 校验并规范化「图片显示店名」（上限 60 字，禁止控制字符；空字符串表示沿用内置店名）。 */
export function normalizePosterShopName(raw,{strict=false}={}){
 if(raw===undefined||raw===null)return '';
 if(typeof raw!=='string'){
  if(strict)throw Error('图片显示店名必须为字符串');
  return '';
 }
 if(CONTROL_CHAR_RE.test(raw)){
  if(strict)throw Error('图片显示店名不能包含控制字符');
  raw=raw.replace(/[\x00-\x1f\x7f]+/g,' ');
 }
 const trimmed=raw.trim();
 if(trimmed.length>POSTER_SHOP_NAME_MAX){
  if(strict)throw Error(`图片显示店名最多 ${POSTER_SHOP_NAME_MAX} 字`);
  return trimmed.slice(0,POSTER_SHOP_NAME_MAX);
 }
 return trimmed;
}

/** 解析当前店铺配置图与 SKU 图顶部显示的店铺名称（与 ERP 店铺名彻底隔离）。 */
export function resolveShopPosterDisplayName(shopId,settings){
 const custom=normalizePosterShopName(settings?.posterShopName);
 return custom||shopMeta(shopId).name;
}

/** 读取指定店铺与主题下的真实默认 6 色板 + 服务条底色。 */
export function defaultShopPosterPalette(shopId,theme='light'){
 const safeTheme=theme==='dark'?'dark':'light';
 const base=shopPalette(shopId,safeTheme);
 return {
  bg:base.bg.toLowerCase(),
  panel:base.panel.toLowerCase(),
  text:base.text.toLowerCase(),
  accent:base.accent.toLowerCase(),
  muted:base.muted.toLowerCase(),
  line:base.line.toLowerCase(),
  serviceBg:shopServiceColor(shopId,safeTheme).toLowerCase()
 };
}

/** 两套模板只分开保存颜色，其余字段由店铺共用。 */
function normalizeColors(raw,defaults,strict){
 // 6 色板 + serviceBg
 const palette={...defaults.palette};
 if(raw.palette!==undefined){
  if(!isPlainObject(raw.palette)){
   if(strict)throw Error('配色色板必须为对象');
  }else{
   if(strict){
    for(const key of Object.keys(raw.palette)){
     if(FORBIDDEN_PROTO_KEYS.has(key)||!ALLOWED_PALETTE_KEYS.has(key)){
      throw Error(`配色色板包含不允许的字段：${key}`);
     }
    }
   }
   for(const key of POSTER_PALETTE_KEYS){
    if(Object.hasOwn(raw.palette,key)){
     palette[key]=normalizeHexColor(raw.palette[key],defaults.palette[key],strict,`配色 ${key}`);
    }else if(strict){
     throw Error(`配色色板缺少必填颜色：${key}`);
    }
   }
  }
 }else if(strict){
  throw Error('本店默认图片样式缺少配色色板');
 }

 // 升级说明文字色
 const upgradeColor=Object.hasOwn(raw,'upgradeColor')
  ? normalizeHexColor(raw.upgradeColor,defaults.upgradeColor,strict,'升级说明字色')
  : (strict?normalizeHexColor(undefined,defaults.upgradeColor,true,'升级说明字色'):defaults.upgradeColor);

 return {palette,upgradeColor};
}

function defaultColors(shopId,theme){
 const palette=defaultShopPosterPalette(shopId,theme);
 return {palette,upgradeColor:shopUpgradeColor(shopId,theme,palette).toLowerCase()};
}

/** 生成指定店铺的默认图片样式对象（对齐工作台真实主题与色板，无虚构预设）。 */
export function defaultShopPosterTemplate(shopId,theme){
 const meta=shopMeta(shopId);
 const safeTheme=POSTER_TEMPLATE_THEMES.includes(theme)?theme:meta.defaultTheme;
 const themes={light:defaultColors(meta.id,'light'),dark:defaultColors(meta.id,'dark')};
 return {
  brandText:meta.brandText,
  theme:safeTheme,
  fontFamily:POSTER_TEMPLATE_FONTS[0],
  skuMode:POSTER_TEMPLATE_SKU_MODES[0],
  themes,
  ...themes[safeTheme],
  upgradeSize:15,
  upgradeWeight:500,
  caseVisible:true,
  showUpgrades:true,
  showAddons:true,
  showService:true,
  footerText:'配置以所选方案为准'
 };
}

/**
 * 归一化并校验本店默认图片样式。
 * - `strict: true` 用于保存提交与 NAS API 入口：拒绝未知字段、非法颜色、越界字号、非法字重/主题/字体/布尔值。
 * - `strict: false` 用于加载旧状态或回填默认值：按本店真实默认色板补全缺失项。
 */
export function normalizeShopPosterTemplate(shopId,raw,{strict=false}={}){
 const meta=shopMeta(shopId);
 if(raw===undefined||raw===null){
  if(strict)throw Error('本店默认图片样式不能为空');
  return defaultShopPosterTemplate(meta.id);
 }
 if(!isPlainObject(raw)){
  if(strict)throw Error('本店默认图片样式格式无效');
  return defaultShopPosterTemplate(meta.id);
 }
 const rawKeys=Object.keys(raw);
 if(strict){
  for(const key of rawKeys){
   if(FORBIDDEN_PROTO_KEYS.has(key)||!ALLOWED_TEMPLATE_KEYS.has(key)){
    throw Error(`本店默认图片样式包含不允许的字段：${key}`);
   }
  }
 }
 // 主题
 let theme=meta.defaultTheme;
 if(raw.theme!==undefined){
  if(!POSTER_TEMPLATE_THEMES.includes(raw.theme)){
   if(strict)throw Error('默认图片主题必须为 light 或 dark');
  }else{
   theme=raw.theme;
  }
 }
 const defaults=defaultShopPosterTemplate(meta.id,theme);

 // 品牌标识（上限 32 字，空串允许并代表沿用内置 brandText）
 let brandText=defaults.brandText;
 if(raw.brandText!==undefined){
  if(typeof raw.brandText!=='string'||CONTROL_CHAR_RE.test(raw.brandText)){
   if(strict)throw Error('品牌标识格式无效');
  }else{
   const trimmed=raw.brandText.trim();
   if(trimmed.length>POSTER_BRAND_TEXT_MAX){
    if(strict)throw Error(`品牌标识最多 ${POSTER_BRAND_TEXT_MAX} 字`);
    brandText=trimmed.slice(0,POSTER_BRAND_TEXT_MAX);
   }else{
    brandText=trimmed;
   }
  }
 }

 // 内置字体
 let fontFamily=defaults.fontFamily;
 if(raw.fontFamily!==undefined){
  if(!POSTER_TEMPLATE_FONTS.includes(raw.fontFamily)){
   if(strict)throw Error('内置字体仅支持阿里巴巴普惠体或抖音美好体');
  }else{
   fontFamily=raw.fontFamily;
  }
 }

 // 默认 SKU 图模式
 let skuMode=defaults.skuMode;
 if(raw.skuMode!==undefined){
  if(!POSTER_TEMPLATE_SKU_MODES.includes(raw.skuMode)){
   if(strict)throw Error('默认 SKU 图模式必须为 padded 或 dedicated');
  }else{
   skuMode=raw.skuMode;
  }
 }

 // 旧数据只有默认侧，另一侧按本店内置配色补齐。新版以 themes 为准，顶层始终镜像默认侧。
 const legacy=normalizeColors(raw,defaults.themes[theme],strict);
 const themes=defaults.themes;
 themes[theme]=legacy;
 if(raw.themes!==undefined){
  if(strict&&(!isPlainObject(raw.themes)||Object.keys(raw.themes).some(k=>!POSTER_TEMPLATE_THEMES.includes(k))))throw Error('主题配色格式无效');
  for(const key of POSTER_TEMPLATE_THEMES){
   const side=raw.themes?.[key];
   if(!isPlainObject(side)){
    if(strict)throw Error('缺少主题配色：'+key);
    continue;
   }
   if(strict&&Object.keys(side).some(k=>k!=='palette'&&k!=='upgradeColor'))throw Error('主题配色包含不允许的字段');
   themes[key]=normalizeColors(side,themes[key],strict);
  }
 }
 const {palette,upgradeColor}=themes[theme];

 let upgradeSize=defaults.upgradeSize;
 if(Object.hasOwn(raw,'upgradeSize')){
  const n=Number(raw.upgradeSize);
  if(typeof raw.upgradeSize==='boolean'||raw.upgradeSize===''||!Number.isFinite(n)||n<POSTER_UPGRADE_SIZE_MIN||n>POSTER_UPGRADE_SIZE_MAX){
   if(strict)throw Error(`升级文字字号须在 ${POSTER_UPGRADE_SIZE_MIN}-${POSTER_UPGRADE_SIZE_MAX} 之间`);
  }else{
   upgradeSize=Math.round(n);
  }
 }else if(strict){
  throw Error('本店默认图片样式缺少升级文字字号');
 }

 let upgradeWeight=defaults.upgradeWeight;
 if(Object.hasOwn(raw,'upgradeWeight')){
  const w=Number(raw.upgradeWeight);
  if(typeof raw.upgradeWeight==='boolean'||!POSTER_TEMPLATE_UPGRADE_WEIGHTS.includes(w)){
   if(strict)throw Error('升级字重仅支持 400 / 500 / 600 / 700');
  }else{
   upgradeWeight=w;
  }
 }else if(strict){
  throw Error('本店默认图片样式缺少升级字重');
 }

 // 显示开关
 const readBool=(key,fallback)=>{
  if(!Object.hasOwn(raw,key)){
   if(strict)throw Error(`本店默认图片样式缺少开关字段：${key}`);
   return fallback;
  }
  if(typeof raw[key]!=='boolean'){
   if(strict)throw Error(`开关字段 ${key} 必须为布尔值`);
   return fallback;
  }
  return raw[key];
 };
 const caseVisible=readBool('caseVisible',defaults.caseVisible);
 const showUpgrades=readBool('showUpgrades',defaults.showUpgrades);
 const showAddons=readBool('showAddons',defaults.showAddons);
 const showService=readBool('showService',defaults.showService);

 // 页脚说明（上限 120 字）
 let footerText=defaults.footerText;
 if(Object.hasOwn(raw,'footerText')){
  if(typeof raw.footerText!=='string'||CONTROL_CHAR_RE.test(raw.footerText)){
   if(strict)throw Error('页脚说明格式无效');
  }else if(raw.footerText.length>POSTER_FOOTER_TEXT_MAX){
   if(strict)throw Error(`页脚说明最多 ${POSTER_FOOTER_TEXT_MAX} 字`);
   footerText=raw.footerText.slice(0,POSTER_FOOTER_TEXT_MAX);
  }else{
   footerText=raw.footerText;
  }
 }else if(strict){
  throw Error('本店默认图片样式缺少页脚说明');
 }

 return {
  brandText,
  ...normalizeBrands(raw.brands,strict),
  theme,
  fontFamily,
  skuMode,
  themes,
  palette,
  upgradeColor,
  upgradeSize,
  upgradeWeight,
  caseVisible,
  showUpgrades,
  showAddons,
  showService,
  footerText
 };
}

/**
 * 计算绘图副本上服务承诺模块应使用的文案：
 * - 仅当显式 `overrideServiceText: true`（如店铺设置 Tab 4 实时预览 Tab 2 草稿）或主机模板时覆盖；
 * - 普通配置若已单独保存非空服务承诺文案，必须原样保留，绝不替换为店铺默认文案；
 * - 仅当配置本身服务承诺为空白时，才在绘图副本中补填店铺默认服务承诺。
 */
function resolveServiceModuleText(existingText,serviceText,{overrideServiceText=false,config=null}={}){
 if(overrideServiceText&&typeof serviceText==='string')return serviceText;
 if(usesTemplateService(config)&&typeof serviceText==='string')return serviceText;
 if(typeof existingText==='string'&&existingText.trim().length>0)return existingText;
 if(typeof serviceText==='string'&&serviceText.trim().length>0)return serviceText;
 return typeof existingText==='string'?existingText:'';
}

/** 自动填入的 theme 只在店铺没有默认模板时使用。 */
export function resolvePosterTheme(config,template,previewTheme=null){
 return [previewTheme,config.productTheme,template?.theme,config.theme].find(value=>POSTER_TEMPLATE_THEMES.includes(value));
}

/**
 * 将已保存或草稿中的本店默认图片样式与图片显示店名应用到配置绘图副本，不修改调用方原对象。
 * 兼容旧行为：若店铺未保存过 `posterShopName` 与 `posterTemplate` 且未传 `forceApply`/`overrideServiceText`，保持原配置（含单独保存的服务承诺）100% 不变。
 */
export function applyShopPosterTemplateToConfig(config,shopSettings,{serviceText,overrideServiceText=false,forceApply=false,skuMode=null,previewTheme=null}={}){
 if(!config||typeof config!=='object')return config;
 const next=structuredClone(config);
 const shopId=next.shopId;
 const meta=shopMeta(shopId);
 const customShopName=normalizePosterShopName(shopSettings?.posterShopName);
 const hasCustomName=customShopName.length>0;
 const hasSavedTemplate=Boolean(shopSettings?.posterTemplate&&typeof shopSettings.posterTemplate==='object');

 if(!hasCustomName&&!hasSavedTemplate&&!forceApply&&!overrideServiceText){
  // 仅当配置本身服务承诺为空白或为主机模板时才在副本补填默认服务承诺，绝不覆盖旧配置单独保存的服务承诺。
  if(typeof serviceText==='string'&&serviceText.trim().length>0){
   const currentModules=posterModules(next);
   const needsFill=currentModules.some(m=>m.type==='service'&&(usesTemplateService(next)||!String(m.text??'').trim()));
   if(needsFill){
    next.modules=currentModules.map(m=>m.type==='service'
     ? {...m,text:resolveServiceModuleText(m.text,serviceText,{overrideServiceText:false,config:next})}
     : m);
   }
  }
  return next;
 }

 // 独立应用「图片显示店名」，空值时回退到内置店铺名（绝不读取 erpShopName）。
 if(hasCustomName){
  next.shop=customShopName;
 }else if(forceApply){
  next.shop=meta.name;
 }

 if(hasSavedTemplate||forceApply){
  const saved=normalizeShopPosterTemplate(shopId,shopSettings?.posterTemplate);
  const theme=resolvePosterTheme(next,saved,previewTheme);
  const tpl={...saved,theme,...saved.themes[theme]};
  // 品牌只存在于绘图副本，保留排版工具的位置与变换。
  const brand=tpl.brands?.[theme];
  next.brandText=brand?.mode==='text'?brand.text:tpl.brandText||meta.brandText;
  if(brand&&brand.mode!=='default'){
   next.posterBrand={...brand,shopId};
   for(const field of ['textStyles','skuTextStyles']){
    const styles=next[field]??={},old=styles['header.brand']||{};
    const position=Object.fromEntries(['x','y','width'].filter(k=>Number.isFinite(old[k])).map(k=>[k,old[k]]));
    styles['header.brand']={...position,fontFamily:brand.fontFamily,color:brand.color,size:brand.size};
   }
  }else delete next.posterBrand;
  next.theme=tpl.theme;
  // 同步绘图副本上的链接主题，避免 poster.js 内 productPosterConfig 回切为旧主题。
  if('productTheme' in next)next.productTheme=tpl.theme;
  next.fontFamily=tpl.fontFamily;
  next.palette={
   bg:tpl.palette.bg,
   panel:tpl.palette.panel,
   text:tpl.palette.text,
   accent:tpl.palette.accent,
   muted:tpl.palette.muted,
   line:tpl.palette.line
  };
  next.upgradeColor=tpl.upgradeColor;
  next.upgradeSize=tpl.upgradeSize;
  next.upgradeWeight=tpl.upgradeWeight;
  next.caseVisible=tpl.caseVisible;
  next.showUpgrades=tpl.showUpgrades;
  const effectiveSkuMode=POSTER_TEMPLATE_SKU_MODES.includes(skuMode)?skuMode:tpl.skuMode;
  next.skuMode=effectiveSkuMode;
  next.skuExportMode=effectiveSkuMode;
  next.footer=tpl.footerText;

  // 若旧配置把某些头部字段写入 textStyles.text，清除对店名/品牌的覆盖以便店级默认立即生效。
  for(const styleField of ['textStyles','skuTextStyles']){
   if(!next[styleField]||typeof next[styleField]!=='object')continue;
   if(next[styleField]['header.shop']&&Object.hasOwn(next[styleField]['header.shop'],'text')){
    next[styleField]['header.shop']={...next[styleField]['header.shop']};
    delete next[styleField]['header.shop'].text;
   }
   if(next[styleField]['header.brand']&&Object.hasOwn(next[styleField]['header.brand'],'text')){
    next[styleField]['header.brand']={...next[styleField]['header.brand']};
    delete next[styleField]['header.brand'].text;
   }
  }

  const modules=posterModules(next).map(m=>{
   if(m.type==='addons')return {...m,visible:tpl.showAddons};
   if(m.type==='service'){
    return {
     ...m,
     visible:tpl.showService,
     background:tpl.palette.serviceBg,
     color:m.color||shopServiceTextColor(shopId,tpl.theme),
     text:resolveServiceModuleText(m.text,serviceText,{overrideServiceText,config:next})
    };
   }
   if(m.type==='footer'){
    return {...m,visible:Boolean(tpl.footerText&&tpl.footerText.trim())};
   }
   return m;
  });
  next.modules=modules;
 }else if(overrideServiceText&&typeof serviceText==='string'){
  // 仅用于预览显式覆盖服务承诺（例如 Tab 2 草稿联动 Tab 4 预览）。
  next.modules=posterModules(next).map(m=>m.type==='service'?{...m,text:serviceText}:m);
 }

 return next;
}
