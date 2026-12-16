-- 只记录本店本人已获授权的收尾操作。撤销与收尾共用操作锁，禁止迟到请求复活。
BEGIN;
DO $migration$
DECLARE shop text; ns text; runtime text;
BEGIN
 IF current_database() NOT IN ('diy_workbench','diy_workbench_trial') THEN
  RAISE EXCEPTION '销售同步恢复迁移只允许工作台正式库或试验库';
 END IF;
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  ns:=shop||'_live';
  IF current_database()='diy_workbench_trial' AND shop<>'intel' AND to_regnamespace(ns) IS NULL THEN CONTINUE; END IF;
  runtime:=CASE WHEN current_database()='diy_workbench_trial' AND shop='intel' THEN 'diy_api_operations'
                ELSE 'diy_api_'||shop||'_production' END;
  IF to_regrole(runtime) IS NULL OR to_regprocedure(ns||'.catalog_is_operator()') IS NULL
     OR to_regclass(ns||'.workspace_receipts') IS NULL THEN
   RAISE EXCEPTION '缺少 % 的运营权限或工作台回执基线',shop;
  END IF;
  EXECUTE format($sql$
   CREATE TABLE IF NOT EXISTS %1$I.sales_batch_operations(
    workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL,
    shop_id text NOT NULL CHECK(shop_id=%2$L), request_sha256 text NOT NULL CHECK(request_sha256 ~ '^[0-9a-f]{64}$'),
    outcome text NOT NULL DEFAULT 'prepared' CHECK(outcome IN ('prepared','complete','rejected','canceled')),
    PRIMARY KEY(workspace_id,actor_uid,operation_id)
   );
   ALTER TABLE %1$I.sales_batch_operations ENABLE ROW LEVEL SECURITY;
   DROP POLICY IF EXISTS sales_batch_read ON %1$I.sales_batch_operations;
   CREATE POLICY sales_batch_read ON %1$I.sales_batch_operations FOR SELECT TO %3$I USING(
    shop_id=%2$L AND workspace_id=current_setting(%4$L,true) AND actor_uid=current_setting(%5$L,true)
   );
   DROP POLICY IF EXISTS sales_batch_reserve ON %1$I.sales_batch_operations;
   CREATE POLICY sales_batch_reserve ON %1$I.sales_batch_operations FOR INSERT TO %3$I WITH CHECK(
    shop_id=%2$L AND workspace_id=current_setting(%4$L,true) AND actor_uid=current_setting(%5$L,true)
    AND outcome='prepared' AND %1$I.catalog_is_operator()
   );
   DROP POLICY IF EXISTS sales_batch_resolve ON %1$I.sales_batch_operations;
   CREATE POLICY sales_batch_resolve ON %1$I.sales_batch_operations FOR UPDATE TO %3$I USING(
    shop_id=%2$L AND workspace_id=current_setting(%4$L,true) AND actor_uid=current_setting(%5$L,true) AND outcome='prepared'
   ) WITH CHECK(
    shop_id=%2$L AND workspace_id=current_setting(%4$L,true) AND actor_uid=current_setting(%5$L,true)
    AND (outcome='canceled' OR (outcome IN ('complete','rejected') AND %1$I.catalog_is_operator()))
   );
   GRANT SELECT,INSERT ON %1$I.sales_batch_operations TO %3$I;
   GRANT UPDATE(outcome) ON %1$I.sales_batch_operations TO %3$I;
  $sql$,ns,shop,runtime,ns||'.catalog_workspace',ns||'.catalog_uid');
 END LOOP;
END $migration$;
COMMIT;
