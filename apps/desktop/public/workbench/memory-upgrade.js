import {partUpgradeText} from './hardware-upgrade.js';
// 识别内存双条翻倍文案，兼容 *2、×2、＊2 以及容量后的 x2/X2，避免误判 *20 等位数。
export const isDoubleMemoryText=text=>/(?:[＊*×]|(?<=[\dgG])\s*[xX])\s*2(?!\d)/.test(text||'');
/** 判断配件升级描述是否表示内存容量翻倍。 */
export const doubleMemoryUpgrade=p=>p?.slot==='内存'&&Number(p.qty)===2&&isDoubleMemoryText(p.upgrade);
export const memoryUpgradeKey=p=>JSON.stringify([p.sourceId||'',p.goodsId||'',p.upgrade||'']);
/** 判断两根内存的双条升级是否处于默认自动隐藏状态。 */
export const memoryUpgradeHidden=p=>doubleMemoryUpgrade(p)&&p.memoryUpgradeConfirmed!==memoryUpgradeKey(p);
/** 返回该配件需要对外展示的升级文案。 */
export const displayUpgrade=(p,config)=>memoryUpgradeHidden(p)?'':partUpgradeText(p,config);
