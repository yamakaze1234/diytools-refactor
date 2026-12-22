# 管理仅存于内存的 ERP 登录会话与商品只读查询；退出时清除本进程会话，不使其他程序的登录失效。
"""Memory-only ERP session; the only business requests are three read APIs."""

import contextlib
import importlib
import importlib.util
from pathlib import Path
from urllib.parse import urlsplit
import json
import logging
import math
import os
import sys
import threading
from datetime import datetime, timezone

MAX_ROWS = 500
GOODS_PATH = "pages/basgoods/searchBasGoodsList.htm"
READ_PATHS = {
    "pages/net/getNetGoodsList.htm",
    "pages/goods/searchGoodsDetail.htm",
    GOODS_PATH,
}


# 携带可安全返回给界面的错误码与提示，避免透传 SDK 原始异常。
class WorkerError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# 进程级标准流由所有读线程共享，仅首个进入者切换、最后退出者恢复。
_silence_lock = threading.Lock()
_silence_users = 0
_silence_guard = None


@contextlib.contextmanager
def silence_sdk():
    global _silence_users, _silence_guard
    with _silence_lock:
        if _silence_users == 0:
            _silence_guard = _silence_outputs()
            _silence_guard.__enter__()
        _silence_users += 1
    try:
        yield
    finally:
        with _silence_lock:
            _silence_users -= 1
            if _silence_users == 0:
                _silence_guard.__exit__(None, None, None)
                _silence_guard = None


# 临时屏蔽 Python 日志和原生标准输出，避免 SDK 的敏感调试信息混入 JSONL；退出时恢复。
@contextlib.contextmanager
def _silence_outputs():
    """Discard Python/native SDK output and logging, including sensitive errors."""
    previous = logging.root.manager.disable
    saved = []
    with open(os.devnull, "w", encoding="utf-8") as sink:
        try:
            logging.disable(sys.maxsize)
            for stream in (sys.stdout, sys.stderr):
                try:
                    stream.flush()
                    descriptor = stream.fileno()
                    backup = os.dup(descriptor)
                    os.dup2(sink.fileno(), descriptor)
                    saved.append((descriptor, backup))
                except (AttributeError, OSError, ValueError):
                    pass
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                yield
        finally:
            for descriptor, backup in reversed(saved):
                os.dup2(backup, descriptor)
                os.close(backup)
            logging.disable(previous)


# 只关闭本进程 HTTP 客户端并清空内存凭据，不调用会使共享 Cookie 失效的 logout。
def close_client(erp):
    """Never call logout: it invalidates cookies shared with other applications."""
    if erp is None:
        return
    with silence_sdk():
        client = getattr(erp, "client", None)
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
        config = getattr(erp, "config", None)
        if isinstance(config, dict):
            config.clear()
        erp.cookies = ""
        erp.user = ""


# 配置只从宿主固定的本机文件读取；没有配置时状态/SQL 服务仍可使用，网页登录明确拒绝。
def local_erp_config():
    path = os.environ.get("DIYTOOLS_INTEGRATIONS")
    if not path:
        return {}
    try:
        config_path = Path(path)
        if not config_path.exists():
            return {}
        with config_path.open("rb") as stream:
            raw = stream.read(64 * 1024 + 1)
        if len(raw) > 64 * 1024:
            raise ValueError()
        document = json.loads(raw.decode("utf-8"))
        if document.get("version") != 1:
            raise ValueError()
        config = document.get("erp") or {}
        if not isinstance(config, dict):
            raise ValueError()
        domain = config.get("domain")
        if domain:
            parsed = urlsplit(domain)
            if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                    or parsed.query or parsed.fragment or parsed.path not in ("", "/")):
                raise ValueError()
            config = {"domain": domain.rstrip("/") + "/", "adapter_path": Path(os.environ.get("DIYTOOLS_ERP_COMPONENT_DIR") or config_path.parent / "runtime") / "erp-adapter.py"}
        return config
    except Exception:
        raise WorkerError("ERP_CONFIG_INVALID", "本机 ERP 接入配置无效") from None


