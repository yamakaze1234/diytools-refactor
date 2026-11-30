-- 将三店共用核算价的修改记入原成本投影事务；历史成本保持原样。
BEGIN;
DO $migration$
DECLARE definition text; patch record;
BEGIN
 IF current_database()<>'diy_workbench' THEN RAISE EXCEPTION '需要三店工作台数据库'; END IF;
 IF to_regprocedure('workbench_sources.project_with_tax_mode(text,text[],timestamptz,text,text[],text[],text[],text)') IS NOT NULL
  AND strpos(pg_get_functiondef(to_regprocedure('workbench_sources.project_with_tax_mode(text,text[],timestamptz,text,text[],text[],text[],text)')),
   'global_at_base')>0 THEN RETURN; END IF;
 definition:=replace(pg_get_functiondef('workbench_sources.project_with_tax_mode(text,text[],timestamptz,text,text[],text[],text[])'::regprocedure),E'\r\n',E'\n');
 FOR patch IN SELECT * FROM (VALUES
  ('provisional_shops text[])','provisional_shops text[], global_actor text)'),
  ($q$BEGIN
 FOREACH shop IN ARRAY target_shops LOOP$q$,
   $q$BEGIN
 IF global_actor IS NOT NULL THEN
  SELECT e.fields->'tax' INTO shared_value FROM workbench_sources.entries e WHERE e.id=entry_key;
  -- 恢复入口要求三店都有可核对的基线；原价不一致时，三店一并保留回执标记。
  SELECT bool_and(coalesce(
   CASE WHEN r.document->'globalTax' ? 'base' AND r.document#>'{globalTax,value}'=r.document->'tax'
    THEN r.document#>'{globalTax,base}'=shared_value AND NOT coalesce(r.document#>'{globalTax,baseManual}'='true',r.document->'nasManualTax'='true',false)
    ELSE r.document->'tax'=shared_value AND NOT coalesce(r.document->'nasManualTax'='true',false) END,false))
  INTO global_at_base
  FROM unnest(target_shops) t(id) LEFT JOIN LATERAL workbench_sources.sync_cost_rows(t.id,ARRAY[entry_key]) r ON true;
 END IF;
 FOREACH shop IN ARRAY target_shops LOOP$q$),
  ($q$  schema_name := shop||'_live';$q$,
   $q$  schema_name := shop||'_live';
  workbook_tax:=NULL;
  -- 只改输出源文案时，继续显示本店已跟随的成本表价。明确改价仍按作用域投影。
  IF NOT special AND NOT (shop=ANY(manual_shops) OR shop=ANY(follow_shops)) AND NOT EXISTS (
    SELECT FROM workbench_sources.aliases a WHERE a.entry_id=entry_key AND a.shop_id=shop AND a.fields?'tax')
  THEN
   SELECT r.document->'tax' INTO workbook_tax FROM workbench_sources.sync_cost_rows(shop,ARRAY[entry_key]) r
    WHERE r.document @> '{"nasTaxOverride":true,"nasManualTax":false}' AND NOT r.document @> '{"nasProvisionalTax":true}';
  END IF;$q$),
  ($q$    IF effective_fields ? 'tax' THEN
     next_attrs := next_attrs||jsonb_build_object('tax',effective_fields->'tax');$q$,
   $q$    IF effective_fields ? 'tax' OR workbook_tax IS NOT NULL THEN
     next_attrs:=next_attrs||jsonb_build_object('tax',coalesce(workbook_tax,effective_fields->'tax'));$q$),
  ($q$  IF want_manual IS NULL THEN$q$,
   $q$  IF want_manual IS NULL THEN
   IF workbook_tax IS NOT NULL THEN CONTINUE; END IF;$q$),
  ('want_provisional boolean;', 'want_provisional boolean; want_global boolean; global_at_base boolean:=false; shared_value jsonb; workbook_tax jsonb; marker jsonb; base jsonb; base_manual boolean;'),
  ($q$   current_manual := CASE$q$,$q$   want_global:=global_actor IS NOT NULL AND want_manual AND jsonb_typeof(override_tax)='number';
   marker:=cost_doc->'globalTax';
   IF want_global THEN
    -- 多次调整保留第一次改价前的金额和保护状态。
    IF marker ? 'base' AND marker->'value' IS NOT DISTINCT FROM cost_doc->'tax' THEN
     IF marker->'value'=override_tax AND NOT global_at_base THEN CONTINUE; END IF;
     base:=marker->'base'; base_manual:=coalesce(marker->'baseManual'='true'::jsonb,cost_doc->'nasManualTax'='true'::jsonb,false);
    ELSE
     base:=coalesce(cost_doc->'tax','null'::jsonb);
     base_manual:=coalesce(cost_doc->'nasManualTax'='true'::jsonb,false);
    END IF;
    IF global_at_base THEN want_global:=false; want_manual:=false; END IF;
   END IF;
   current_manual := CASE$q$),
  ($q$    AND cost_doc->'nasTaxOverride' = 'true'::jsonb$q$,
   $q$    AND NOT want_global AND NOT coalesce(cost_doc ? 'globalTax',false)
    AND cost_doc->'nasTaxOverride' = 'true'::jsonb$q$),
  ($q$   IF want_provisional THEN cost_doc:=cost_doc||'{"nasProvisionalTax":true}'::jsonb; END IF;$q$,
   $q$   IF want_provisional THEN cost_doc:=cost_doc||'{"nasProvisionalTax":true}'::jsonb; END IF;
   IF want_global THEN
    cost_doc:=cost_doc||jsonb_build_object('globalTax',jsonb_build_object(
     'base',base,'baseManual',base_manual,'value',override_tax,'at',coalesce(edited_at,now()),'by',global_actor));
   END IF;$q$)
 ) AS patches(original,replacement) LOOP
  patch.original:=replace(patch.original,E'\r\n',E'\n');
  patch.replacement:=replace(patch.replacement,E'\r\n',E'\n');
  IF cardinality(string_to_array(definition,patch.original))<>2 THEN RAISE EXCEPTION '035 无法定位 033 核算价投影 %',patch.original; END IF;
  definition:=replace(definition,patch.original,patch.replacement);
 END LOOP;
 EXECUTE definition;
 definition:=replace(pg_get_functiondef('workbench_sources.save(text,text,text,text,bigint,jsonb,text)'::regprocedure),E'\r\n',E'\n');
 IF strpos(definition,'provisional_shops,global_actor')>0 THEN RETURN; END IF;
 FOR patch IN SELECT * FROM (VALUES
  ('creation_tax_mode text;', 'creation_tax_mode text; global_actor text;'),
  ($q$ PERFORM workbench_sources.project_with_tax_mode(entry_key,target_shops,now(),erp_name,manual_shops,follow_shops,provisional_shops);$q$,
   $q$ -- 必须是已有配件，三店均有来源并实际继承共用核算价。
 IF expected IS NOT NULL AND shared_tax_edited AND jsonb_typeof(common_tax)='number'
  AND cardinality(manual_shops)=3 AND NOT EXISTS (
   SELECT FROM workbench_sources.aliases a WHERE a.entry_id=entry_key AND (a.fields ? 'tax' OR a.legacy ? 'tax'))
 THEN global_actor:=actor; END IF;
 PERFORM workbench_sources.project_with_tax_mode(entry_key,target_shops,now(),erp_name,manual_shops,follow_shops,provisional_shops,global_actor);$q$)
 ) AS patches(original,replacement) LOOP
  patch.original:=replace(patch.original,E'\r\n',E'\n');
  patch.replacement:=replace(patch.replacement,E'\r\n',E'\n');
  IF cardinality(string_to_array(definition,patch.original))<>2 THEN RAISE EXCEPTION '035 无法定位 033 输出源写入'; END IF;
  definition:=replace(definition,patch.original,patch.replacement);
 END LOOP;
 EXECUTE definition;
