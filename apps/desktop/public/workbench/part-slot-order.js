/** 规范配件槽位顺序与按槽位插入工具，与左侧配置总表保持同一顺序口径。 */

/** 固定核心及风扇槽位：CPU → 散热 → 主板 → 内存 → 硬盘 → 显卡 → 电源 → 机箱 → 风扇。 */
export const BASE_PART_SLOTS=Object.freeze(['CPU','散热','主板','内存','硬盘','显卡','电源','机箱','风扇']);

/** 工作台标准 16 槽位（固定 9 槽位 + 配件1..配件7）。 */
export const CANONICAL_SLOTS=Object.freeze([...BASE_PART_SLOTS,'配件1','配件2','配件3','配件4','配件5','配件6','配件7']);

const BASE_SLOT_INDEX=new Map(BASE_PART_SLOTS.map((slot,index)=>[slot,index]));

/** 解析「配件N」的正整数编号（不含前导 0，超出安全整数返回 0）。 */
export function accessorySlotNumber(slot){
 if(typeof slot!=='string'||!/^配件[1-9]\d*$/.test(slot))return 0;
 const number=Number(slot.slice(2));
 return Number.isSafeInteger(number)&&number>0?number:0;
}

/** 比较两个槽位的规范顺序：固定 9 槽位 < 配件1..N（按数字序） < 未知/自定义槽位。 */
export function comparePartSlots(a,b){
 const ai=BASE_SLOT_INDEX.has(a)?BASE_SLOT_INDEX.get(a):-1;
 const bi=BASE_SLOT_INDEX.has(b)?BASE_SLOT_INDEX.get(b):-1;
 if(ai>=0||bi>=0){
  if(ai>=0&&bi>=0)return ai-bi;
  return ai>=0?-1:1;
 }
 const an=accessorySlotNumber(a),bn=accessorySlotNumber(b);
 if(an>0||bn>0){
  if(an>0&&bn>0)return an-bn;
  return an>0?-1:1;
 }
 return 0;
}

/** 按规范槽位做稳定排序并返回新数组，不修改原数组；同槽位与未知/自定义槽位保持原相对顺序。 */
export function sortPartsBySlot(parts){
 if(!Array.isArray(parts))return [];
 if(parts.length<2)return [...parts];
 return parts
  .map((part,index)=>({part,index}))
  .sort((a,b)=>comparePartSlots(a.part?.slot,b.part?.slot)||a.index-b.index)
  .map(entry=>entry.part);
}

/** 按规范槽位顺序将缺失行插入目标数组并返回插入索引；未知/自定义槽位排到末尾。 */
export function insertPartBySlot(parts,part){
 const index=parts.findIndex(item=>comparePartSlots(item?.slot,part?.slot)>0);
 const position=index<0?parts.length:index;
 parts.splice(position,0,part);
 return position;
}
