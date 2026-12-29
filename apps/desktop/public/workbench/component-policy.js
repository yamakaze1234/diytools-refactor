/** 统一商品候选排除规则，避免不同选择控件显示不应使用的商品。 */
// ERP asterisk markers exclude components from new selections, not saved configurations.
// 仅名称末尾的星号代表禁用。分辨率、数量和前缀中的星号是名称的一部分。
export const excludedComponent=row=>[row?.name,row?.originalName,row?.erpName].some(name=>/[＊*]$/.test(String(name??'').trimEnd()));
/** 结合商品行与成本资料过滤可选择的配件。 */
export function selectableComponents(rows,costs=[]){const blocked=new Set(costs.filter(excludedComponent).map(r=>r.goodsId));return rows.filter(r=>!excludedComponent(r)&&!blocked.has(r.goodsId));}