END $migration$;
REVOKE ALL ON FUNCTION workbench_sources.project_with_tax_mode(text,text[],timestamptz,text,text[],text[],text[],text) FROM PUBLIC;

-- 本店成本表只更新获授权店的实际来源。解除价格覆盖时，不把三店共用旧价回写本店。
CREATE OR REPLACE FUNCTION workbench_sources.note_tax(request_shop text, workspace text, actor text, entry_key text, tax jsonb, follow_workbook boolean)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $tax$
BEGIN
 IF NOT follow_workbook THEN
  PERFORM workbench_sources.note_tax(request_shop,workspace,actor,entry_key,tax);
  RETURN;
 END IF;
 PERFORM workbench_sources.check_cost_sync_actor(request_shop,workspace,actor);
 UPDATE workbench_sources.entries SET version=version+1 WHERE id=entry_key;
 IF NOT FOUND THEN RETURN; END IF;
 UPDATE workbench_sources.aliases a SET fields=a.fields-'tax',legacy=a.legacy-'tax'
  WHERE a.entry_id=entry_key AND a.shop_id=request_shop AND (a.fields?'tax' OR a.legacy?'tax');
 EXECUTE format($sources$UPDATE %I.sources s
  SET attrs=s.attrs||jsonb_build_object('tax',$3::jsonb,'updatedAt',now()),version=s.version+1
  FROM workbench_sources.aliases a WHERE a.shop_id=$1 AND a.entry_id=$2 AND s.source_id=a.source_id
   AND s.attrs->'tax' IS DISTINCT FROM $3$sources$,request_shop||'_live') USING request_shop,entry_key,tax;
