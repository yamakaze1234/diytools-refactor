/** 合成文档沿用正式 SKU 字符串字段和维护表投影，长编号不经 Number。 */
import assert from 'node:assert/strict';
import {blankConfig,copyText} from '../public/workbench/core.js';
import {posterShortName,syncAutoShortName} from '../public/workbench/short-name-poster.js';
import {resolveConfigMemory} from '../public/workbench/memory-consistency.js';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {buildLiteWorkbookModel} from '../public/workbench/lite-maintenance-workbook.js';

export const versions=['标准版','进阶版','豪华版','旗舰版','高级版'];
export function sample(i){
 const product={id:i===8?'p1':'p0',name:i===8?'对照链接':'隔离链接',shopId:'intel',spu:'8700000000000000001',configs:[]};
 const c=blankConfig(null,product,'配置'+(i+1));
 Object.assign(c,{id:'c'+i,skuId:'0870000000000000000'+i,price:5000,workspaceOrder:i+1});
 const names={CPU:'i5 14600KF',显卡:'RTX 5060 Ti 16GB',内存:'DDR5 16G',硬盘:'SSD 1TB'};
 for(const p of c.parts)if(names[p.slot])Object.assign(p,{name:names[p.slot],goodsId:String(100+c.parts.indexOf(p)),qty:p.slot==='内存'?2:1});
 c.actualParts=structuredClone(c.parts);
 if(i===2){c.version='典藏版';delete c.shortNameAuto;c.shortName='历史原文';}
 if(i===3){c.version='';c.shortNameAuto=false;c.shortName='手动原文';}
 syncAutoShortName(c);
 return c;
}

export function verifySku(c){
 const {shopId,id,skuId,shortName}=c;
 const rows=buildLiteWorkbookModel({shopId,configs:[c]}).sheets[0].xml.rows;
 const field=name=>rows[2].values[rows[1].values.indexOf(name)];
 assert.equal(field('_配置键'),id);
 assert.equal(field('SKU'),skuId);
 assert.equal(copyText([c],'sku'),skuId);
 if(c.shortNameAuto===true&&resolveConfigMemory(c,{side:'display'}).status!=='unknown')assert.equal(shortName,suggestedName(c,c.nameFormat||'compact'));
 if(shortName===''&&c.shortNameAuto===false){
  // 手动清空沿用各输出端的既有语义，复制拒绝空简称。
  assert.equal(posterShortName(c),'');
  assert.throws(()=>copyText([c],'name'),/尚未填写简称/);
  assert.equal(field('简称'),c.name);
  return ['（空）','拒绝空简称',c.name];
 }
 const values=[posterShortName(c),copyText([c],'name'),field('简称')];
 assert.deepEqual(values,[shortName,shortName,shortName]);
 return values;
}
