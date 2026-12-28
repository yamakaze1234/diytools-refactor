-- 044: 每店独立账号姓名映射（含 CQ360 / 本地 / 系统账号）与配置保存同事务配件变更日志（30 天连续前缀保留 + 提交可见序 + 留存水位线）。
-- 幂等可重放，严禁修改 043 及以前迁移；覆盖三店正式库（diy_workbench）与试验库（diy_workbench_trial）。
BEGIN;
DO $migration$
DECLARE
 shop text;
 ns text;
 access_ns text;
 runtime text;
 lock_id integer;
BEGIN
 IF current_database() NOT IN ('diy_workbench','diy_workbench_trial') THEN
  RAISE EXCEPTION '044 迁移只允许工作台正式库或试验库';
 END IF;
 IF to_regnamespace('intel_live') IS NULL OR to_regnamespace('nas_business') IS NULL THEN
  RAISE EXCEPTION '缺少工作台运行库或 nas_business 命名区';
 END IF;

 FOREACH shop IN ARRAY ARRAY['intel','gigabyte','jonsbo'] LOOP
  ns := shop || '_live';
  access_ns := shop || '_access';
  IF to_regnamespace(ns) IS NULL THEN CONTINUE; END IF;
  runtime := CASE WHEN current_database() = 'diy_workbench_trial' AND shop = 'intel' THEN 'diy_api_operations'
                  ELSE 'diy_api_' || shop || '_production' END;
  IF to_regrole(runtime) IS NULL THEN
   RAISE EXCEPTION '缺少 % 的运行角色 %', shop, runtime;
  END IF;
  lock_id := CASE shop WHEN 'intel' THEN 76 WHEN 'gigabyte' THEN 77 ELSE 78 END;

  -- 每店独立账号姓名目录、单调提交序号状态表（写锁 814518）与独立留存水位线表（清理锁 814522），消除跨店共享写耦合。
  EXECUTE format($tables$
   CREATE TABLE IF NOT EXISTS %1$I.actor_directory (
    workspace_id text NOT NULL CHECK (length(btrim(workspace_id)) BETWEEN 1 AND 128),
    actor_uid text NOT NULL CHECK (length(btrim(actor_uid)) BETWEEN 1 AND 256),
    provider text NOT NULL DEFAULT 'local' CHECK (provider IN ('cq360','local','system')),
    external_subject text NOT NULL DEFAULT '' CHECK (length(external_subject) <= 128),
    display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 128),
    username text NOT NULL DEFAULT '' CHECK (length(username) <= 192),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, actor_uid)
   );
   CREATE INDEX IF NOT EXISTS %10$I
    ON %1$I.actor_directory (workspace_id, provider, updated_at DESC);

   CREATE TABLE IF NOT EXISTS %1$I.configuration_change_stream_state (
    shop_id text PRIMARY KEY CHECK (shop_id = %2$L),
    last_event_seq bigint NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
    updated_at timestamptz NOT NULL DEFAULT now()
   );
   INSERT INTO %1$I.configuration_change_stream_state(shop_id) VALUES (%2$L) ON CONFLICT DO NOTHING;

   CREATE TABLE IF NOT EXISTS %1$I.configuration_change_retention_state (
    shop_id text PRIMARY KEY CHECK (shop_id = %2$L),
    purged_through_seq bigint NOT NULL DEFAULT 0 CHECK (purged_through_seq >= 0),
    purged_through_at timestamptz,
    retention_days integer NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 36500),
    updated_at timestamptz NOT NULL DEFAULT now()
   );
   INSERT INTO %1$I.configuration_change_retention_state(shop_id) VALUES (%2$L) ON CONFLICT DO NOTHING;

   -- 配置保存变更日志表：不建指向 configurations 的外键，彻底删除配置后仍保留 30 天审计历史。
   -- event_seq 在持有该店排他写锁后顺序分配，严格对齐提交可见顺序，消除晚提交漏读。
   CREATE TABLE IF NOT EXISTS %1$I.configuration_change_logs (
    event_seq bigint PRIMARY KEY CHECK (event_seq > 0),
    event_id text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 64),
    workspace_id text NOT NULL,
    shop_id text NOT NULL CHECK (shop_id = %2$L),
    operation_id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    request_id uuid NOT NULL,
    configuration_id text NOT NULL,
    product_id text NOT NULL DEFAULT '',
    configuration_name text NOT NULL DEFAULT '',
    product_name text NOT NULL DEFAULT '',
    spu text NOT NULL DEFAULT '',
    sku text NOT NULL DEFAULT '',
    action text NOT NULL CHECK (action IN (
     'create','replace','design','archive','restore','purge','service',
     'link_freeze','link_thaw','link_delete','template_apply','renumber'
    )),
    source text NOT NULL DEFAULT 'unknown' CHECK (length(source) BETWEEN 1 AND 64),
    source_label text NOT NULL DEFAULT '' CHECK (length(source_label) <= 128),
    actor_uid text NOT NULL,
    actor_name_at_save text,
    before_version bigint,
    after_version bigint NOT NULL CHECK (after_version > 0),
    has_actual_bom_change boolean NOT NULL DEFAULT false,
    has_display_part_change boolean NOT NULL DEFAULT false,
    change_kinds text[] NOT NULL DEFAULT ARRAY[]::text[],
    actual_parts_before jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(actual_parts_before) = 'array'),
    actual_parts_after jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(actual_parts_after) = 'array'),
    actual_parts_diff jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(actual_parts_diff) = 'array'),
    display_parts_before jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(display_parts_before) = 'array'),
    display_parts_after jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(display_parts_after) = 'array'),
    display_parts_diff jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(display_parts_diff) = 'array'),
    saved_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (shop_id, event_id),
    UNIQUE (workspace_id, actor_uid, operation_id, position)
   );
   CREATE INDEX IF NOT EXISTS %3$I
    ON %1$I.configuration_change_logs (shop_id, event_seq);
   CREATE INDEX IF NOT EXISTS %4$I
    ON %1$I.configuration_change_logs (shop_id, created_at DESC, event_seq DESC);
   CREATE INDEX IF NOT EXISTS %5$I
    ON %1$I.configuration_change_logs (shop_id, configuration_id, event_seq DESC);
   CREATE INDEX IF NOT EXISTS %6$I
    ON %1$I.configuration_change_logs (shop_id, event_seq) WHERE has_actual_bom_change;
   CREATE INDEX IF NOT EXISTS %7$I
    ON %1$I.configuration_change_logs (created_at, event_seq);
   CREATE INDEX IF NOT EXISTS %8$I
    ON %1$I.configuration_change_logs (shop_id, actor_uid, created_at DESC, event_seq DESC);
   CREATE INDEX IF NOT EXISTS %9$I
    ON %1$I.configuration_change_logs (shop_id, operation_id);
  $tables$,
   ns, shop,
   ns || '_cfg_change_logs_shop_seq',
   ns || '_cfg_change_logs_shop_time',
   ns || '_cfg_change_logs_shop_cfg_seq',
   ns || '_cfg_change_logs_actual_bom',
   ns || '_cfg_change_logs_retention',
   ns || '_cfg_change_logs_actor_time',
   ns || '_cfg_change_logs_operation',
   ns || '_actor_directory_provider'
  );
  EXECUTE format(
   'REVOKE ALL ON TABLE %1$I.actor_directory,%1$I.configuration_change_stream_state,%1$I.configuration_change_retention_state,%1$I.configuration_change_logs FROM PUBLIC',
   ns
  );

  -- 已有本地认证表时幂等回填初始映射到本店 actor_directory，不覆盖已更新记录。
  IF to_regclass('nas_auth.accounts') IS NOT NULL THEN
   EXECUTE format($backfill$
    INSERT INTO %1$I.actor_directory(workspace_id, actor_uid, provider, external_subject, display_name, username, first_seen_at, updated_at)
    SELECT workspace_id, uid, 'local', '', btrim(display_name), username_key, enrolled_at, enrolled_at
    FROM nas_auth.accounts
    WHERE length(btrim(display_name)) BETWEEN 1 AND 128
    ON CONFLICT (workspace_id, actor_uid) DO NOTHING
   $backfill$, ns);
  END IF;

  EXECUTE format($functions$
   -- 内部权限核对：兼容已绑定 catalog GUC 的路径与旧单条保存路径。
   CREATE OR REPLACE FUNCTION %1$I.actor_is_operator(p_workspace text, p_actor_uid text)
    RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $auth$
   DECLARE
    bound_ws text := nullif(current_setting('%1$s.catalog_workspace', true), '');
    bound_uid text := nullif(current_setting('%1$s.catalog_uid', true), '');
    allowed boolean := false;
   BEGIN
    IF p_workspace IS NULL OR p_actor_uid IS NULL THEN RETURN false; END IF;
    IF to_regprocedure('%1$s.catalog_is_operator()') IS NOT NULL AND (bound_ws IS NOT NULL OR bound_uid IS NOT NULL) THEN
     IF bound_ws IS DISTINCT FROM p_workspace OR bound_uid IS DISTINCT FROM p_actor_uid THEN RETURN false; END IF;
     EXECUTE 'SELECT %1$I.catalog_is_operator()' INTO allowed;
     RETURN coalesce(allowed, false);
    END IF;
    IF to_regclass('%3$s.shop_roles') IS NOT NULL THEN
     EXECUTE 'SELECT EXISTS(SELECT 1 FROM %3$I.shop_roles WHERE workspace_id=$1 AND uid=$2 AND shop_id=$3 AND role=''operations'')'
      INTO allowed USING p_workspace, p_actor_uid, %2$L::text;
     RETURN coalesce(allowed, false);
    END IF;
    RETURN EXISTS(
     SELECT 1 FROM nas_business.members m
     JOIN nas_business.shop_roles r USING(workspace_id, uid)
     WHERE m.workspace_id = p_workspace AND m.uid = p_actor_uid AND m.enabled
       AND r.shop_id = %2$L AND r.role = 'operations'
    );
   END $auth$;

   -- 幂等更新本店账号姓名映射：姓名未变化时跳过堆写，避免热路径写放大；仅接受服务端已核验身份。
   CREATE OR REPLACE FUNCTION %1$I.upsert_actor_directory(
    p_workspace text,
    p_actor_uid text,
    p_display_name text,
    p_provider text DEFAULT NULL,
    p_username text DEFAULT ''
   ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $upsert$
   DECLARE
    v_ws text := btrim(coalesce(p_workspace, ''));
    v_uid text := btrim(coalesce(p_actor_uid, ''));
    v_name text := btrim(coalesce(p_display_name, ''));
    v_user text := btrim(coalesce(p_username, ''));
    v_provider text;
    v_subject text;
   BEGIN
    IF length(v_ws) NOT BETWEEN 1 AND 128 OR length(v_uid) NOT BETWEEN 1 AND 256
       OR length(v_name) NOT BETWEEN 1 AND 128 OR length(v_user) > 192
       OR v_ws ~ '[[:cntrl:]]' OR v_uid ~ '[[:cntrl:]]'
       OR v_name ~ '[[:cntrl:]]' OR v_user ~ '[[:cntrl:]]' THEN
     RETURN false;
    END IF;
    v_provider := coalesce(
     nullif(btrim(coalesce(p_provider, '')), ''),
     CASE
      WHEN v_uid LIKE 'cq360:%%' THEN 'cq360'
      WHEN v_uid LIKE 'system:%%' THEN 'system'
      ELSE 'local'
     END
    );
    IF v_provider NOT IN ('cq360','local','system') THEN RETURN false; END IF;
    v_subject := CASE
     WHEN v_provider = 'cq360' AND v_uid LIKE 'cq360:%%' THEN left(substring(v_uid FROM 7), 128)
     ELSE ''
    END;
    INSERT INTO %1$I.actor_directory(
     workspace_id, actor_uid, provider, external_subject, display_name, username, first_seen_at, updated_at
    ) VALUES (v_ws, v_uid, v_provider, v_subject, v_name, v_user, now(), now())
    ON CONFLICT (workspace_id, actor_uid) DO UPDATE
    SET provider = excluded.provider,
        external_subject = CASE WHEN excluded.external_subject <> '' THEN excluded.external_subject ELSE %1$I.actor_directory.external_subject END,
        display_name = excluded.display_name,
        username = CASE WHEN excluded.username <> '' THEN excluded.username ELSE %1$I.actor_directory.username END,
        updated_at = now()
    WHERE %1$I.actor_directory.display_name IS DISTINCT FROM excluded.display_name
       OR %1$I.actor_directory.provider IS DISTINCT FROM excluded.provider
       OR (excluded.external_subject <> '' AND %1$I.actor_directory.external_subject IS DISTINCT FROM excluded.external_subject)
       OR (excluded.username <> '' AND %1$I.actor_directory.username IS DISTINCT FROM excluded.username);
    RETURN true;
   END $upsert$;

   -- 只读查询本店账号姓名映射：联合本店 actor_directory、nas_auth.accounts 与系统主体兜底。
   CREATE OR REPLACE FUNCTION %1$I.list_actor_directory(
    p_workspace text,
    p_actor_uids text[] DEFAULT NULL
   ) RETURNS TABLE(
    actor_uid text,
    provider text,
    external_subject text,
    display_name text,
    username text,
    first_seen_at timestamptz,
    updated_at timestamptz
   ) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $list$
   BEGIN
    IF p_workspace IS NULL OR btrim(p_workspace) = '' THEN RETURN; END IF;
    IF to_regclass('nas_auth.accounts') IS NOT NULL THEN
     RETURN QUERY EXECUTE $q$
      WITH direct AS (
       SELECT d.actor_uid, d.provider, d.external_subject, d.display_name, d.username, d.first_seen_at, d.updated_at
       FROM %1$I.actor_directory d
       WHERE d.workspace_id = $1 AND ($2::text[] IS NULL OR d.actor_uid = ANY($2::text[]))
      ), auth_fallback AS (
       SELECT a.uid AS actor_uid, 'local'::text AS provider, ''::text AS external_subject,
              btrim(a.display_name) AS display_name, a.username_key AS username,
              a.enrolled_at AS first_seen_at, a.enrolled_at AS updated_at
       FROM nas_auth.accounts a
       WHERE a.workspace_id = $1 AND ($2::text[] IS NULL OR a.uid = ANY($2::text[]))
         AND NOT EXISTS (SELECT 1 FROM direct d WHERE d.actor_uid = a.uid)
      ), system_fallback AS (
       SELECT 'system:retention'::text AS actor_uid, 'system'::text AS provider, ''::text AS external_subject,
              '系统定时清理'::text AS display_name, ''::text AS username,
              NULL::timestamptz AS first_seen_at, NULL::timestamptz AS updated_at
       WHERE $2::text[] IS NOT NULL AND 'system:retention' = ANY($2::text[])
         AND NOT EXISTS (SELECT 1 FROM direct d WHERE d.actor_uid = 'system:retention')
      )
      SELECT * FROM direct
      UNION ALL SELECT * FROM auth_fallback
      UNION ALL SELECT * FROM system_fallback
      ORDER BY 1
     $q$ USING p_workspace, p_actor_uids;
    ELSE
     RETURN QUERY
      WITH direct AS (
       SELECT d.actor_uid, d.provider, d.external_subject, d.display_name, d.username, d.first_seen_at, d.updated_at
       FROM %1$I.actor_directory d
       WHERE d.workspace_id = p_workspace AND (p_actor_uids IS NULL OR d.actor_uid = ANY(p_actor_uids))
      ), system_fallback AS (
       SELECT 'system:retention'::text AS actor_uid, 'system'::text AS provider, ''::text AS external_subject,
              '系统定时清理'::text AS display_name, ''::text AS username,
              NULL::timestamptz AS first_seen_at, NULL::timestamptz AS updated_at
       WHERE p_actor_uids IS NOT NULL AND 'system:retention' = ANY(p_actor_uids)
         AND NOT EXISTS (SELECT 1 FROM direct d WHERE d.actor_uid = 'system:retention')
      )
      SELECT * FROM direct
      UNION ALL SELECT * FROM system_fallback
      ORDER BY 1;
    END IF;
   END $list$;

   -- 同事务单条批量写入配置变更日志：
   -- 1) 在本店排他事务锁 (814518, shop_lock_id) 与 stream_state 行锁下严格按提交可见顺序分配 event_seq；
   -- 2) 仅在本次配置真实写事务内同步服务端可信操作人姓名到本店 actor_directory，未映射时保留 actor_name_at_save = NULL；
   -- 3) 通过 jsonb_to_recordset 单条 SQL 批量落盘，重放不重复写且不推进 event_seq。
   CREATE OR REPLACE FUNCTION %1$I.record_configuration_changes(
    p_workspace text,
    p_actor_uid text,
    p_actor_name text,
    p_operation_id uuid,
    p_request_id uuid,
    p_entries jsonb
   ) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $rec$
   DECLARE
    v_name text := btrim(coalesce(p_actor_name, ''));
    v_name_at_save text := NULL;
    v_base_seq bigint := 0;
    v_inserted integer := 0;
    v_ts timestamptz := now();
   BEGIN
    IF NOT %1$I.actor_is_operator(p_workspace, p_actor_uid) THEN
     RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN';
    END IF;
    IF p_operation_id IS NULL OR p_request_id IS NULL OR p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' THEN
     RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_CHANGE_LOG_PAYLOAD';
    END IF;
    IF jsonb_array_length(p_entries) = 0 THEN RETURN 0; END IF;

    -- 确保无论从应用写事务还是独立调用进入，event_seq 均在本店排他写锁持有期间分配并随事务提交生效。
    PERFORM pg_advisory_xact_lock(814518, %4$s);
    SELECT s.last_event_seq INTO v_base_seq
    FROM %1$I.configuration_change_stream_state s
    WHERE s.shop_id = %2$L
    FOR UPDATE;
    IF NOT FOUND THEN
     INSERT INTO %1$I.configuration_change_stream_state(shop_id, last_event_seq, updated_at)
     VALUES (%2$L, 0, v_ts)
     ON CONFLICT (shop_id) DO NOTHING;
     SELECT s.last_event_seq INTO v_base_seq
     FROM %1$I.configuration_change_stream_state s
     WHERE s.shop_id = %2$L
     FOR UPDATE;
    END IF;

    IF v_name <> '' AND v_name !~ '[[:cntrl:]]' THEN
     PERFORM %1$I.upsert_actor_directory(p_workspace, p_actor_uid, v_name);
     v_name_at_save := left(v_name, 128);
    ELSE
     SELECT nullif(btrim(d.display_name), '') INTO v_name_at_save
     FROM %1$I.actor_directory d
     WHERE d.workspace_id = p_workspace AND d.actor_uid = p_actor_uid;
     IF v_name_at_save IS NULL AND to_regclass('nas_auth.accounts') IS NOT NULL THEN
      EXECUTE 'SELECT nullif(btrim(display_name), '''') FROM nas_auth.accounts WHERE workspace_id=$1 AND uid=$2'
       INTO v_name_at_save USING p_workspace, p_actor_uid;
     END IF;
     IF v_name_at_save IS NULL AND p_actor_uid = 'system:retention' THEN
      v_name_at_save := '系统定时清理';
     END IF;
    END IF;

    WITH parsed AS (
     SELECT *
     FROM jsonb_to_recordset(p_entries) AS r(
      position integer,
      configuration_id text,
      product_id text,
      configuration_name text,
      product_name text,
      spu text,
      sku text,
      action text,
      source text,
      source_label text,
      before_version bigint,
      after_version bigint,
      has_actual_bom_change boolean,
      has_display_part_change boolean,
      change_kinds text[],
      actual_parts_before jsonb,
      actual_parts_after jsonb,
      actual_parts_diff jsonb,
      display_parts_before jsonb,
      display_parts_after jsonb,
      display_parts_diff jsonb
     )
    ), fresh AS (
     SELECT p.*, row_number() OVER (ORDER BY p.position) AS seq_offset
     FROM parsed p
     WHERE NOT EXISTS (
      SELECT 1 FROM %1$I.configuration_change_logs e
      WHERE e.workspace_id = p_workspace AND e.actor_uid = p_actor_uid
        AND e.operation_id = p_operation_id AND e.position = p.position
     )
    ), ins AS (
     INSERT INTO %1$I.configuration_change_logs (
      event_seq, event_id, workspace_id, shop_id, operation_id, position, request_id,
      configuration_id, product_id, configuration_name, product_name, spu, sku,
      action, source, source_label,
      actor_uid, actor_name_at_save, before_version, after_version,
      has_actual_bom_change, has_display_part_change, change_kinds,
      actual_parts_before, actual_parts_after, actual_parts_diff,
      display_parts_before, display_parts_after, display_parts_diff,
      saved_at, created_at
     )
     SELECT
      v_base_seq + f.seq_offset,
      %2$L || ':' || lpad((v_base_seq + f.seq_offset)::text, 16, '0'),
      p_workspace, %2$L, p_operation_id, f.position, p_request_id,
      f.configuration_id, coalesce(f.product_id, ''), coalesce(f.configuration_name, ''),
      coalesce(f.product_name, ''), coalesce(f.spu, ''), coalesce(f.sku, ''),
      f.action, coalesce(nullif(f.source, ''), 'unknown'), coalesce(f.source_label, ''),
      p_actor_uid, v_name_at_save, f.before_version, f.after_version,
      coalesce(f.has_actual_bom_change, false),
      coalesce(f.has_display_part_change, false),
      coalesce(f.change_kinds, ARRAY[]::text[]),
      coalesce(f.actual_parts_before, '[]'::jsonb),
      coalesce(f.actual_parts_after, '[]'::jsonb),
      coalesce(f.actual_parts_diff, '[]'::jsonb),
      coalesce(f.display_parts_before, '[]'::jsonb),
      coalesce(f.display_parts_after, '[]'::jsonb),
      coalesce(f.display_parts_diff, '[]'::jsonb),
      v_ts, v_ts
     FROM fresh f
     ORDER BY f.seq_offset
     ON CONFLICT (workspace_id, actor_uid, operation_id, position) DO NOTHING
     RETURNING event_seq
    )
    SELECT count(*)::integer INTO v_inserted FROM ins;

    IF v_inserted > 0 THEN
     UPDATE %1$I.configuration_change_stream_state
     SET last_event_seq = v_base_seq + v_inserted, updated_at = v_ts
     WHERE shop_id = %2$L;
    END IF;
    RETURN v_inserted;
   END $rec$;

   -- 预留给阶段二增量同步与过期游标判断的水位线查询（O(1) 索引探针）。
   CREATE OR REPLACE FUNCTION %1$I.configuration_change_watermark(
    p_shop text,
    p_now timestamptz DEFAULT now()
   ) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $wm$
   DECLARE
    v_latest_seq bigint := 0;
    v_purged_seq bigint := 0;
    v_purged_at timestamptz := NULL;
    v_days integer := 30;
    v_earliest_seq bigint := NULL;
    v_earliest_at timestamptz := NULL;
   BEGIN
    IF p_shop IS DISTINCT FROM %2$L THEN
     RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN';
    END IF;
    SELECT coalesce(s.last_event_seq, 0) INTO v_latest_seq
    FROM %1$I.configuration_change_stream_state s WHERE s.shop_id = %2$L;
    SELECT coalesce(r.purged_through_seq, 0), r.purged_through_at, coalesce(r.retention_days, 30)
     INTO v_purged_seq, v_purged_at, v_days
    FROM %1$I.configuration_change_retention_state r WHERE r.shop_id = %2$L;
    SELECT l.event_seq, l.created_at INTO v_earliest_seq, v_earliest_at
    FROM %1$I.configuration_change_logs l
    WHERE l.shop_id = %2$L
    ORDER BY l.event_seq ASC
    LIMIT 1;
    RETURN jsonb_build_object(
     'shop_id', %2$L,
     'latest_event_seq', v_latest_seq::text,
     'latest_event_id', CASE WHEN v_latest_seq > 0 THEN %2$L || ':' || lpad(v_latest_seq::text, 16, '0') ELSE NULL END,
     'earliest_retained_seq', v_earliest_seq::text,
     'earliest_retained_at', v_earliest_at,
     'purged_through_seq', v_purged_seq::text,
     'purged_through_at', v_purged_at,
     'retention_days', v_days,
     'retention_cutoff_at', p_now - make_interval(days => v_days)
    );
   END $wm$;

   -- 预留给阶段二只读接口及审计查询的统一读入口：
   -- 严格区分保存瞬间 actor_name_at_save（绝不被覆盖）与动态关联 current_actor_name + actor_name_source。
   CREATE OR REPLACE FUNCTION %1$I.query_configuration_changes(
    p_workspace text,
    p_shop text,
    p_since timestamptz DEFAULT NULL,
    p_until timestamptz DEFAULT NULL,
    p_after_event_seq bigint DEFAULT NULL,
    p_configuration_id text DEFAULT NULL,
    p_actor_uid text DEFAULT NULL,
    p_source text DEFAULT NULL,
    p_only_actual_bom_changes boolean DEFAULT false,
    p_order text DEFAULT 'desc',
    p_limit integer DEFAULT 100
   ) RETURNS TABLE(
    event_seq text,
    event_id text,
    workspace_id text,
    shop_id text,
    operation_id uuid,
    "position" integer,
    request_id uuid,
    configuration_id text,
    product_id text,
    configuration_name text,
    product_name text,
    spu text,
    sku text,
    action text,
    source text,
    source_label text,
    actor_uid text,
    actor_name_at_save text,
    current_actor_name text,
    actor_name_source text,
    before_version text,
    after_version text,
    has_actual_bom_change boolean,
    has_display_part_change boolean,
    change_kinds text[],
    actual_parts_before jsonb,
    actual_parts_after jsonb,
    actual_parts_diff jsonb,
    display_parts_before jsonb,
    display_parts_after jsonb,
    display_parts_diff jsonb,
    saved_at timestamptz,
    created_at timestamptz
   ) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $query$
   DECLARE
    v_limit integer := least(500, greatest(1, coalesce(p_limit, 100)));
    v_asc boolean := lower(coalesce(p_order, 'desc')) = 'asc';
   BEGIN
    IF p_shop IS DISTINCT FROM %2$L THEN
     RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN';
    END IF;
    IF lower(coalesce(p_order, 'desc')) NOT IN ('asc', 'desc') THEN
     RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_ORDER';
    END IF;
    IF v_asc THEN
     RETURN QUERY
      SELECT
       l.event_seq::text, l.event_id, l.workspace_id, l.shop_id, l.operation_id, l.position, l.request_id,
       l.configuration_id, l.product_id, l.configuration_name, l.product_name, l.spu, l.sku,
       l.action, l.source, l.source_label,
       l.actor_uid,
       l.actor_name_at_save,
       coalesce(nullif(d.display_name, ''), nullif(l.actor_name_at_save, '')) AS current_actor_name,
       CASE
        WHEN nullif(l.actor_name_at_save, '') IS NOT NULL THEN 'recorded_at_save'
        WHEN nullif(d.display_name, '') IS NOT NULL THEN 'directory_backfill'
        ELSE 'unmapped'
       END AS actor_name_source,
       l.before_version::text, l.after_version::text,
       l.has_actual_bom_change, l.has_display_part_change, l.change_kinds,
       l.actual_parts_before, l.actual_parts_after, l.actual_parts_diff,
       l.display_parts_before, l.display_parts_after, l.display_parts_diff,
       l.saved_at, l.created_at
      FROM %1$I.configuration_change_logs l
      LEFT JOIN %1$I.actor_directory d
       ON d.workspace_id = l.workspace_id AND d.actor_uid = l.actor_uid
      WHERE l.shop_id = %2$L
        AND (p_workspace IS NULL OR l.workspace_id = p_workspace)
        AND (p_since IS NULL OR l.created_at >= p_since)
        AND (p_until IS NULL OR l.created_at < p_until)
        AND (p_after_event_seq IS NULL OR l.event_seq > p_after_event_seq)
        AND (p_configuration_id IS NULL OR l.configuration_id = p_configuration_id)
        AND (p_actor_uid IS NULL OR l.actor_uid = p_actor_uid)
        AND (p_source IS NULL OR l.source = p_source)
        AND (NOT coalesce(p_only_actual_bom_changes, false) OR l.has_actual_bom_change)
      ORDER BY l.event_seq ASC
      LIMIT v_limit;
    ELSE
     RETURN QUERY
      SELECT
       l.event_seq::text, l.event_id, l.workspace_id, l.shop_id, l.operation_id, l.position, l.request_id,
       l.configuration_id, l.product_id, l.configuration_name, l.product_name, l.spu, l.sku,
       l.action, l.source, l.source_label,
       l.actor_uid,
       l.actor_name_at_save,
       coalesce(nullif(d.display_name, ''), nullif(l.actor_name_at_save, '')) AS current_actor_name,
       CASE
        WHEN nullif(l.actor_name_at_save, '') IS NOT NULL THEN 'recorded_at_save'
        WHEN nullif(d.display_name, '') IS NOT NULL THEN 'directory_backfill'
        ELSE 'unmapped'
       END AS actor_name_source,
       l.before_version::text, l.after_version::text,
       l.has_actual_bom_change, l.has_display_part_change, l.change_kinds,
       l.actual_parts_before, l.actual_parts_after, l.actual_parts_diff,
       l.display_parts_before, l.display_parts_after, l.display_parts_diff,
       l.saved_at, l.created_at
      FROM %1$I.configuration_change_logs l
      LEFT JOIN %1$I.actor_directory d
       ON d.workspace_id = l.workspace_id AND d.actor_uid = l.actor_uid
      WHERE l.shop_id = %2$L
        AND (p_workspace IS NULL OR l.workspace_id = p_workspace)
        AND (p_since IS NULL OR l.created_at >= p_since)
        AND (p_until IS NULL OR l.created_at < p_until)
        AND (p_after_event_seq IS NULL OR l.event_seq < p_after_event_seq)
        AND (p_configuration_id IS NULL OR l.configuration_id = p_configuration_id)
        AND (p_actor_uid IS NULL OR l.actor_uid = p_actor_uid)
        AND (p_source IS NULL OR l.source = p_source)
        AND (NOT coalesce(p_only_actual_bom_changes, false) OR l.has_actual_bom_change)
      ORDER BY l.created_at DESC, l.event_seq DESC
      LIMIT v_limit;
    END IF;
   END $query$;

   -- 30 天保留期限批清理：严格按 event_seq 连续前缀推进（遇首条未过期 event_seq 即停，杜绝时钟回拨撕出水位空洞），
   -- 使用独立非阻塞建议锁 (814522) 与独立留存表，绝不阻塞热路径写事务。
   CREATE OR REPLACE FUNCTION %1$I.purge_expired_configuration_changes(
    p_shop text,
    p_days integer DEFAULT 30,
    p_batch_limit integer DEFAULT 2000,
    p_now timestamptz DEFAULT now()
   ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '75ms' AS $purge$
   DECLARE
    v_cutoff timestamptz;
    v_first_unexpired bigint := NULL;
    v_deleted integer := 0;
    v_max_seq bigint := NULL;
    v_max_at timestamptz := NULL;
    v_has_more boolean := false;
    v_purged_seq bigint := 0;
   BEGIN
    IF p_shop IS DISTINCT FROM %2$L THEN
     RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN';
    END IF;
    IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 36500
       OR p_batch_limit IS NULL OR p_batch_limit NOT BETWEEN 1 AND 10000
       OR p_now IS NULL THEN
     RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'INVALID_RETENTION';
    END IF;
    v_cutoff := p_now - make_interval(days => p_days);
    IF pg_try_advisory_xact_lock(814522, %4$s) THEN
     -- 仅清理严格小于首条未过期事件序号的连续前缀，保证留存后缀无空洞。
     SELECT l.event_seq INTO v_first_unexpired
     FROM %1$I.configuration_change_logs l
     WHERE l.created_at >= v_cutoff
     ORDER BY l.event_seq ASC
     LIMIT 1;

     WITH victims AS (
      SELECT l.event_seq
      FROM %1$I.configuration_change_logs l
      WHERE l.created_at < v_cutoff
        AND (v_first_unexpired IS NULL OR l.event_seq < v_first_unexpired)
      ORDER BY l.event_seq ASC
      LIMIT p_batch_limit
     ), deleted AS (
      DELETE FROM %1$I.configuration_change_logs l
      USING victims v
      WHERE l.event_seq = v.event_seq
      RETURNING l.event_seq, l.created_at
     )
     SELECT count(*)::integer, max(event_seq), max(created_at)
      INTO v_deleted, v_max_seq, v_max_at
     FROM deleted;

     IF v_deleted > 0 AND v_max_seq IS NOT NULL THEN
      UPDATE %1$I.configuration_change_retention_state
      SET purged_through_seq = greatest(purged_through_seq, v_max_seq),
          purged_through_at = greatest(coalesce(purged_through_at, '-infinity'::timestamptz), v_max_at),
          retention_days = p_days,
          updated_at = p_now
      WHERE shop_id = %2$L;
     END IF;
     v_has_more := EXISTS(
      SELECT 1 FROM %1$I.configuration_change_logs l
      WHERE l.created_at < v_cutoff
        AND (v_first_unexpired IS NULL OR l.event_seq < v_first_unexpired)
      LIMIT 1
     );
    END IF;
    SELECT coalesce(purged_through_seq, 0) INTO v_purged_seq
    FROM %1$I.configuration_change_retention_state WHERE shop_id = %2$L;
    RETURN jsonb_build_object(
     'purged_changes', v_deleted,
     'has_more', v_has_more,
     'purged_through_seq', v_purged_seq::text,
     'retention_days', p_days,
     'cutoff', v_cutoff
    );
   END $purge$;
  $functions$, ns, shop, access_ns, lock_id);

  EXECUTE format(
   'REVOKE ALL ON FUNCTION %1$I.actor_is_operator(text,text) FROM PUBLIC, %2$I',
   ns, runtime
  );
  EXECUTE format(
   'REVOKE ALL ON FUNCTION %1$I.upsert_actor_directory(text,text,text,text,text),
    %1$I.list_actor_directory(text,text[]),
    %1$I.record_configuration_changes(text,text,text,uuid,uuid,jsonb),
    %1$I.configuration_change_watermark(text,timestamptz),
    %1$I.query_configuration_changes(text,text,timestamptz,timestamptz,bigint,text,text,text,boolean,text,integer),
    %1$I.purge_expired_configuration_changes(text,integer,integer,timestamptz) FROM PUBLIC',
   ns
  );
  EXECUTE format(
   'GRANT EXECUTE ON FUNCTION %1$I.upsert_actor_directory(text,text,text,text,text),
    %1$I.list_actor_directory(text,text[]),
    %1$I.record_configuration_changes(text,text,text,uuid,uuid,jsonb),
    %1$I.configuration_change_watermark(text,timestamptz),
    %1$I.query_configuration_changes(text,text,timestamptz,timestamptz,bigint,text,text,text,boolean,text,integer),
    %1$I.purge_expired_configuration_changes(text,integer,integer,timestamptz) TO %2$I',
   ns, runtime
  );
 END LOOP;
END $migration$;
COMMIT;
