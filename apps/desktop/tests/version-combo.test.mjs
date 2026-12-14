import test from 'node:test';
import assert from 'node:assert/strict';
import {sample,versions,verifySku} from './version-fixture.mjs';
import {resolveConfigMemory} from '../public/workbench/memory-consistency.js';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {syncAutoShortName,maintenanceShortName} from '../public/workbench/short-name-poster.js';
import {matchSidebarSearch} from '../public/workbench/sidebar-search.js';
import {configurationHardwareSummary} from '../public/workbench/configuration-summary.js';

test('空版、五预设、历史和人工简称按 SKU 对齐，搜索版本不污染硬件摘要',()=>{
 const configs=Array.from({length:4},(_,i)=>sample(i));
 assert.equal(configs[0].version,'进阶版');
 assert.equal(configs[3].version,'');
 for(const c of configs){
  const original=c.shortName,hardware=configurationHardwareSummary(c);
  for(const version of [...versions,'至尊版','']){
   Object.assign(c,{name:'配置九',version});syncAutoShortName(c);
   if(c.shortNameAuto===true){
    assert.ok(c.shortName.startsWith('配置9：'));
    assert.equal(c.shortName.includes('丨'),!!version);
    if(version)assert.ok(c.shortName.endsWith('丨'+version));
   }else assert.equal(c.shortName,original);
   verifySku(c);
   assert.equal(configurationHardwareSummary(c),hardware);
   if(version)assert.deepEqual(matchSidebarSearch([{configs}],version).configs,configs.filter(x=>x.version===version));
  }
 }
});

test('展示内存无容量或有歧义时保留原简称，实际配件容量不替代展示容量',()=>{
 for(const name of ['DDR5 无容量','DDR5 16G / 32G']){
  const c=sample(0),original=c.shortName;
  c.parts.find(p=>p.slot==='内存').name=name;
  assert.equal(resolveConfigMemory(c,{side:'display'}).status,'unknown');
  assert.equal(resolveConfigMemory(c,{side:'actual'}).status,'resolved');
  Object.assign(c,{name:'配置17',version:'旗舰版'});
  assert.equal(syncAutoShortName(c).changed,false);
  assert.equal(c.shortName,original);
  verifySku(c);
  c.shortName='';assert.equal(maintenanceShortName(c),suggestedName(c));
  c.shortNameAuto=false;verifySku(c);
 }
});
