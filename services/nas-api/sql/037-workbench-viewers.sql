-- 新增三店工作台浏览组，沿用各店既有授权视图和运营写入限制。
BEGIN;
DO $check$
BEGIN
 IF current_database()<>'diy_workbench'
    OR to_regclass('nas_business.operation_group_shops') IS NULL
    OR to_regclass('jonsbo_access.shop_roles') IS NULL
    OR to_regclass('gigabyte_access.shop_roles') IS NULL
    OR to_regclass('intel_access.shop_roles') IS NULL THEN
  RAISE EXCEPTION '仅在三店工作台正式库安装浏览角色';
 END IF;
END
$check$;

-- 兼容正式库此前创建的销售只读组，其余组仍只能分配运营角色。
ALTER TABLE nas_business.operation_group_shops
 DROP CONSTRAINT operation_group_shops_role_check,
 ADD CONSTRAINT operation_group_shops_role_check CHECK (
  CASE
   WHEN workspace_id='workbench-main' AND group_code='workbench-viewers' THEN role='viewer'
   WHEN workspace_id='workbench-main' AND group_code='workbench-sales-readonly' THEN role='sales'
   ELSE role='operations'
  END
 );

-- 多组重叠时保留原有运营权，不由浏览组降低或扩大其他授权。
CREATE OR REPLACE VIEW intel_access.shop_roles WITH (security_barrier=true) AS
 SELECT workspace_id,uid,shop_id,
  CASE WHEN bool_or(role='operations') THEN 'operations'
       WHEN bool_or(role='viewer') THEN 'viewer' ELSE 'sales' END AS role
 FROM (
  SELECT r.workspace_id,r.uid,r.shop_id,r.role FROM nas_business.shop_roles r
   JOIN nas_business.members m USING (workspace_id,uid) WHERE m.enabled AND r.shop_id='intel'
  UNION ALL
  SELECT workspace_id,uid,shop_id,role FROM nas_business.group_shop_roles WHERE shop_id='intel'
 ) roles
 GROUP BY workspace_id,uid,shop_id;

CREATE OR REPLACE VIEW gigabyte_access.shop_roles WITH (security_barrier=true) AS
 SELECT workspace_id,uid,shop_id,
  CASE WHEN bool_or(role='operations') THEN 'operations'
       WHEN bool_or(role='viewer') THEN 'viewer' ELSE 'sales' END AS role
 FROM nas_business.group_shop_roles WHERE shop_id='gigabyte'
 GROUP BY workspace_id,uid,shop_id;

CREATE OR REPLACE VIEW jonsbo_access.shop_roles WITH (security_barrier=true) AS
 SELECT workspace_id,uid,shop_id,
  CASE WHEN bool_or(role='operations') THEN 'operations'
       WHEN bool_or(role='viewer') THEN 'viewer' ELSE 'sales' END AS role
 FROM nas_business.group_shop_roles WHERE shop_id='jonsbo'
 GROUP BY workspace_id,uid,shop_id;

INSERT INTO nas_business.operation_groups(workspace_id,group_code,display_name)
 VALUES ('workbench-main','workbench-viewers','工作台只读组')
 ON CONFLICT (workspace_id,group_code) DO NOTHING;
INSERT INTO nas_business.operation_group_shops(workspace_id,group_code,shop_id,role)
 VALUES ('workbench-main','workbench-viewers','intel','viewer'),
        ('workbench-main','workbench-viewers','gigabyte','viewer'),
        ('workbench-main','workbench-viewers','jonsbo','viewer')
 ON CONFLICT (workspace_id,group_code,shop_id) DO NOTHING;
COMMIT;
