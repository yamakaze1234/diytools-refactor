import {templateServiceText} from './service-promises.js';

/** 按模板所属店分离成功、加载和失败。新请求接管同店等待者，迟到结果不能覆盖新一代。 */
export function createTemplateServiceLoads(onChange=()=>{}){
 const states=new Map();
 const get=shop=>states.get(shop)??{status:'unread'};
 function begin(shop){
  let resolve,reject;
  const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail;});
  // 目录更新也会发布状态，未点击导出时可能没有等待者。
  promise.catch(()=>{});
  const previous=states.get(shop),pending={status:'loading',promise,resolve};
  states.set(shop,pending);
  if(previous?.status==='loading')previous.resolve(promise);
  onChange(shop);
  function settle(next,result){
   if(states.get(shop)!==pending)return;
   states.set(shop,next);
   result();
   onChange(shop);
  }
  return {promise,succeed(settings){
   const text=templateServiceText(settings);
   settle({status:'ready',text},()=>resolve(text));
  },fail(error){
   settle({status:'failed',error},()=>reject(error));
  }};
 }
 return {get,begin};
}