END $tax$;
REVOKE ALL ON FUNCTION workbench_sources.note_tax(text,text,text,text,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_sources.note_tax(text,text,text,text,jsonb,boolean)
 TO diy_api_intel_production,diy_api_gigabyte_production,diy_api_jonsbo_production;

-- 共用视角恢复须同时拥有三个已启用的运营身份；普通成本同步沿用原授权。
CREATE OR REPLACE FUNCTION workbench_sources.check_shared_tax_resume(request_shop text, workspace text, actor text)
 RETURNS void LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $check$
DECLARE shop text; enabled boolean;
BEGIN
 PERFORM workbench_sources.check_cost_sync_actor(request_shop,workspace,actor);
 IF (SELECT count(DISTINCT o.shop_id) FROM workbench_sources.operators o WHERE o.workspace_id=workspace AND o.uid=actor)<>3
 THEN RAISE EXCEPTION USING MESSAGE='FORBIDDEN'; END IF;
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  EXECUTE format('SELECT EXISTS(SELECT FROM %I.members WHERE workspace_id=$1 AND uid=$2 AND enabled)',shop||'_access')
   INTO enabled USING workspace,actor;
  IF NOT enabled THEN RAISE EXCEPTION USING MESSAGE='FORBIDDEN'; END IF;
 END LOOP;
END $check$;
REVOKE ALL ON FUNCTION workbench_sources.check_shared_tax_resume(text,text,text) FROM PUBLIC;

DO $resume$
DECLARE patch record; definition text;
BEGIN
 FOR patch IN SELECT * FROM (VALUES
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$manual boolean; exists_op boolean;$q$,
   $q$manual boolean; auto_follow boolean; exists_op boolean;$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$ IF action IS NULL OR action NOT IN ('tax_sync','erp_sync')$q$,
   $q$ IF action='tax_resume_shared' THEN PERFORM workbench_sources.check_shared_tax_resume(request_shop,workspace,actor); END IF;
 IF action IS NULL OR action NOT IN ('tax_sync','erp_sync','tax_resume_shared')$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$NOT coalesce(CASE WHEN action='tax_sync' THEN$q$,
   $q$NOT coalesce(CASE WHEN action IN ('tax_sync','tax_resume_shared') THEN$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$  IF action='tax_sync' AND NOT (item ? 'expected_shared_version') THEN RAISE EXCEPTION USING MESSAGE='COST_SYNC_INVALID'; END IF;
  IF action='tax_sync' AND shared_version IS DISTINCT FROM item->>'expected_shared_version'$q$,
   $q$  IF action IN ('tax_sync','tax_resume_shared') AND NOT (item ? 'expected_shared_version') THEN RAISE EXCEPTION USING MESSAGE='COST_SYNC_INVALID'; END IF;
  IF action='tax_resume_shared' AND NOT coalesce(snapshots->request_shop->goods->'document' @> '{"nasManualTax":true}',false)
  THEN RAISE EXCEPTION USING MESSAGE='VERSION_CONFLICT',DETAIL=goods; END IF;
  IF action IN ('tax_sync','tax_resume_shared') AND shared_version IS DISTINCT FROM item->>'expected_shared_version'$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$   manual:=action='tax_sync' AND coalesce(previous->'nasManualTax'='true'::jsonb,false);$q$,
   $q$   manual:=action='tax_sync' AND coalesce(previous->'nasManualTax'='true'::jsonb,false);
   auto_follow:=CASE WHEN manual AND jsonb_typeof(previous->'tax')='number'
    THEN round((previous->>'tax')::numeric*100)=round((incoming->>'tax')::numeric*100) ELSE false END;
   manual:=manual AND NOT auto_follow;$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$OR next_doc @> '{"nasProvisionalTax":true}' THEN$q$,
   $q$OR next_doc @> '{"nasProvisionalTax":true}' OR auto_follow THEN$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$'before',previous,'after',next_doc,'manual',manual)));$q$,
   $q$'before',previous,'after',next_doc,'manual',manual,'auto_follow',auto_follow)));$q$),
  ('finish_cost_sync(text,text,text,uuid,text,text,jsonb,jsonb,jsonb,uuid)',
   $q$WHEN a.row->'manual'='true'::jsonb THEN 'tax_file_skipped' ELSE $4 END$q$,
   $q$WHEN a.row->'manual'='true'::jsonb THEN 'tax_file_skipped' WHEN a.row->'auto_follow'='true'::jsonb THEN 'tax_resume' ELSE $4 END$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$   ELSE
    -- ERP 同步只改库存和 ERP 成本字段，沿用各店核算价与手动价。$q$,
   $q$   ELSIF action='tax_resume_shared' THEN
    -- 所有店先通过版本校验；自动店不写成本、不改来源，也不生成改价历史。
    IF NOT coalesce(previous @> '{"nasManualTax":true}',false) THEN CONTINUE; END IF;
    IF shared_version IS NOT NULL THEN
     UPDATE workbench_sources.aliases a SET fields=a.fields||jsonb_build_object('tax',incoming->'tax'),legacy=a.legacy-'tax'
      WHERE a.entry_id=goods AND a.shop_id=shop;
     project_shops:=array_append(project_shops,shop);
    END IF;
    next_doc:=(next_doc-ARRAY['globalTax','nasProvisionalTax'])||jsonb_build_object(
     'tax',incoming->'tax','nasTaxOverride',true,'nasManualTax',false,'taxUpdatedAt',at_time);
   ELSE
    -- ERP 同步只改库存和 ERP 成本字段，沿用各店核算价与手动价。$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$   PERFORM workbench_sources.project(goods,project_shops,at_time);
  END IF;$q$,
   $q$   PERFORM workbench_sources.project(goods,project_shops,at_time);
  ELSIF action='tax_resume_shared' AND cardinality(project_shops)>0 THEN
   UPDATE workbench_sources.entries SET version=version+1 WHERE id=goods;
   PERFORM workbench_sources.project(goods,project_shops,at_time);
  END IF;$q$),
  ('apply_cost_sync(text,text,text,text,jsonb,uuid)',
   $q$  IF action='tax_sync' AND shared_version IS NOT NULL THEN$q$,
   $q$  IF action='tax_resume_shared' AND cardinality(project_shops)>0 AND NOT EXISTS (
   SELECT FROM unnest(ARRAY['intel','gigabyte','jonsbo']) AS t(shop_id)
   WHERE NOT t.shop_id=ANY(project_shops)
    AND (snapshots->t.shop_id->goods->'document'->'tax') IS DISTINCT FROM (incoming->'tax')
  ) THEN
   -- 已恢复店铺使用成本表价。其余店铺原价相同才整理共用价，不重写这些店铺的成本。
   UPDATE workbench_sources.entries e SET fields=e.fields||jsonb_build_object('tax',incoming->'tax'),version=version+1 WHERE id=goods;
   UPDATE workbench_sources.aliases a SET fields=a.fields-'tax',legacy=a.legacy-'tax'
    WHERE a.entry_id=goods AND (a.fields?'tax' OR a.legacy?'tax');
   PERFORM workbench_sources.project(goods,ARRAY['intel','gigabyte','jonsbo'],at_time);
  ELSIF action='tax_sync' AND shared_version IS NOT NULL THEN$q$),
  ('finish_cost_sync(text,text,text,uuid,text,text,jsonb,jsonb,jsonb,uuid)',
   $q$ IF action IS NULL OR action NOT IN ('tax_sync','erp_sync') THEN RAISE EXCEPTION USING MESSAGE='COST_SYNC_INVALID'; END IF;
 message:=CASE WHEN action='tax_sync' THEN '三店含税成本表同步' ELSE '三店 ERP 库存与成本同步' END;$q$,
   $q$ IF action='tax_resume_shared' THEN PERFORM workbench_sources.check_shared_tax_resume(request_shop,workspace,actor); END IF;
 IF action IS NULL OR action NOT IN ('tax_sync','erp_sync','tax_resume_shared') THEN RAISE EXCEPTION USING MESSAGE='COST_SYNC_INVALID'; END IF;
 message:=CASE action WHEN 'tax_resume_shared' THEN '含税成本表更新' WHEN 'tax_sync' THEN '三店含税成本表同步' ELSE '三店 ERP 库存与成本同步' END;$q$)
 ) AS patches(signature,original,replacement) LOOP
  definition:=replace(pg_get_functiondef(('workbench_sources.'||patch.signature)::regprocedure),E'\r\n',E'\n');
  patch.original:=replace(patch.original,E'\r\n',E'\n');
  patch.replacement:=replace(patch.replacement,E'\r\n',E'\n');
  IF strpos(definition,patch.replacement)>0 THEN CONTINUE; END IF;
  IF cardinality(string_to_array(definition,patch.original))<>2 THEN RAISE EXCEPTION '035 无法定位成本同步入口 %',patch.signature; END IF;
  EXECUTE replace(definition,patch.original,patch.replacement);
 END LOOP;
END $resume$;
COMMIT;
