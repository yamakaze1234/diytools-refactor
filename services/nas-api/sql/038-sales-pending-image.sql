-- 保留图片同步前的销售与维护表快照，运营只能更新本店的冻结记录。
BEGIN;
DO $migration$
DECLARE shop text; ns text; runtime text;
BEGIN
 IF current_database() NOT IN ('diy_workbench','diy_workbench_trial') THEN
  RAISE EXCEPTION '待同步图片迁移只允许工作台数据库';
 END IF;
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  ns:=shop||'_live';
  IF current_database()='diy_workbench_trial' AND shop<>'intel' AND to_regnamespace(ns) IS NULL THEN CONTINUE; END IF;
  runtime:=CASE WHEN current_database()='diy_workbench_trial' AND shop='intel' THEN 'diy_api_operations'
            ELSE 'diy_api_'||shop||'_production' END;
  IF to_regrole(runtime) IS NULL OR to_regprocedure(ns||'.catalog_is_operator()') IS NULL
     OR to_regclass(ns||'.sales_link_freezes') IS NULL THEN
   RAISE EXCEPTION '缺少 % 的运营权限或销售冻结基线',shop;
  END IF;
  EXECUTE format($tables$
   ALTER TABLE %1$I.sales_link_freezes
    ADD COLUMN IF NOT EXISTS freeze_kind text NOT NULL DEFAULT 'draft_link' CHECK (freeze_kind IN ('draft_link','pending_image')),
    ADD COLUMN IF NOT EXISTS frozen_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS frozen_meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(frozen_meta)='object'),
    ADD COLUMN IF NOT EXISTS frozen_configs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(frozen_configs)='array');
   GRANT UPDATE ON %1$I.sales_link_freezes TO %2$I;
   DROP POLICY IF EXISTS sales_update ON %1$I.sales_link_freezes;
   CREATE POLICY sales_update ON %1$I.sales_link_freezes FOR UPDATE TO %2$I
    USING (shop_id=%3$L AND %1$I.catalog_is_operator()) WITH CHECK (shop_id=%3$L AND %1$I.catalog_is_operator());
  $tables$,ns,runtime,shop);
 END LOOP;
END $migration$;
COMMIT;
