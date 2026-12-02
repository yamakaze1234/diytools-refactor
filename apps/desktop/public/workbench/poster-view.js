/** 预览版式设置：规范版式输入并统一应用到选中配置。 */
// A shop shares its output view; artwork and business fields stay per configuration.
import {normalizePosterView} from './sku-image-mode.js';
export {normalizePosterView} from './sku-image-mode.js';

/** 把同一版式选择应用到目标配置集合。 */
export function applyPosterView(configs,value){
 const view=normalizePosterView(value),ids=[];
 if(!view)return ids;
 for(const config of configs){
  if(config.deletedAt||config.layout===view.layout&&(config.skuMode||'dedicated')===view.skuMode)continue;
  Object.assign(config,view);ids.push(config.id);
 }
 return ids;
}