# 私有适配器仅从本机 data/runtime 加载；公开依赖锁文件和构建不引用公司包。
def load_adapter(config):
    path = config.get("adapter_path")
    if not path or not Path(path).is_file():
        raise WorkerError("PACKAGE_UNAVAILABLE", "请在本机安装 ERP 适配器")
    spec = importlib.util.spec_from_file_location("diytools_local_erp_adapter", path)
    if spec is None or spec.loader is None:
        raise WorkerError("PACKAGE_UNAVAILABLE", "本机 ERP 适配器不可用")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if not callable(getattr(module, "create_client", None)) or not callable(getattr(module, "api_factories", None)):
        raise WorkerError("PACKAGE_UNAVAILABLE", "本机 ERP 适配器接口不完整")
    return module


# 每次连接按本机 HTTPS 地址创建客户端；适配器必须在登录发送前禁用跨来源重定向。
def create_sdk_client(config):
    local = local_erp_config()
    module = load_adapter(local)
    return module.create_client(config, domain=local["domain"])


def sdk_api_factories():
    return load_adapter(local_erp_config()).api_factories()


def _text(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品字段格式无效")
    return value


# 商品 ID 保留字符串或整数的精度；拒绝浮点及布尔值，避免错误匹配长 SKU。
def _identifier(value, *, allow_empty=False):
    if value is None or value == "":
        if allow_empty:
            return ""
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品 ID 无效")
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品 ID 无效")
    result = str(value).strip()
    if not result:
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品 ID 无效")
    return result


# 匹配适配器和无 BOM 单品共用精确查号，绕过仍指向旧地址的 SDK 商品工厂。
def exact_product(client, domain, goods_id, timeout=20, *, optional=False):
    gid = _identifier(goods_id)
    if not gid.isascii() or not gid.isdecimal() or gid.startswith("0"):
        raise WorkerError("INVALID_RESPONSE", "ERP 商品编号无效")
    # 只接受服务端按 id 返回的完整唯一记录。若接口忽略过滤或截断，禁止猜测商品。
    params = {"id": gid, "pageIndex": 0, "pageSize": 2}
    response = client.post(domain.rstrip("/") + "/" + GOODS_PATH, params=params,
                           timeout=timeout, follow_redirects=False)
    if response.status_code in (401, 403) or 300 <= response.status_code < 400:
        raise WorkerError("SESSION_EXPIRED", "ERP 会话已失效，请重新登录")
    if response.status_code in (405,429):
        raise WorkerError("ERP_THROTTLED","ERP 返回 405 或限流，已停止查询。")
    if response.status_code != 200:
        raise WorkerError("QUERY_FAILED", "ERP 商品查询请求失败")
    try:
        value = response.json()
    except ValueError:
        raise WorkerError("INVALID_RESPONSE", "ERP 商品查询未返回有效数据") from None
    if isinstance(value,dict) and (str(value.get('code')) in ('405','429') or
                                   any(k in str(value.get('msg','')) for k in ('频繁','限流','请求过多'))):
        raise WorkerError("ERP_THROTTLED","ERP 返回 405 或限流，已停止查询。")
    if not isinstance(value, dict) or value.get("success") is False or value.get("result") is False:
        raise WorkerError("INVALID_RESPONSE", "ERP 商品查询返回异常")
    if "st" in value and (type(value["st"]) not in (str, int) or value["st"] not in (0, "0")):
        raise WorkerError("QUERY_FAILED", "ERP 拒绝了商品查询")
    rows, total = value.get("data"), value.get("total")
    if type(total) is str and total in ("0", "1"):
        total = int(total)
    if not isinstance(rows, list) or type(total) is not int or total != len(rows) or total > 1:
        raise WorkerError("INVALID_RESPONSE", "ERP 商品查询结果不唯一或不完整")
    # v20261215 商品列表的 code 是总条数，命中时为 1，空集为 0。禁止将错误码当空集。
    if "code" in value and (type(value["code"]) not in (str, int) or str(value["code"]) != str(total)):
        raise WorkerError("QUERY_FAILED", "ERP 商品查询计数不一致")
    if not rows and optional:
        return None
    if not rows or not isinstance(rows[0], dict) or _identifier(rows[0].get("id")) != gid:
        raise WorkerError("INVALID_RESPONSE", "ERP 未返回指定商品")
    row = rows[0]
    if not _text(row.get("c_name")).strip() or row.get("c_bom_type") not in ("part", "group"):
        raise WorkerError("INVALID_RESPONSE", "ERP 商品名称或套餐类型无效")
    return row


# 规范化单条 BOM 配件，数量必须为有限非负数，赠品标记也必须在明确取值内。
def _row(item, default_id):
    if not isinstance(item, dict):
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品明细格式无效")
    quantity = item.get("n", 1)
    try:
        if isinstance(quantity, bool):
            raise ValueError()
        number = float(quantity)
        if not math.isfinite(number) or number < 0:
            raise ValueError()
    except (TypeError, ValueError, OverflowError):
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的商品数量无效") from None
    gift = item.get("b_gift", 0)
    if type(gift) not in (str, int, bool) or gift not in (0, 1, "0", "1", False, True):
        raise WorkerError("INVALID_RESPONSE", "ERP 返回的赠品标记无效")
    return {
        "goods_id": _identifier(item.get("goods_id") or item.get("id") or default_id),
        "quantity": int(number) if number.is_integer() else number,
        "code": _text(item.get("c_sku", "")),
        "name": _text(item.get("c_name", "")),
        "type": _text(item.get("c_type_name", "")),
        "category": _text(item.get("c_sub_category") or item.get("c_sub_category_name", "")),
        "brand": _text(item.get("c_brand", "")),
        "series": _text(item.get("c_series", "")),
        "model": _text(item.get("c_model", "")),
        "spec": _text(item.get("c_spec", "")),
        "is_gift": gift in (1, "1", True),
    }


# 一个常驻 worker 只管理一个 ERP 会话；工厂可注入，使协议测试无需实际网络。
class Session:
    def __init__(self, client_factory=create_sdk_client, api_factories=sdk_api_factories, version=None, config=None, matching_factory=None):
        self._erp = None
        self._client_factory = client_factory
        self._api_factories = api_factories
        self._config = local_erp_config() if config is None else config
        self._domain = self._config.get("domain")
        self.version = version or "external-adapter"
        self._matching = None
        self._matching_factory = matching_factory

    def status(self):
        # 新客户端仅在组件明确支持时，才把本地校验失败行随同正常配置送入预览。
        return {"connected": self._erp is not None, "user": self._erp.user if self._erp is not None else None,
                "domain": self._domain, "package_version": self.version, "supportsSkipConflicts": True, "supportsShopMatching": True,
                "supportsRecordBindingHold": True, "supportsDirectUpdate": True, "supportsDirectCreate": True}

    def disconnect(self):
        if self._matching and self._matching.active():
            raise WorkerError('MATCH_ACTIVE', '后台 ERP 匹配尚未结束，请先确认停止任务，再退出或切换 ERP 账号。')
        old, self._erp = self._erp, None
        if self._matching:self._matching.gateway=None
        close_client(old)
        return self.status()

    def shutdown(self):
        # 桌面退出由宿主二次确认；进程销毁不远端 logout，未完成步骤留待只读核验。
        if self._matching:
            self._matching.cancel()
        close_client(self._erp)
        self._erp = None

    def matching(self, action, payload):
        from matching import MatchingService, MatchError
        try:
            root = os.environ.get('DIYTOOLS_ERP_OPERATIONS')
            if not root:
                if action in {'match_status', 'match_clear'}:
                    return {'job':None}
                raise WorkerError('PACKAGE_UNAVAILABLE', '本机匹配运行目录尚未配置。')
            if not self._matching:
                self._matching = MatchingService(None, root, None)
            service = self._matching
            if action == 'match_status':
                status=service.status(payload.get('offset',0), payload.get('limit',50), action_filter=payload.get('filter','all'))
                # 兼容普通桌面状态合同，只有后台补件探针请求此能力。
                if payload.get('probeReviews') is True:
                    status['supportsReviewQueue']=True
                if payload.get('probeBindings') is True:
                    status['supportsBindingScan']=True
                if payload.get('probeActual') is True:
                    status['supportsActualAppend']=True
                return status
            if action == 'match_detail':
                if not service.job or payload.get('jobId')!=service.job['id']:raise WorkerError('INVALID_REQUEST','回执编号无效。')
                return service.status(detail=payload.get('configId'))
            # 多窗口共享同一 worker，迟到的旧任务请求不能停止或清除刚开始的新快照。
            if action in {'match_clear', 'match_stop'} and 'jobId' in payload and service.job and payload['jobId'] != service.job['id']:
                raise WorkerError('INVALID_REQUEST', '匹配任务已变化，请刷新后重试。')
            if action == 'match_clear':
                return service.clear()
            if action == 'match_stop':
                return service.cancel()
            if self._erp is None:
                raise WorkerError('NOT_CONNECTED', '请先连接 ERP。')
            if service.active():raise WorkerError('ERP_OPERATION_BUSY', '本批 ERP 任务正在运行，请等待当前步骤完成。')
            if service.gateway is None:
                try:
                    with silence_sdk():
                        if self._matching_factory:
                            service.gateway=self._matching_factory(self._erp,domain=self._domain)
                        else:
                            module=load_adapter(local_erp_config())
                            factory=getattr(module,'matching_gateway',None)
                            if not callable(factory):
                                raise WorkerError('PACKAGE_UNAVAILABLE','请安装支持套餐匹配协议的本机 ERP 适配器。')
                            service.gateway=factory(self._erp,domain=self._domain)
                except WorkerError:
                    raise
                except Exception:
                    raise WorkerError('PACKAGE_UNAVAILABLE','本机 ERP 匹配适配器无法加载，请核对可选运行时。') from None
            # 账号和域名仅作为本机回执归属摘要，不保存密码、Cookie 或登录会话。
            from matching import digest
            service.owner = digest([self._domain,self._erp.user])
            # 协议 2 的信封继续兼容；适配器必须明确支持单店反查，防止混装后降级。
            if action in ('match_direct','match_preview','match_execute'):
                if payload.get('matchingProtocol')!=2:
                    raise WorkerError('PACKAGE_UNAVAILABLE','请更新工作台桌面后重新匹配。')
                if (getattr(service.gateway,'matching_protocol',None)!=2
                        or getattr(service.gateway,'supports_shop_matching',False) is not True):
                    raise WorkerError('PACKAGE_UNAVAILABLE','请更新 ERP 匹配组件及适配器。')
            # 旧预览即使带扩展参数也不能进入直接写入。
            if action == 'match_direct':return service.direct(payload)
            if action == 'match_preview':return service.preview(payload)
            if action == 'match_execute':return service.execute(payload)
            if action == 'match_recover':return service.recover(payload)
            if action == 'match_search':
                if service.active():raise WorkerError('ERP_OPERATION_BUSY', 'ERP 匹配正在运行，请稍后搜索。')
                query = payload.get('query')
                if not isinstance(query,str) or not 1<=len(query.strip())<=100:raise WorkerError('INVALID_REQUEST', '请输入配件名称或 GoodID。')
                from operation_lock import OperationLock, OperationBusy
                try:
                    with OperationLock(root):return service._read('search_goods', query=query.strip())
                except OperationBusy as error:raise WorkerError('ERP_OPERATION_BUSY',str(error)) from None
            raise WorkerError('UNKNOWN_ACTION', '不支持的匹配操作。')
        except MatchError as error:
            raise WorkerError(error.code,error.message) from None

    # 先释放旧会话，再验证域名和凭据；失败时不能继续复用上一次账号。
    def connect(self, request):
        self.disconnect()
        if not self._domain:
            raise WorkerError("ERP_NOT_CONFIGURED", "本机尚未配置 ERP 服务")
        if request.get("domain", self._domain) != self._domain:
            raise WorkerError("INVALID_DOMAIN", "ERP 地址与本机配置不一致")
        username = request.get("username", "")
        password = request.get("password", "")
        cookie = request.get("cookie", "")
        if not all(isinstance(value, str) for value in (username, password, cookie)):
            raise WorkerError("INVALID_REQUEST", "登录字段格式无效")
        username, cookie = username.strip(), cookie.strip()
        if cookie.startswith("_wdb="):
            cookie = cookie[5:]
        if any(character in cookie for character in (";", "\r", "\n", "\x00")):
            raise WorkerError("INVALID_REQUEST", "请提供单个 _wdb Cookie 值")
        if bool(username) != bool(password) or not (cookie or (username and password)):
            raise WorkerError("MISSING_CREDENTIALS", "请提供账号密码或有效 Cookie")
        config = {"cookie": cookie, "_username": username, "_password": password}
        erp = None
        try:
            with silence_sdk():
                erp = self._client_factory(config)
                if not isinstance(getattr(erp, "user", None), str) or not erp.user.strip():
                    raise WorkerError("AUTH_FAILED", "ERP 登录失败，请检查账号或 Cookie")
            self._erp = erp
            return self.status()
        except Exception as error:
            close_client(erp)
            config.clear()
            raise self._safe_error(error, connecting=True) from None

    # 仅依据异常类别产生界面提示，不返回可能带密码、Cookie 或服务器信息的原文。
    def _safe_error(self, error, *, connecting=False):
        if isinstance(error, WorkerError):
            return error
        name = type(error).__name__
        if name in {"ConnectError", "ConnectTimeout", "ReadTimeout", "WriteTimeout", "PoolTimeout", "TimeoutException", "NetworkError", "ReadError", "WriteError", "RemoteProtocolError"}:
            return WorkerError("NETWORK_ERROR", "ERP 网络连接失败，请稍后重试")
        if isinstance(error, (ImportError, ModuleNotFoundError)):
            return WorkerError("PACKAGE_UNAVAILABLE", "本机 ERP 适配器不可用")
        if connecting:
            return WorkerError("AUTH_FAILED", "ERP 登录失败，请检查账号或 Cookie")
        if isinstance(error, AssertionError) and "登录" in str(error):
            return WorkerError("SESSION_EXPIRED", "ERP 会话已失效，请重新登录")
        return WorkerError("QUERY_FAILED", "ERP 查询失败，请重新连接后重试")

    # 请求路径必须在固定只读白名单内；校验业务失败标记及分页总数，不能把截断结果当成功。
    def _read(self, api):
        if api.base_url not in READ_PATHS or api.url != self._domain + api.base_url:
            raise WorkerError("INVALID_API", "ERP 查询接口不受支持")
        response = self._erp.client.post(api.url, params=api.params(), timeout=20, follow_redirects=False)
        self._erp._check_res(response)
        payload = response.json()
        if (not isinstance(payload, dict) or "data" not in payload
                or payload.get("success") is False or payload.get("result") is False
                or ("st" in payload and payload["st"] != 0)):
            raise WorkerError("INVALID_RESPONSE", "ERP 返回数据不完整")
        if "code" in payload and payload["code"] not in (0, "0", 200, "200"):
            raise WorkerError("QUERY_FAILED", "ERP 拒绝了商品查询")
        data = payload["data"]
        if not isinstance(data, list) or any(not isinstance(item, dict) for item in data):
            raise WorkerError("INVALID_RESPONSE", "ERP 返回数据格式无效")
        if len(data) > MAX_ROWS:
            raise WorkerError("TOO_MANY_RESULTS", "ERP 查询结果超过 500 条，请缩小范围")
        if api.base_url == "pages/net/getNetGoodsList.htm":
            total = payload.get("total")
            if type(total) is not int or total < 0:
                raise WorkerError("INVALID_RESPONSE", "ERP 返回分页信息无效")
            if total > MAX_ROWS:
                raise WorkerError("TOO_MANY_RESULTS", "ERP 查询结果超过 500 条，请缩小范围")
            if total != len(data):
                raise WorkerError("INCOMPLETE_RESULTS", "ERP 返回的商品列表不完整")
        return data

    # 先精确匹配 SKU 再读取 BOM；多个关联商品视为歧义，无 BOM 时才核验单品信息。
    def query_goods(self, sku):
        if self._erp is None:
            raise WorkerError("NOT_CONNECTED", "请先连接 ERP")
        if not isinstance(sku, str) or not sku.strip() or len(sku) > 256:
            raise WorkerError("INVALID_REQUEST", "请提供有效 SKU 编码")
        sku = sku.strip()
        try:
            with silence_sdk():
                net_factory, detail_factory = self._api_factories()[:2]
                api = net_factory(编码=sku, 维度="SKU")
                api.pageSize = MAX_ROWS
                records = self._read(api)
                exact = []
                for item in records:
                    if "sku_id" not in item:
                        raise WorkerError("INVALID_RESPONSE", "ERP 返回数据缺少 SKU 编码")
                    if _identifier(item["sku_id"]) == sku:
                        exact.append(item)
                ids = {_identifier(item.get("goods_id"), allow_empty=True) for item in exact}
                if len(ids) > 1:
                    raise WorkerError("AMBIGUOUS", "同一 SKU 关联多个 ERP 商品，请在 ERP 核对后重试")
                if ids == {""}:
                    raise WorkerError("NOT_LINKED", "该 SKU 尚未关联 ERP 商品")
                rows = []
                if ids:
                    goods_id = next(iter(ids))
                    details = self._read(detail_factory(goods_id=goods_id))
                    if details:
                        rows = [_row(item, goods_id) for item in details]
                    else:
                        info = exact_product(self._erp.client, self._domain, goods_id)
                        if info["c_bom_type"] == "group":
                            raise WorkerError("INVALID_RESPONSE", "ERP 套餐缺少明细")
                        # 列表的库存数量、关联编号不能当作单品的 BOM 数量和身份。
                        rows = [_row({**info, "goods_id": goods_id, "n": 1, "b_gift": 0}, goods_id)]
                return {"sku": sku, "rows": rows, "queried_at": datetime.now(timezone.utc).isoformat()}
        except Exception as error:
            safe = self._safe_error(error)
            if safe.code in {"NETWORK_ERROR", "SESSION_EXPIRED", "QUERY_FAILED"}:
                self.disconnect()
            raise safe from None

    # 校验协议信封并分派显式支持的动作；未知动作不能穿透到 SDK。
    def handle(self, request):
        if not isinstance(request, dict) or not isinstance(request.get("id"), str) or len(request["id"]) > 256:
            raise WorkerError("INVALID_REQUEST", "请求格式无效")
        if request.get("domain", self._domain) != self._domain:
            if request.get("action") == "connect":
                self.disconnect()
            raise WorkerError("INVALID_DOMAIN", "ERP 地址与本机配置不一致")
        action = request.get("action")
        if action in {'match_status','match_detail','match_direct','match_preview','match_execute','match_recover','match_stop','match_clear','match_search'}:
            payload = request.get('payload', {})
            if not isinstance(payload,dict):raise WorkerError('INVALID_REQUEST', '匹配请求无效。')
            return self.matching(action,payload)
        # 只读 SQL 和成本表也持有同一操作锁；跨 worker 进程仍互斥。
        if action in {'sql_read','sql_read_nas','sql_read_nas_form','sql_cost_file','nas_quotation_file','query_goods','connect','disconnect'} and os.environ.get('DIYTOOLS_ERP_OPERATIONS'):
            from operation_lock import OperationLock, OperationBusy
            try:
                with OperationLock(os.environ['DIYTOOLS_ERP_OPERATIONS']):
                    return self._handle_action(request)
            except OperationBusy as error:
                raise WorkerError('ERP_OPERATION_BUSY', str(error)) from None
        return self._handle_action(request)

    def _handle_action(self,request):
        action = request.get('action')
        if action == "sql_cost_file":
            from cost_file import read_costs
            try:
                return read_costs(request.get("settings", {}))
            except (ValueError, OSError, KeyError) as error:
                raise WorkerError("COST_FILE_ERROR", "成本表读取失败：" + str(error)) from None
        if action == "nas_quotation_file":
            from quotation_file import read_quotations
            try:
                return read_quotations(request["settings"]["path"])
            except (ValueError, OSError, KeyError, TypeError) as error:
                raise WorkerError("QUOTATION_FILE_ERROR", "维护表读取失败：" + str(error)) from None
        if action in {"sql_read", "sql_read_nas", "sql_read_nas_form", "sql_credentials_status", "sql_credentials_load", "sql_credentials_clear"}:
            return self.handle_sql(request)
        if action == "status":
            return self.status()
        if action == "connect":
            return self.connect(request)
        if action == "disconnect":
            return self.disconnect()
        if action == "query_goods":
            return self.query_goods(request.get("sku"))
        raise WorkerError("UNKNOWN_ACTION", "不支持该 ERP 操作")

    # SQL 查询独立于网页登录；两次读取、规范化和输出大小检查都成功后才保存或清除凭据。
    def handle_sql(self, request):
        from sql_service import SqlError, normalize, read_bundle, settings
        import sql_credentials
        try:
            action = request["action"]
            if action == "sql_credentials_load":
                return sql_credentials.load()
            if action == "sql_credentials_status":
                saved = sql_credentials.load()
                return {key: saved[key] for key in ("saved", "settings") if key in saved}
            if action == "sql_credentials_clear":
                return sql_credentials.clear()
            if action == "sql_read_nas":
                # 复用已有凭据时永远不保存、清除或回传密码。
                saved = sql_credentials.load()
                if not saved["saved"]:
                    raise SqlError("尚未保存公司数据库只读连接", "SQL_CREDENTIALS_NOT_SAVED")
                config, password = saved["settings"], saved["password"]
            else:
                config = settings(request.get("settings"))
                password = request.get("password")
                remember = request.get("remember")
                if not isinstance(password, str) or not 0 < len(password) <= 1024 or type(remember) is not bool:
                    raise SqlError("数据库密码或保存选项无效", "INVALID_REQUEST")
            # Both queries and normalization must succeed before any vault mutation.
            with silence_sdk():
                rows = normalize(read_bundle(config, password))
            result = {"rows": rows, "settings": config}
            # Reserve room for the JSONL id/envelope; never save on output rejection.
            if len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8")) > 32 * 1024 * 1024 - 2048:
                raise SqlError("数据库目录超过允许大小，已保留原保存", "OUTPUT_TOO_LARGE")
            if action == "sql_read_nas":
                return {"rows": rows}
            if action == "sql_read_nas_form":
                # NAS 表单只保存用户明确勾选且刚验证成功的连接；临时查询不清除原保存。
                if remember:
                    sql_credentials.save(config, password)
                return {"rows": rows, "settings": config}
            if remember:
                sql_credentials.save(config, password)
            else:
                sql_credentials.clear()
            return result
        except SqlError as error:
            raise WorkerError(error.code, error.message) from None
        except Exception:
            raise WorkerError("SQL_CONNECTION", "数据库只读服务暂不可用，本机原数据未改动") from None
