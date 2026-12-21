-- 仅供已批准的公司项目组模式。原有账号、密码、成员组与审计主体保持不变。
BEGIN;
DO $check$
BEGIN
 IF current_database()<>'diy_workbench' OR NOT EXISTS (
  SELECT 1 FROM nas_business.operation_groups WHERE workspace_id='workbench-main' AND group_code='workbench-viewers'
 ) THEN RAISE EXCEPTION '需要三店正式结构及 037 浏览角色'; END IF;
END $check$;

-- 只镜像已核验的三店角色上限，应用仍须逐请求验票并在写事务提交前重验。
CREATE TABLE nas_business.company_shop_roles(
 workspace_id text NOT NULL CHECK(workspace_id='workbench-main'),
 uid text NOT NULL CHECK(uid ~ '^cq360:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
 shop_id text NOT NULL CHECK(shop_id IN ('intel','gigabyte','jonsbo')),
 role text NOT NULL CHECK(role IN ('operations','viewer')),
 PRIMARY KEY(workspace_id,uid,shop_id),
 FOREIGN KEY(workspace_id,uid) REFERENCES nas_business.members
);
REVOKE ALL ON nas_business.company_shop_roles FROM PUBLIC;
CREATE OR REPLACE VIEW nas_business.group_shop_roles WITH (security_barrier=true) AS
 SELECT g.workspace_id,g.uid,s.shop_id,s.role
 FROM nas_business.operation_group_members g
 JOIN nas_business.operation_group_shops s USING(workspace_id,group_code)
 JOIN nas_business.members m USING(workspace_id,uid)
 WHERE m.enabled
 UNION ALL
 SELECT r.workspace_id,r.uid,r.shop_id,r.role
 FROM nas_business.company_shop_roles r JOIN nas_business.members m USING(workspace_id,uid)
 WHERE m.enabled;

-- 只允许服务端写入公司专属主体。既有停用、手工组或旧账号冲突均不得自动接管。
CREATE FUNCTION intel_access.sync_company_member(actor text, rights jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $sync$
DECLARE active boolean;
BEGIN
 IF actor IS NULL OR actor !~ '^cq360:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    OR rights IS NULL OR jsonb_typeof(rights)<>'object' OR rights='{}'::jsonb THEN RETURN false; END IF;
 IF EXISTS (SELECT FROM jsonb_each_text(rights) WHERE key NOT IN ('intel','gigabyte','jonsbo')
    OR value IS NULL OR value NOT IN ('operations','viewer')) THEN RETURN false; END IF;
 INSERT INTO nas_business.members(workspace_id,uid,enabled) VALUES('workbench-main',actor,true)
 ON CONFLICT DO NOTHING;
 SELECT enabled INTO active FROM nas_business.members WHERE workspace_id='workbench-main' AND uid=actor FOR UPDATE;
 IF active IS NOT TRUE OR EXISTS(SELECT FROM nas_business.operation_group_members WHERE workspace_id='workbench-main' AND uid=actor)
    OR EXISTS(SELECT FROM nas_business.shop_roles WHERE workspace_id='workbench-main' AND uid=actor)
    OR EXISTS(SELECT FROM nas_auth.accounts WHERE workspace_id='workbench-main' AND uid=actor)
    THEN RETURN false; END IF;
 DELETE FROM nas_business.company_shop_roles WHERE workspace_id='workbench-main' AND uid=actor AND NOT (rights ? shop_id);
 INSERT INTO nas_business.company_shop_roles AS r(workspace_id,uid,shop_id,role)
 SELECT 'workbench-main',actor,key,value FROM jsonb_each_text(rights)
 ON CONFLICT(workspace_id,uid,shop_id) DO UPDATE SET role=excluded.role WHERE r.role<>excluded.role;
 RETURN true;
END $sync$;
REVOKE ALL ON FUNCTION intel_access.sync_company_member(text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION intel_access.sync_company_member(text,jsonb) TO diy_api_intel_production;
COMMIT;
