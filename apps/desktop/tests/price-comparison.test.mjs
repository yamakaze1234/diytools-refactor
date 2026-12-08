
import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory,IDBKeyRange} from 'fake-indexeddb';
import {createNasDraftStorage} from '../public/workbench/nas-draft-storage.js';
import {createNasDraftController} from '../public/workbench/nas-draft-controller.js';

test('浏览账号只读远端保存版，忽略传入草稿且拒绝修改或接管',async()=>{
 const document={id:'cfg',shopId:'intel',price:2200};
 const member={uid:'viewer',workspace_id:'fixture',shops:[{shop_id:'intel',role:'viewer'}],
  shop_capabilities:{intel:{data_source:'intel_live',configuration_writes:true}}};
 const forbiddenStorage=new Proxy({},{get(){throw Error('浏览账号不应触碰草稿存储');}});
 const editor=createNasDraftController({client:{me:async()=>member},draftStorage:forbiddenStorage,
  endpointId:'fixture',editorWindow:'price-profit'});
 await editor.verify();
 const lookup=await editor.snapshotDrafts();
 assert.equal(lookup(document.id),null);
 const {record}=editor.openVerified(document.id,member,'无效的旧草稿',{document,version:'1'});
 assert.equal(record.document.price,2200);
 assert.deepEqual(await editor.draftsFresh(),[]);
 await assert.rejects(editor.assertEditable(document.id),{code:'WRITES_DISABLED'});
 assert.throws(()=>editor.edit({...document,price:1}),{code:'WRITES_DISABLED'});
 await assert.rejects(editor.resume(document.id),{code:'WRITES_DISABLED'});
});

function editors(){
 const backend={indexedDB:new IDBFactory(),keyRange:IDBKeyRange};
 const document={id:'cfg',shopId:'intel',name:'并发样本',price:200,parts:[],actualParts:[],addons:[]};
 const me={uid:'operator',workspace_id:'workspace',shops:[{shop_id:'intel',role:'operations'}],
  shop_capabilities:{intel:{data_source:'intel_live',configuration_writes:true,workspace_writes:true}}};
 const options={client:{me:async()=>me,detail:async()=>({version:'1',document,dependencies:{}})},
  endpointId:'fixture',shopId:'intel'};
 const make=label=>{
  const storage=createNasDraftStorage(backend);
  const editor=createNasDraftController({...options,editorWindow:label,draftStorage:storage});
  return {storage,editor};
 };
 return {document,make,main:make('main'),price:make('price-profit')};
}

test('双窗同一旧版本的并发草稿只允许一次 CAS，刷新失败的一窗保留对方记录',async()=>{
 const {document,main,price}=editors();
 await Promise.all([main.editor.open('cfg'),price.editor.open('cfg')]);
 main.editor.edit({...document,price:210});
 await main.editor.flush();
 price.editor.edit({...document,price:220});
 await assert.rejects(price.editor.flush(),{code:'DRAFT_OTHER_WINDOW'});
 await price.storage.discardFailedWindowEdits();
 await price.editor.flush();
 assert.equal((await main.editor.resume('cfg')).document.price,210);
 await assert.rejects(price.editor.resume('cfg'),{code:'DRAFT_OTHER_WINDOW'});
});

test('后打开的窗口读取已保存原文，不能接管另一窗草稿、保存或清理',async()=>{
 const {document,main,price,make}=editors();
 await price.editor.open('cfg');
 price.editor.edit({...document,price:220});await price.editor.flush();
 const foreign=await main.editor.open('cfg');
 assert.equal(foreign.record.document.price,200);
 await assert.rejects(main.editor.assertEditable('cfg'),{code:'DRAFT_OTHER_WINDOW'});
 assert.throws(()=>main.editor.edit({...document,price:210}),{code:'DRAFT_OTHER_WINDOW'});
 await assert.rejects(main.editor.save(),{code:'DRAFT_OTHER_WINDOW'});
 await assert.rejects(main.editor.discardLocalDrafts(['cfg']),{code:'DRAFT_OTHER_WINDOW'});
 assert.equal((await make('price-profit').editor.open('cfg')).record.document.price,220);
});
