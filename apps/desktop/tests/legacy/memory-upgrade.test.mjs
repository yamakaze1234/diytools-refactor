import test from 'node:test';
import assert from 'node:assert/strict';
import {displayUpgrade,memoryUpgradeHidden,memoryUpgradeKey} from '../../public/workbench/memory-upgrade.js';
test('两条内存默认屏蔽双条升级，手动选择按配件与文案确认，其他数量不受影响',()=>{
 const p={slot:'内存',qty:2,goodsId:'1',upgrade:'【+399元 升级8G*2 共16G内存】'};
 assert.equal(memoryUpgradeHidden(p),true);assert.equal(displayUpgrade(p),'');
 p.memoryUpgradeConfirmed=memoryUpgradeKey(p);assert.equal(memoryUpgradeHidden(p),false);assert.equal(displayUpgrade(p),p.upgrade);
 assert.equal(displayUpgrade({...p,goodsId:'2'}),'');assert.equal(displayUpgrade({...p,qty:1}),p.upgrade);
 assert.equal(displayUpgrade({...p,upgrade:'升级16G*20'}),'升级16G*20');assert.equal(displayUpgrade({...p,upgrade:'升级16G×2'}),'');
 // 兼容容量后接小写或大写 x2，避免误判型号后缀或 *20。
 assert.equal(displayUpgrade({...p,upgrade:'【+1599元升级同款16Gx2】'}),'');
 assert.equal(displayUpgrade({...p,upgrade:'升级16G X2'}),'');
 assert.equal(displayUpgrade({...p,upgrade:'升级BX2 24G'}),'升级BX2 24G');
 assert.equal(displayUpgrade({...p,slot:'风扇'}),p.upgrade);
});
