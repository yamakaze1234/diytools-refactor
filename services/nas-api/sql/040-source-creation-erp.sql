-- 先安装 035。建源和普通同步共用 ERP 投影，不把核算价或用户字段混入观察值。
BEGIN;
CREATE OR REPLACE FUNCTION workbench_sources.erp_snapshot_fields(incoming jsonb)
 RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $fields$
 SELECT jsonb_build_object('erp',incoming->'erp','name',incoming->'name','erpName',incoming->'name',
  'sku',incoming->'sku','stockAvailable',incoming->'stockAvailable',
  'erpMissing',false,'erpUnknown',incoming->'erp'='null'::jsonb,'stockMissing',false,'nasErpOverride',true)
  || CASE WHEN incoming ? 'stockIncomingAvailable' THEN jsonb_build_object('stockIncomingAvailable',incoming->'stockIncomingAvailable') ELSE '{}' END
  || CASE WHEN incoming ? 'erpCategory' THEN jsonb_build_object('erpCategory',incoming->'erpCategory') ELSE '{}' END;
$fields$;
REVOKE ALL ON FUNCTION workbench_sources.erp_snapshot_fields(jsonb) FROM PUBLIC;

-- 沿用原同步版本、锁、历史及回执。以后同步也更新 ERP 时间，避免一直显示建源时间。
DO $migration$
DECLARE definition text; original text; replacement text;
BEGIN
 IF current_database()<>'diy_workbench' THEN RAISE EXCEPTION '需要三店工作台数据库'; END IF;
 definition:=replace(pg_get_functiondef('workbench_sources.apply_cost_sync(text,text,text,text,jsonb,uuid)'::regprocedure),E'\r\n',E'\n');
 IF strpos(definition,'workbench_sources.erp_snapshot_fields(incoming)')>0 THEN RETURN; END IF;
 -- 与 035 的完整字段块核对，拒绝替换已被其他迁移改动的逻辑。
 original:=replace($q$cost_data:=jsonb_build_object('erp',incoming->'erp','name',incoming->'name','erpName',incoming->'name','sku',incoming->'sku','stockAvailable',incoming->'stockAvailable',
     'erpMissing',false,'erpUnknown',incoming->'erp'='null'::jsonb,'stockMissing',false,'nasErpOverride',true);
    IF incoming ? 'erpCategory' THEN
     cost_data:=cost_data||jsonb_build_object('erpCategory',incoming->'erpCategory');
    END IF;
    IF incoming ? 'stockIncomingAvailable' THEN
     cost_data:=cost_data||jsonb_build_object('stockIncomingAvailable',incoming->'stockIncomingAvailable');
    END IF;
    IF NOT next_doc @> cost_data THEN next_doc:=next_doc||cost_data||jsonb_build_object('stockUpdatedAt',at_time); END IF;$q$,E'\r\n',E'\n');
 replacement:=$q$cost_data:=workbench_sources.erp_snapshot_fields(incoming);
    IF NOT next_doc @> cost_data THEN
     next_doc:=next_doc||cost_data||jsonb_build_object('stockUpdatedAt',at_time,
      'erpUpdatedAt',CASE WHEN incoming->'erp'<>'null' THEN at_time END);
    END IF;$q$;
 IF cardinality(string_to_array(definition,original))<>2 OR strpos(definition,'auto_follow')=0 THEN
  RAISE EXCEPTION '040 无法定位 035 三店 ERP 同步投影';
 END IF;
 EXECUTE replace(definition,original,replacement);
END $migration$;

-- 单店引入沿用原来的权限和复用逻辑，仅为实际写入的 ERP 成本补齐时间。
DO $single$
DECLARE definition text; original text:=$q$'stockUpdatedAt',now(),'erpMissing',false$q$;
BEGIN
 definition:=pg_get_functiondef('workbench_sources.adopt_erp(text,text,text,text,text,jsonb)'::regprocedure);
 IF strpos(definition,'''erpUpdatedAt''')>0 THEN RETURN; END IF;
 IF cardinality(string_to_array(definition,original))<>2 THEN RAISE EXCEPTION '040 无法定位单店 ERP 建源'; END IF;
 EXECUTE replace(definition,original,$q$'erpUpdatedAt',CASE WHEN erp_value<>'null' THEN now() END,'stockMissing',false,'stockUpdatedAt',now(),'erpMissing',false$q$);
END $single$;

-- 只允许通过原建源权限创建全新目录项。按精确货号回读投影，保留现有 ERP 记录和核算价。
CREATE OR REPLACE FUNCTION workbench_sources.create_with_erp(request_shop text,workspace text,actor text,
 entry_key text,edits jsonb,observation jsonb)
 RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $create$
DECLARE result text; shop text; previous jsonb; cost_version text; observed jsonb; at_time timestamptz:=now();
BEGIN
 IF entry_key!~'^[1-9][0-9]{0,19}$' OR NOT (observation ?& ARRAY['name','sku','erp','stockAvailable','stockIncomingAvailable'])
 THEN RAISE EXCEPTION USING MESSAGE='COST_SYNC_INVALID'; END IF;
 result:=workbench_sources.save(request_shop,workspace,actor,entry_key,NULL,edits,observation->>'name');
 observed:=workbench_sources.erp_snapshot_fields(observation||jsonb_build_object('erpCategory',edits#>'{shared,values,erpCategory}'))
  ||jsonb_build_object('stockUpdatedAt',at_time,'erpUpdatedAt',CASE WHEN observation->'erp'<>'null' THEN at_time END);
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  SELECT r.document,r.version INTO previous,cost_version FROM workbench_sources.sync_cost_rows(shop,ARRAY[entry_key]) r;
  IF previous @> '{"nasErpOverride":true}' THEN CONTINUE; END IF;
  EXECUTE format('INSERT INTO %I.intel_cost_overrides(goodsid,document,version) VALUES($1,$2,$3)
   ON CONFLICT(goodsid) DO UPDATE SET document=excluded.document,version=excluded.version',shop||'_live')
   USING entry_key,coalesce(previous,jsonb_build_object('goodsId',entry_key,'tax',null))||observed,coalesce(cost_version::bigint,0)+1;
 END LOOP;
 RETURN result;
END $create$;
REVOKE ALL ON FUNCTION workbench_sources.create_with_erp(text,text,text,text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workbench_sources.create_with_erp(text,text,text,text,jsonb,jsonb)
 TO diy_api_intel_production,diy_api_gigabyte_production,diy_api_jonsbo_production;
COMMIT;
