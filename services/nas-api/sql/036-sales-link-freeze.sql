-- 只新增公开销售快照及 SKU 占用。切区、释放和归档由同一个工作区事务完成。
BEGIN;
DO $migration$
DECLARE shop text; ns text; runtime text; tab text;
BEGIN
 IF current_database() NOT IN ('diy_workbench','diy_workbench_trial') THEN
  RAISE EXCEPTION '销售冻结迁移只允许工作台数据库';
 END IF;
 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  ns:=shop||'_live';
  IF current_database()='diy_workbench_trial' AND shop<>'intel' AND to_regnamespace(ns) IS NULL THEN CONTINUE; END IF;
  runtime:=CASE WHEN current_database()='diy_workbench_trial' AND shop='intel' THEN 'diy_api_operations'
            ELSE 'diy_api_'||shop||'_production' END;
  IF to_regrole(runtime) IS NULL OR to_regprocedure(ns||'.catalog_is_operator()') IS NULL THEN
   RAISE EXCEPTION '缺少 % 的运营权限基线',shop;
  END IF;
  EXECUTE format($tables$
   CREATE TABLE IF NOT EXISTS %1$I.sales_link_freezes(
    shop_id text NOT NULL CHECK(shop_id=%2$L), product_id text NOT NULL,
    operation_id uuid NOT NULL, content_text text NOT NULL CHECK(json_typeof(content_text::json)='array'),
    content_sha256 text NOT NULL CHECK(content_sha256 ~ '^[a-f0-9]{64}$'),
    sort_keys jsonb NOT NULL CHECK(jsonb_typeof(sort_keys)='object'),
    PRIMARY KEY(shop_id,product_id)
   );
   CREATE TABLE IF NOT EXISTS %1$I.sales_frozen_skus(
    shop_id text NOT NULL CHECK(shop_id=%2$L), product_id text NOT NULL,
    spu text NOT NULL CHECK(btrim(spu)<>''), sku_id text NOT NULL CHECK(btrim(sku_id)<>''),
    PRIMARY KEY(shop_id,spu,sku_id),
    FOREIGN KEY(shop_id,product_id) REFERENCES %1$I.sales_link_freezes(shop_id,product_id) ON DELETE CASCADE
   );
   CREATE INDEX IF NOT EXISTS sales_frozen_product ON %1$I.sales_frozen_skus(shop_id,product_id);
  $tables$,ns,shop);
  FOREACH tab IN ARRAY ARRAY['sales_link_freezes','sales_frozen_skus'] LOOP
   EXECUTE format($auth$
    ALTER TABLE %1$I.%2$I ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON %1$I.%2$I FROM PUBLIC;
    GRANT SELECT,INSERT,DELETE ON %1$I.%2$I TO %3$I;
    DROP POLICY IF EXISTS sales_read ON %1$I.%2$I;
    CREATE POLICY sales_read ON %1$I.%2$I FOR SELECT TO %3$I USING (shop_id=%4$L);
    DROP POLICY IF EXISTS sales_insert ON %1$I.%2$I;
    CREATE POLICY sales_insert ON %1$I.%2$I FOR INSERT TO %3$I WITH CHECK (shop_id=%4$L AND %1$I.catalog_is_operator());
    DROP POLICY IF EXISTS sales_delete ON %1$I.%2$I;
    CREATE POLICY sales_delete ON %1$I.%2$I FOR DELETE TO %3$I USING (shop_id=%4$L AND %1$I.catalog_is_operator());
   $auth$,ns,tab,runtime,shop);
  END LOOP;
 END LOOP;
END $migration$;
COMMIT;
