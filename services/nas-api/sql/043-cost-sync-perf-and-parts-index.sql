-- 优化三店成本同步：补齐实际配件货号部分索引，过滤分以下微波动并改用轻量价格历史查询。
BEGIN;

-- 为三店实际配件表补齐按货号反查配置的部分索引，消除 apply_cost_sync 的 EXISTS 扫描。
CREATE INDEX IF NOT EXISTS intel_live_actual_part_goodsid
 ON intel_live.parts(goodsid, configuration_id) WHERE part_kind = 'actual';
CREATE INDEX IF NOT EXISTS gigabyte_live_actual_part_goodsid
 ON gigabyte_live.parts(goodsid, configuration_id) WHERE part_kind = 'actual';
CREATE INDEX IF NOT EXISTS jonsbo_live_actual_part_goodsid
 ON jonsbo_live.parts(goodsid, configuration_id) WHERE part_kind = 'actual';

-- 与 price-history.mjs 的 moneyCents 口径保持一致：四舍五入到分，保留 NULL 与缺价/未知边界。
CREATE OR REPLACE FUNCTION workbench_sources.cost_cents(doc jsonb, field text)
 RETURNS bigint LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $cents$
 SELECT CASE
  WHEN doc IS NULL THEN NULL
  WHEN field = 'erp' AND (doc->'erpMissing' = 'true'::jsonb OR doc->'erpUnknown' = 'true'::jsonb) THEN NULL
  WHEN jsonb_typeof(doc->field) = 'number' AND (doc->>field)::numeric >= 0
   THEN round((doc->>field)::numeric * 100)::bigint
  ELSE NULL
 END;
$cents$;
REVOKE ALL ON FUNCTION workbench_sources.cost_cents(jsonb, text) FROM PUBLIC;

