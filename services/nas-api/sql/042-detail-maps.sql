-- 三店各自安装，历史业务表和授权不变。
BEGIN;
DO $migration$
DECLARE shop text; ns text; runtime text; tbl text;
BEGIN
 IF current_database() NOT IN ('diy_workbench','diy_workbench_trial') THEN
  RAISE EXCEPTION '详情定位迁移只允许工作台数据库';
 END IF;
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  ns:=shop||'_live';
  IF current_database()='diy_workbench_trial' AND shop<>'intel' AND to_regnamespace(ns) IS NULL THEN CONTINUE; END IF;
  runtime:=CASE WHEN current_database()='diy_workbench_trial' AND shop='intel' THEN 'diy_api_operations'
            ELSE 'diy_api_'||shop||'_production' END;
  EXECUTE format($tables$
   CREATE TABLE IF NOT EXISTS %1$I.detail_maps (
    shop_id text NOT NULL, internal_id text NOT NULL, external_id text NOT NULL, spu text NOT NULL DEFAULT '',
    version bigint NOT NULL DEFAULT 1, record_version text NOT NULL, detail_count int NOT NULL,
    start_pos int NOT NULL, counts jsonb NOT NULL, image_keys jsonb NOT NULL DEFAULT '[]',
    anchor_keys jsonb NOT NULL DEFAULT '{}', source_kind text NOT NULL DEFAULT 'manual_ui'
     CHECK(source_kind IN ('script_bridge','manual_ui','local_import','auto_realign','replace_commit')),
    updated_by_uid text NOT NULL, updated_by_name text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
    body jsonb NOT NULL, previous_snapshot jsonb,
    PRIMARY KEY(shop_id,internal_id), UNIQUE(shop_id,external_id)
   );
   CREATE TABLE IF NOT EXISTS %1$I.detail_map_presets (
    shop_id text NOT NULL, internal_id text NOT NULL, version bigint NOT NULL DEFAULT 1,
    updated_by_uid text NOT NULL, updated_by_name text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
    body jsonb NOT NULL, PRIMARY KEY(shop_id,internal_id)
   );
  $tables$,ns);
  FOREACH tbl IN ARRAY ARRAY['detail_maps','detail_map_presets'] LOOP
   EXECUTE format($policy$
    ALTER TABLE %1$I.%2$I ENABLE ROW LEVEL SECURITY;
    GRANT SELECT,INSERT,UPDATE ON %1$I.%2$I TO %3$I;
    DROP POLICY IF EXISTS detail_operator ON %1$I.%2$I;
    CREATE POLICY detail_operator ON %1$I.%2$I TO %3$I
     USING (shop_id=%4$L AND %1$I.catalog_is_operator())
     WITH CHECK (shop_id=%4$L AND %1$I.catalog_is_operator());
   $policy$,ns,tbl,runtime,shop);
  END LOOP;
 END LOOP;
END $migration$;
COMMIT;
