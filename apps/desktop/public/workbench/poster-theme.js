/** 店铺海报主题默认元数据与配色入口：集中维护三店默认色板、服务条色与升级说明色，供渲染器、工作区标准化与店铺默认图片样式共用。 */
export const SHOP_IDS=Object.freeze({intel:'intel',gigabyte:'gigabyte',jonsbo:'jonsbo'});

/** 三店基础身份默认值（仅静态元数据，不包含任何业务配置或示例样本）。 */
export const SHOP_DEFAULT_META=Object.freeze({
 intel:Object.freeze({id:'intel',name:'英特尔官方旗舰店',shortName:'英特尔',brandText:'intel.',defaultTheme:'light'}),
 gigabyte:Object.freeze({id:'gigabyte',name:'技嘉旗舰店',shortName:'技嘉',brandText:'AORUS',defaultTheme:'light'}),
 jonsbo:Object.freeze({id:'jonsbo',name:'乔思伯官方旗舰店',shortName:'乔思伯',brandText:'JONSBO',defaultTheme:'light'})
});

/** 读取指定店铺和深浅主题下的内置 6 色板。 */
export function shopPalette(shopId,theme='light'){
 if(shopId===SHOP_IDS.gigabyte){
  return theme==='dark'
   ? {bg:'#1e1f21',text:'#f5f5f5',accent:'#ff6400',line:'#55575a',muted:'#c1c3c6',panel:'#343638'}
   : {bg:'#ffffff',text:'#191a20',accent:'#008d96',line:'#d8e1e3',muted:'#68777a',panel:'#eef5f6'};
 }
 if(shopId===SHOP_IDS.jonsbo){
  return theme==='dark'
   ? {bg:'#222326',text:'#f4f4f2',accent:'#d7d8da',line:'#5a5c61',muted:'#c0c1c4',panel:'#3a3c40'}
   : {bg:'#ffffff',text:'#202124',accent:'#4a4d52',line:'#d4d5d7',muted:'#72757a',panel:'#eff0f1'};
 }
 return theme==='dark'
  ? {bg:'#102d50',text:'#f0f6fd',accent:'#8fd2ff',line:'#3d6185',muted:'#b7cbe1',panel:'#244c73'}
  : {bg:'#ffffff',text:'#132b50',accent:'#0070dc',line:'#deebf7',muted:'#6b85a3',panel:'#eff6fd'};
}

/** 读取指定店铺和主题下的升级说明默认文字色。 */
export const shopUpgradeColor=(shopId,theme,palette=shopPalette(shopId,theme))=>
 shopId===SHOP_IDS.gigabyte?(theme==='dark'?'#ff6400':'#ff32af')
 :shopId===SHOP_IDS.jonsbo?(theme==='dark'?'#ffce88':'#97531b')
 :palette.accent;

/** 读取指定店铺和主题下的服务区背景色。 */
export const shopServiceColor=(shopId,theme)=>
 shopId===SHOP_IDS.jonsbo?(theme==='dark'?'#484a50':'#35383d')
 :shopId===SHOP_IDS.gigabyte?(theme==='dark'?'#2b2d30':'#deebf7')
 :theme==='dark'?'#194779':'#173e76';

/** 读取服务区对应的文字色。 */
export const shopServiceTextColor=(shopId,theme)=>shopId===SHOP_IDS.gigabyte?'#ff6400':'#ffffff';