-- 仅替换 apply_cost_sync 尾部历史上下文查询：按分过滤噪音、空变动短路、剥离 design/展示件/addons。
DO $migration$
DECLARE definition text; original text; replacement text;
BEGIN
 IF current_database()<>'diy_workbench' THEN RAISE EXCEPTION '需要三店工作台数据库'; END IF;
 definition:=replace(pg_get_functiondef('workbench_sources.apply_cost_sync(text,text,text,text,jsonb,uuid)'::regprocedure),E'\r\n',E'\n');
 IF strpos(definition,'workbench_sources.cost_cents')>0 THEN RETURN; END IF;
 original:=replace($q$ FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  schema_name:=shop||'_live';
  SELECT coalesce(array_agg(r->>'id'),ARRAY[]::text[]) INTO affected FROM jsonb_array_elements(store_changes->shop) r
   WHERE r->'before'->'tax' IS DISTINCT FROM r->'after'->'tax' OR r->'before'->'erp' IS DISTINCT FROM r->'after'->'erp'
     OR r->'before'->'erpMissing' IS DISTINCT FROM r->'after'->'erpMissing' OR r->'before'->'erpUnknown' IS DISTINCT FROM r->'after'->'erpUnknown';
  EXECUTE format($context$WITH relevant AS (
   SELECT c.configuration_id,c.product_id FROM %1$I.configurations c
   WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb
    AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板'
    AND EXISTS(SELECT FROM %1$I.parts p WHERE p.configuration_id=c.configuration_id AND p.part_kind='actual' AND p.goodsid=ANY($2)))
   SELECT jsonb_build_object(
    'configs',coalesce((SELECT jsonb_agg(d.document ORDER BY r.configuration_id) FROM relevant r JOIN %1$I.configuration_documents d USING(configuration_id)),'[]'),
    'linkConfigs',coalesce((SELECT jsonb_agg(jsonb_build_object('productId',c.product_id)||
      CASE WHEN c.fields?'installment' THEN jsonb_build_object('installment',c.fields->'installment') ELSE '{}'::jsonb END)
     FROM %1$I.configurations c WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.product_id IN(SELECT product_id FROM relevant)),'[]'),
    'settings',(SELECT coalesce(o.settings,s.settings) FROM %1$I.shops s LEFT JOIN %1$I.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1),
    'costs',(SELECT coalesce(jsonb_agg(r.document),'[]') FROM workbench_sources.sync_cost_rows($1,ARRAY(
      SELECT DISTINCT p.goodsid FROM %1$I.parts p JOIN relevant c USING(configuration_id) WHERE p.part_kind='actual' AND coalesce(p.goodsid,'')<>'')) r)
   )$context$,schema_name) INTO cost_data USING shop,affected;
  context:=context||jsonb_build_object(shop,cost_data||jsonb_build_object('changes',store_changes->shop));
 END LOOP;$q$,E'\r\n',E'\n');
 replacement:=replace($q$ FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  schema_name:=shop||'_live';
  SELECT coalesce(array_agg(r->>'id'),ARRAY[]::text[]) INTO affected FROM jsonb_array_elements(store_changes->shop) r
   WHERE workbench_sources.cost_cents(r->'before','tax') IS DISTINCT FROM workbench_sources.cost_cents(r->'after','tax')
      OR workbench_sources.cost_cents(r->'before','erp') IS DISTINCT FROM workbench_sources.cost_cents(r->'after','erp');
  IF coalesce(cardinality(affected),0)=0 THEN
   cost_data:=jsonb_build_object('configs','[]'::jsonb,'linkConfigs','[]'::jsonb,'settings','{}'::jsonb,'costs','[]'::jsonb);
  ELSE
   -- 仅聚合 priceHistorySnapshot 消费的轻量字段，不再连接含 design/展示件/addons 的全量视图。
   EXECUTE format($context$WITH relevant AS (
    SELECT c.configuration_id,c.shop_id,c.product_id,c.name,c.workbench_price_cents,c.fields FROM %1$I.configurations c
    WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb
     AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板'
     AND EXISTS(SELECT FROM %1$I.parts p WHERE p.configuration_id=c.configuration_id AND p.part_kind='actual' AND p.goodsid=ANY($2)))
    SELECT jsonb_build_object(
     'configs',coalesce((SELECT jsonb_agg(
       jsonb_build_object(
        'id',r.configuration_id,'shopId',r.shop_id,'productId',r.product_id,'name',r.name,'price',r.workbench_price_cents/100.0,
        'actualParts',coalesce((SELECT jsonb_agg(p.attrs||jsonb_build_object('lineId',p.line_id,'slot',p.slot,'goodsId',p.goodsid,'name',p.name,'qty',p.qty)
          ||CASE WHEN p.source_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sourceId',p.source_id) END ORDER BY p.position)
         FROM %1$I.parts p WHERE p.configuration_id=r.configuration_id AND p.part_kind='actual'),'[]'::jsonb))
       ||CASE WHEN r.fields?'product' THEN jsonb_build_object('product',r.fields->'product') ELSE '{}'::jsonb END
       ||CASE WHEN r.fields?'productUrl' THEN jsonb_build_object('productUrl',r.fields->'productUrl') ELSE '{}'::jsonb END
       ||CASE WHEN r.fields?'installment' THEN jsonb_build_object('installment',r.fields->'installment') ELSE '{}'::jsonb END
       ||CASE WHEN r.fields?'overviewFeeRate' THEN jsonb_build_object('overviewFeeRate',r.fields->'overviewFeeRate') ELSE '{}'::jsonb END
       ||CASE WHEN r.fields?'pricingRule' THEN jsonb_build_object('pricingRule',r.fields->'pricingRule') ELSE '{}'::jsonb END
       ||CASE WHEN r.fields?'shopPricingRule' THEN jsonb_build_object('shopPricingRule',r.fields->'shopPricingRule') ELSE '{}'::jsonb END
       ORDER BY r.configuration_id) FROM relevant r),'[]'),
     'linkConfigs',coalesce((SELECT jsonb_agg(jsonb_build_object('productId',c.product_id)||
       CASE WHEN c.fields?'installment' THEN jsonb_build_object('installment',c.fields->'installment') ELSE '{}'::jsonb END)
      FROM %1$I.configurations c WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.product_id IN(SELECT product_id FROM relevant)),'[]'),
     'settings',(SELECT coalesce(o.settings,s.settings) FROM %1$I.shops s LEFT JOIN %1$I.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1),
     'costs',(SELECT coalesce(jsonb_agg(r.document),'[]') FROM workbench_sources.sync_cost_rows($1,ARRAY(
       SELECT DISTINCT p.goodsid FROM %1$I.parts p JOIN relevant c USING(configuration_id) WHERE p.part_kind='actual' AND coalesce(p.goodsid,'')<>'')) r)
    )$context$,schema_name) INTO cost_data USING shop,affected;
  END IF;
  context:=context||jsonb_build_object(shop,cost_data||jsonb_build_object('changes',store_changes->shop));
 END LOOP;$q$,E'\r\n',E'\n');
 IF cardinality(string_to_array(definition,original))<>2 THEN
  RAISE EXCEPTION '043 无法定位 apply_cost_sync 价格历史上下文查询';
 END IF;
 EXECUTE replace(definition,original,replacement);
END $migration$;

COMMIT;
