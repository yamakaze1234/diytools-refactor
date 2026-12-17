"""本地套餐匹配协议、只读预览与持久逐步队列；ERP 调用完全由本机适配器提供。"""
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from collections import Counter
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import threading
import time
import uuid
from operation_lock import OperationLock, OperationBusy, check_operation_path

SHOPS = {'76', '32', '33'}
ACTIVE = {'previewing', 'running', 'recovering', 'stopping'}
RECORD_BINDING_CAPABILITY = 'supportsRecordBindingHold'
MARKER = '【写配置用/不会出货】'
BINDING_CONFLICT = '同店套餐存在其他已知绑定或绑定冲突，请核对关联。'
READS = {'shop_package_links','platform_goods', 'refresh_product', 'find_packages', 'product_info', 'bom', 'search_goods'}
WRITES = {'get_code', 'create_package', 'save_bom', 'set_bom_type', 'link_sku', 'repair_link', 'repair_orders'}


class MatchError(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message
        super().__init__(message)


def require(condition, message, code='INVALID_REQUEST'):
    if not condition:
        raise MatchError(code, message)


def identifier(value, *, zero=False):
    require(isinstance(value, (str, int)) and not isinstance(value, bool), '商品或平台编号必须是精确整数。')
    result = str(value)
    require(bool(re.fullmatch(r'\d{1,24}', result)) and (zero or int(result) > 0), '商品或平台编号无效。')
    return result if zero else str(int(result))


def quantity(value):
    require(type(value) is int and 1 <= value <= 1000000, '配件数量必须为正整数。')
    return value


def bom(items):
    require(isinstance(items, list) and len(items) <= 500, '配件明细格式无效。')
    result = {}
    for item in items:
        require(isinstance(item, dict), '配件明细格式无效。')
        goods, count = identifier(item.get('goodsId')), quantity(item.get('qty'))
        result[goods] = result.get(goods, 0) + count
        require(result[goods] <= 1000000, '合并后的配件数量超出限制。')
    return dict(sorted(result.items(), key=lambda row: int(row[0])))


def validate_extent(response, rows, *, raw=False, detail=False, page=None):
    """检查完整列表或按明确页号读取的单页；只有 BOM 可省略总数。"""
    require(isinstance(response, dict) and isinstance(rows, list) and (not detail or len(rows) <= 500),
            'ERP 返回的明细或列表格式无效。', 'INVALID_RESPONSE')
    code = 'INCOMPLETE_BOM' if detail else 'INCOMPLETE_LIST'
    message = 'ERP 返回的总数、权限或分页状态无法核实。'
    flags = {'truncated', 'istruncated', 'partial', 'permissiondenied', 'incomplete', 'ispartial'}
    forward_flags = {'hasmore', 'hasnext', 'hasnextpage', 'more'}
    previous_flags = {'hasprevious', 'haspreviouspage'}
    page_counts = {'pages', 'totalpages', 'pagecount'}
    sizes = {'pagesize', 'limit'}
    continuations = {'next', 'nextpage', 'nextcursor', 'cursor', 'prevcursor', 'previouspage'}
    containers = {'pagination', 'paging', 'page', 'meta', 'pagemeta', 'pageinfo', 'metadata'}
    total = response.get('total')
    legacy_total = detail and ('total' not in response or total == '')

    def integer(value, allow_text=True):
        if allow_text and isinstance(value, str) and re.fullmatch(r'[0-9]{1,12}', value):
            return int(value)
        return value if type(value) is int else None

    if detail and raw and isinstance(total, str) and re.fullmatch(r'[+]?[0-9]{1,12}', total.strip()):
        total = int(total.strip())
    total = integer(total, raw)
    page_index, page_size = page if page is not None else (0, None)
    offset = page_index * page_size if page_size is not None else 0
    more = False
    page_count = 1
    if page_size is None:
        require(legacy_total or total == len(rows), message, code)
    else:
        # 单页长度、累计终点和元数据都须和请求页号一致，不能靠当前行数重造总数。
        require(total is not None and (page_index == 0 or offset < total)
                and len(rows) == min(page_size, total - offset), message, code)
        more = offset + len(rows) < total
        page_count = max(1, (total + page_size - 1) // page_size)
    page_numbers = {'pageindex':page_index, 'offset':offset, 'pagenum':page_index+1, 'pageno':page_index+1}

    def check(fields, nested=False):
        require(not nested or bool(fields), message, code)
        for field, value in fields.items():
            key = field.replace('_','').replace('-','').lower()
            if key in ('result', 'success', 'complete', 'allstatuses'):
                valid = value is True
            elif key in flags:
                valid = value is False
            elif key in forward_flags:
                valid = value is more
            elif key in previous_flags:
                valid = value is (page_index > 0)
            elif key == 'total':
                valid = not nested or (not legacy_total and integer(value, raw) == total)
            elif key in containers:
                if isinstance(value, dict):
                    require(not legacy_total, message, code)
                    check(value, nested=True)
                    continue
                valid = key == 'page' and not legacy_total and (value is None or value == '')
            elif key in page_numbers:
                valid = not legacy_total and integer(value) == page_numbers[key]
            elif key in page_counts:
                count = integer(value)
                valid = not legacy_total and (count == page_count or count == total == 0)
            elif key in sizes:
                size = integer(value)
                valid = not legacy_total and size is not None and (
                    size == page_size if page_size is not None else size >= max(len(rows), 1))
            elif key in continuations:
                valid = not legacy_total and (value is None or value == '')
            else:
                # 未识别的分页容器成员或分页状态不能证明查询已读完。
                valid = not nested and not any(mark in key for mark in
                    ('pag', 'cursor', 'offset', 'limit', 'truncat', 'partial', 'permission', 'hasmore',
                     'hasnext', 'continuation', 'nexttoken', 'totalcount', 'hasprev'))
            require(valid, message, code)

    check(response)
    return rows


def blank_part(part):
    # 零值仍交给编号校验。只有空值或纯空白才视为占位。
    return part.get('special') is not True and all(
        part.get(key) is None or not str(part[key]).strip() for key in ('goodsId', 'name', 'erpName'))


def build_bom(parts, extras):
    require(isinstance(parts, list) and isinstance(extras, list), '实际配件和默认附加必须为数组。')
    require(all(isinstance(part,dict) for part in parts+extras), '配件明细格式无效。')
    # 即使默认附加有出货项目，主机自身也必须至少有一项真实出货配件。
    actual = [p for p in parts if p.get('special') is not True and not blank_part(p)
              and MARKER not in str(p.get('erpName') or p.get('name') or '')]
    require(actual, '排除特殊件、非出货件和空行后没有实际出货配件。')
    return bom(actual + [p for p in extras if MARKER not in str(p.get('erpName') or p.get('name') or '')])


def difference(expected, actual):
    return [{'goodsId':key, 'before':actual.get(key, 0), 'after':expected.get(key, 0)}
            for key in sorted(set(expected) | set(actual), key=int) if expected.get(key, 0) != actual.get(key, 0)]


def decide(expected, linked, candidates, rematch=False):
    """纯判定不写 ERP；同名异料在取得完整反查前保持阻断。"""
    if linked:
        old = linked['bom']
        if old == expected and linked['isPackage'] is True:
            return {'action':'already', 'goodsId':linked['goodsId'], 'originalBom':old, 'diff':[]}
        if rematch and linked['isPackage'] is True:
            return {'action':'update', 'goodsId':linked['goodsId'], 'originalBom':old, 'diff':difference(expected, old)}
        return {'action':'conflict', 'reason':'已关联商品的 BOM 与目标不同；普通匹配不会覆盖。' if not rematch else '已关联商品不是套餐，不能更新。', 'originalBom':old, 'diff':difference(expected, old)}
    if len(candidates) > 1:
        return {'action':'conflict', 'reason':'存在多个同名套餐，请人工核对。', 'diff':[]}
    if candidates:
        candidate = candidates[0]
        if candidate['isPackage'] is True and candidate['bom'] == expected:
            return {'action':'reuse', 'goodsId':candidate['goodsId'], 'originalBom':candidate['bom'], 'diff':[]}
        return {'action':'conflict', 'reason':'同名商品不是套餐或 BOM 不一致，请人工核对。', 'originalBom':candidate['bom'], 'diff':difference(expected, candidate['bom'])}
    return {'action':'create', 'originalBom':{}, 'diff':difference(expected, {})}


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def unresolved(item):
    # 任何已发出的写步骤在验收前都保持保护；多次核验或读取失败均不能降级成可重试。
    return item['state']!='verified' and bool(item.get('pendingStep') or item.get('steps') or item['state']=='needs_review')


def conflict(reason):
    # 异常行留在同一份快照和未完成清单中，不参与后续写入。
    return {'action':'conflict', 'state':'conflict', 'reason':reason, 'diff':[]}


class ShopBindingEvidence:
    """同一批内保留已观察到的绑定，冲突一直有效。"""
    def __init__(self):
        self.by_sku = {}
        self.by_goods = {}
        self.planned_links = {}
        self.conflicted_skus = set()
        self.conflicted_goods = set()

    def observe(self, shop, spu, sku, goods):
        key = (shop, sku)
        binding = (spu, goods)
        previous = self.by_sku.setdefault(key, binding)
        if previous != binding:
            # 只有本批已落盘的原目标绑定可从未绑定变为已绑定。
            if previous == (spu, None) and self.planned_links.get(key) == binding:
                self.by_sku[key] = binding
            else:
                self.conflicted_skus.add(key)
                self.conflicted_goods.update((shop, gid) for gid in (previous[1], goods) if gid is not None)
        if goods is not None:
            package = (shop, goods)
            owner = (spu, sku)
            first_owner = self.by_goods.setdefault(package, owner)
            if first_owner != owner:
                self.conflicted_goods.add(package)
                self.conflicted_skus.update(((shop, first_owner[1]), (shop, sku)))

    def allows(self, item, goods):
        shop, spu, sku = (item[key] for key in ('shopId','spu','sku'))
        package = (shop, goods)
        return (package not in self.conflicted_goods and (shop, sku) not in self.conflicted_skus
                and self.by_goods.get(package, (spu, sku)) == (spu, sku))

    def conflicted(self, item):
        # 候选套餐可能已在其他 SKU 上；只有真正发生矛盾的绑定才需要中断其他行。
        return ((item['shopId'], item.get('goodsId')) in self.conflicted_goods
                or (item['shopId'], item['sku']) in self.conflicted_skus)


class MatchingService:
    def __init__(self, gateway, root, owner, clock=time.time):
        self.gateway, self.root, self.owner, self.clock = gateway, Path(root), owner, clock
        self.mutex, self.thread, self.stop = threading.RLock(), None, threading.Event()
        self.job = None
        self.bindings = ShopBindingEvidence()
        self.record_blocks_path = None
        self.saved_record_blocks = None
        self.record_blocks_failed = False
        self.throttled = threading.Event()
        self.preview_cache = {}
        self.cache_lock = threading.Lock()
        # 只读查询和初始化只访问进程内状态。历史回执由宿主统一按期限回收。

    def clear(self):
        with self.mutex:
            if self.active():
                return self.cancel()
            self.job = None
            return {'job': None}

    def _save(self):
        # pendingStep 和完整冻结快照必须先 fsync，再发送唯一一次写请求。
        self._write_json(self.root / ('job-' + self.job['id'] + '.json'), self.job)

    @staticmethod
    def _write_json(target, value):
        temporary = target.with_suffix('.tmp')
        # 临时文件与最终回执均须独立核验，避免覆盖链接指向的其他文件。
        check_operation_path(target)
        check_operation_path(temporary)
        with temporary.open('x', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        check_operation_path(temporary)
        check_operation_path(target)
        os.replace(temporary, target)

    def _record_blocks(self):
        return dict(goodsIds=sorted(goods for _,goods in self.bindings.conflicted_goods),
                    skus=sorted(sku for _,sku in self.bindings.conflicted_skus))

    def _load_record_blocks(self):
        self.record_blocks_path = None
        self.saved_record_blocks = dict(goodsIds=[], skus=[])
        self.record_blocks_failed = False
        record_id = self.job.get('recordId')
        if record_id is None:
            return
        shop = self.job['items'][0]['shopId']
        # 同一台机器上的同店原记录共用保护，无论窗口重开还是 ERP 账号重连。
        self.record_blocks_path = self.root / ('record-binding-' + digest([shop,record_id]) + '.json')
        check_operation_path(self.record_blocks_path)
        try:
            with self.record_blocks_path.open(encoding='utf-8') as stream:
                value = json.load(stream)
        except FileNotFoundError:
            self._persist_record_blocks()
            return
        require(isinstance(value,dict) and set(value)=={'goodsIds','skus'}
                and all(isinstance(values,list) for values in value.values()),
                '本机原记录阻断信息无效。', 'RECEIPT_INVALID')
        goods_ids = {identifier(goods) for goods in value['goodsIds']}
        skus = {identifier(sku, zero=True) for sku in value['skus']}
        self.saved_record_blocks = dict(goodsIds=sorted(goods_ids), skus=sorted(skus))
        self.bindings.conflicted_goods.update((shop, goods) for goods in goods_ids)
        self.bindings.conflicted_skus.update((shop, sku) for sku in skus)
        self._persist_record_blocks()

    def _persist_record_blocks(self):
        if self.record_blocks_path is None:
            return
        # 只在原记录新增证据时落盘，正常的大页列表无需反复序列化。
        for key in self.bindings.conflicted_goods:
            owner = self.bindings.by_goods.get(key)
            if owner is not None:
                self.bindings.conflicted_skus.add((key[0], owner[1]))
        current = self._record_blocks()
        if current != self.saved_record_blocks:
            try:
                self._write_json(self.record_blocks_path, current)
            except OSError:
                self.record_blocks_failed = True
                raise MatchError('RECEIPT_INVALID','本机原记录阻断无法落盘，已停止写入。') from None
            self.saved_record_blocks = current
            self.record_blocks_failed = False

    def status(self, offset=0, limit=50, detail=None, action_filter='all'):
        with self.mutex:
            require(type(offset) is int and offset>=0 and type(limit) is int and 1<=limit<=50,'回执分页无效。')
            job = copy.deepcopy({key:value for key,value in self.job.items() if key!='items'}) if self.job else None
            if job:
                items=self.job['items']
                job['verifiedCount'] = sum(row['state']=='verified' for row in items)
                job['finished'] = sum(bool(row.get('action')) for row in items) if job['phase'] in {'previewing','preview'} else job['verifiedCount']
                if job.get('direct'):
                    job['finished'] = sum(row['state'] in ('verified','skipped','conflict') for row in items)
                job['total'] = len(items)
                job['active'] = job['phase'] in ACTIVE
                # 始终给出全批编号，界面即使停在第二页或只看异常也能核对冻结范围。
                job['conflictIds']=[row['configId'] for row in items if row.get('action')=='conflict']
                # 旧组件会忽略陌生的执行参数，桌面端须先确认能按冻结动作排除新建和复用。
                job['supportsUpdateOnly']=True
                job['matchingProtocol']=2
                job['supportsShopMatching']=True
                job[RECORD_BINDING_CAPABILITY]=True
                if job.get('recordId') is not None:
                    job['bindingBlocks']=self._record_blocks()
                # 仅配套适配器支持订单修复，旧组件不能宣称已经修复。
                if getattr(self.gateway,'supports_order_repair',False):
                    job['alreadyIds']=[row['configId'] for row in items if row.get('action')=='already']
                    job['orderRepairCount']=sum(row.get('orderRepair')=='confirmed' for row in items)
                job['hasConflicts']=bool(job['conflictIds'])
                job['unfinishedIds']=[row['configId'] for row in items if row['state']!='verified']
                job['offset']=offset;job['limit']=limit
                # 筛选在全批回执上执行，维持原排序后再分页。
                require(action_filter in ('all','unbound','already','create','reuse','update','updateBind','conflict'), '回执筛选无效。')
                job['actionCounts'] = dict(Counter(row['action'] for row in items if row.get('action')))
                filtered = items if action_filter == 'all' else [row for row in items if row.get('action') == action_filter]
                job['filteredTotal'] = len(filtered)
                visible=[row for row in items if row['configId']==detail] if detail else filtered[offset:offset+limit]
                job['items']=[]
                for row in visible:
                    item={key:copy.deepcopy(value) for key,value in row.items() if key not in {'snapshot','steps','originalBom','pendingStep','bindingHold'}}
                    for key in ['name','platformName','reason']:
                        if key in item:item[key]=str(item[key])[:200]
                    item['pendingStep']={'operation':row['pendingStep']['operation']} if row.get('pendingStep') else None
                    item['expectedTotal']=len(item['expected']);item['diffTotal']=len(item.get('diff',[]))
                    if not detail:
                        item['expected']=dict(list(item['expected'].items())[:40]);item['diff']=item.get('diff',[])[:40]
                        if 'componentNames' in item:
                            item['componentNames'] = {gid:item['componentNames'][gid] for gid in item['expected'] if gid in item['componentNames']}
                    else:item['originalBom']=copy.deepcopy(row.get('originalBom',{}))
                    job['items'].append(item)
            return {'job':job}

    def active(self):
        with self.mutex:
            return bool(self.job and self.job['phase'] in ACTIVE)

    def cancel(self):
        self.stop.set()
        return self.status()

    def _read(self, operation, **payload):
        # 同一预览共享相同查询和失败结果。写前、写后、核验绝不复用预览缓存。
        if not self.job or self.job['phase']!='previewing' or operation not in ('product_info','bom','shop_package_links','find_packages'):
            return self._request_read(operation,**payload)
        key=(operation,tuple(sorted(payload.items())))
        with self.cache_lock:
            first=key not in self.preview_cache
            future=self.preview_cache.setdefault(key,Future())
        if first:
            try:
                future.set_result(self._request_read(operation,**payload))
            except Exception as error:
                future.set_exception(error)
        return future.result()

    def _request_read(self, operation, **payload):
        require(operation in READS, '不支持的只读操作。')
        # 限流后停止本批排队请求，避免多个线程各自重试。
        require(not self.throttled.is_set(), 'ERP 返回 405 或限流，已停发，请稍后人工重新预览。','ERP_THROTTLED')
        try:
            from session import silence_sdk
            with silence_sdk():
                return self.gateway.read(operation, payload, timeout=120 if operation=='refresh_product' else 20)
        except Exception as error:
            self._check_limit(error)
            stage = {'refresh_product':'平台商品刷新', 'product_info':'配件信息核验', 'platform_goods':'平台 SKU 查询',
                     'shop_package_links':'同店全状态套餐反查','find_packages':'同名套餐查询', 'bom':'套餐明细查询', 'search_goods':'配件搜索'}[operation]
            # 只透出固定诊断，不转发网关原文。预览、执行前和回读共用此路径。
            if operation == 'bom' and getattr(error, 'reason', None) == 'bom_incomplete':
                raise MatchError('INCOMPLETE_BOM', '套餐明细总数无效或存在分页，无法确认完整性。') from None
            category = getattr(error, 'category', None)
            if isinstance(error, (ConnectionError,TimeoutError)):
                category='连接超时或中断'
            elif getattr(error, 'status', None) in (401,403) or isinstance(error,PermissionError):
                category='登录失效'
            elif category not in ('登录失效','返回结构异常','数据校验失败'):
                category='返回结构异常' if isinstance(error,(KeyError,TypeError)) else '数据校验失败'
            raise MatchError('ERP_READ_FAILED', f'{stage}失败（{category}）。') from None

    def _check_limit(self, error):
        if getattr(error,'status',None) in (405,429) or getattr(getattr(error,'response',None),'status_code',None) in (405,429) or getattr(error,'code',None)=='ERP_THROTTLED':
            self.throttled.set()
            raise MatchError('ERP_THROTTLED','ERP 返回 405 或限流，已停发，请稍后人工核验。') from None

    def _rows(self, response):
        require(isinstance(response, dict), 'ERP 返回列表无效。', 'INVALID_RESPONSE')
        return validate_extent(response, response.get('rows'))

    def _platform_goods(self, shop, **criteria):
        response = self._read('platform_goods', shopId=shop, **criteria)
        rows = self._rows(response)
        require(response.get('shopId') == shop and response.get('complete') is True
                and response.get('allStatuses') is True and response.get('bindingRowsPreserved') is True,
                '平台商品未确认当前店铺、全部状态、完整分页或原始绑定记录。', 'IDENTITY_CONFLICT')
        seen = set()
        duplicate = False
        wrong_scope = False
        for row in rows:
            require(isinstance(row, dict) and str(row.get('shopId')) == shop
                    and type(row.get('onSale')) is bool and 'goodsId' in row
                    and type(row['goodsId']) is not bool,
                    '平台商品的店铺、身份、状态或绑定字段不完整。', 'IDENTITY_CONFLICT')
            sku = identifier(row.get('sku'), zero=True)
            spu = identifier(row.get('spu'), zero=True)
            goods = row['goodsId']
            gid = identifier(goods) if goods not in (None, '', 0, '0') else None
            with self.mutex:
                self.bindings.observe(shop, spu, sku, gid)
                self._persist_record_blocks()
            duplicate |= sku in seen
            wrong_scope |= any(str(row.get(key)) != value for key, value in criteria.items())
            seen.add(sku)
        require(not duplicate and not wrong_scope, '平台 SKU 重复或与查询身份不符。', 'IDENTITY_CONFLICT')
        return rows

    def _platform_rows(self, shop, spu):
        return self._platform_goods(shop, spu=spu)

    def _identity(self, item, platform_rows=None):
        if platform_rows is None:
            platform_rows = self._platform_rows(item['shopId'], item['spu'])
        exact = [row for row in platform_rows if str(row['sku']) == item['sku']]
        require(len(exact) == 1, '平台 SKU 缺失或重复，无法唯一定位。', 'IDENTITY_CONFLICT')
        # 预览和写前都要求同店 SPU 与精确 SKU 查询一致。
        sku_rows = self._platform_goods(item['shopId'], sku=item['sku'])
        require(len(sku_rows) == 1 and str(sku_rows[0]['spu']) == item['spu'],
                '同店平台 SKU 存在歧义或 SPU 已变化。', 'IDENTITY_CONFLICT')
        require(sku_rows[0]['goodsId'] == exact[0]['goodsId'] and sku_rows[0]['onSale'] == exact[0]['onSale'],
                '平台关联或上架状态读取不一致。', 'IDENTITY_CONFLICT')
        require(exact[0]['onSale'] is True, '平台 SKU 已失效或未上架。', 'SKU_UNAVAILABLE')
        return exact[0]

    def _guard_batch_bindings(self):
        with self.mutex:
            require(not self.record_blocks_failed, '本机原记录阻断无法落盘，已停止写入。', 'RECEIPT_INVALID')
            require(not any(self.bindings.conflicted(row) for row in self.job['items']
                            if row['state'] != 'skipped'),
                    BINDING_CONFLICT, 'BINDING_CONFLICT')

    def _keep_binding_holds(self):
        # 跨项发现共用时，即便该项刚才已经回读成功，也须保留疑点。
        applied = False
        for row in self.job['items']:
            if row['state'] == 'skipped' or (self.job.get('direct') and row['state']=='conflict') or not self.bindings.conflicted(row):
                continue
            if row.get('steps') or row.get('pendingStep'):
                row.update(state='needs_review', reason=BINDING_CONFLICT, bindingHold=True, blockCode='BINDING_CONFLICT')
            else:
                row.update(state='not_run', reason=BINDING_CONFLICT, blockCode='BINDING_CONFLICT')
            applied = True
        return applied

    def _read_product_info(self, goods):
        return self._read('product_info', goodsId=goods)

    def _read_product_bom(self, goods):
        return self._read('bom', goodsId=goods)

    def _product(self, goods):
        info = self._read('product_info', goodsId=goods)
        require(isinstance(info, dict) and str(info.get('goodsId'))==goods and type(info.get('isPackage')) is bool, 'ERP 商品类型无法核验。', 'INVALID_RESPONSE')
        response = self._read('bom', goodsId=goods)
        return self._checked_product(goods, info, response)

    def _checked_product(self, goods, info, response):
        require(isinstance(info, dict) and str(info.get('goodsId'))==goods and type(info.get('isPackage')) is bool, 'ERP 商品类型无法核验。', 'INVALID_RESPONSE')
        require(isinstance(response, dict), 'ERP 套餐明细无效。', 'INVALID_RESPONSE')
        validate_extent(response, response.get('items'), detail=True)
        actual = bom(response.get('items'))
        # 空明细的单品仅用于冲突判定；不会走直绑单品写入流程。
        if not actual and not info['isPackage']:
            actual = {goods:1}
        return {**info, 'bom':actual}

    def _verify_shop_links(self, item, product, *, linked):
        shop, goods, code = item['shopId'], product['goodsId'], product.get('code')
        require(shop in SHOPS and isinstance(code, str) and code.strip(), '缺少同店反查所需的店铺或商品编码。')
        result = self._read('shop_package_links', shopId=shop, goodsId=goods, code=code)
        rows = self._rows(result)
        require(result.get('shopId') == shop and result.get('goodsId') == goods and result.get('code') == code
                and result.get('complete') is True and result.get('allStatuses') is True,
                '反查未确认当前店铺、套餐及全部状态。', 'IDENTITY_CONFLICT')
        with self.mutex:
            for row in rows:
                require(isinstance(row, dict) and row.get('shopId') == shop and row.get('goodsId') == goods
                        and isinstance(row.get('status'), str) and row['status'].strip(),
                        '同店反查返回的店铺、套餐或状态不符。', 'IDENTITY_CONFLICT')
                self.bindings.observe(shop, identifier(row.get('spu'), zero=True),
                                      identifier(row.get('sku'), zero=True), goods)
                self._persist_record_blocks()
            if linked:
                matches = (len(rows) == 1 and rows[0].get('spu') == item['spu']
                           and rows[0].get('sku') == item['sku'] and rows[0].get('status') == '上架')
                if not matches:
                    self.bindings.conflicted_goods.add((shop, goods))
            else:
                matches = not rows and (shop, goods) not in self.bindings.by_goods
                if not matches and self.record_blocks_path is not None:
                    self.bindings.conflicted_goods.add((shop, goods))
                    self.bindings.conflicted_skus.add((shop, item['sku']))
            self._persist_record_blocks()
            require(matches and self.bindings.allows(item, goods), BINDING_CONFLICT, 'BINDING_CONFLICT')

    def _inspect(self, item, platform_rows=None):
        remote = self._identity(item, platform_rows)
        goods = remote.get('goodsId')
        linked = self._product(identifier(goods)) if goods not in (None,'',0,'0') else None
        candidates = []
        # 未绑定不检索候选，防止补件走到复用或创建路径。
        if not linked and self.job.get('actualAppend'):
            return conflict('未绑定原套餐。')
        if not linked:
            names = {item['packageName'], item['sku'] + '-AUTO'}
            # 组件升级前的适配器只支持按全名搜索，保留老契约以免误建重复套餐。
            if getattr(self.gateway, 'sku_package_search', False):
                rows = self._rows(self._read('find_packages', sku=item['sku']))
            else:
                rows = [row for name in sorted(names) for row in self._rows(self._read('find_packages', name=name))]
            seen = {}
            for candidate in rows:
                require(isinstance(candidate,dict) and isinstance(candidate.get('name'),str) and candidate['name'].strip(),
                        '同名查询返回不完整，禁止新建。')
                name = candidate.get('name')
                if name not in names:
                    continue
                gid = identifier(candidate.get('goodsId'))
                if gid in seen:
                    require(seen[gid] == name, '同一套餐编号返回了不同名称。', 'INVALID_RESPONSE')
                    continue
                seen[gid] = name
            # 多个不同编号只需阻断，不再逐个查询无关明细。
            if len(seen)>1:
                return conflict('存在多个同名商品，请人工核对。')
            for gid,name in seen.items():
                product = self._product(gid)
                require(product.get('name') == name, '候选套餐名称已变化，请重新预览。', 'PREVIEW_STALE')
                candidates.append(product)
        decision = decide(item['expected'], linked, candidates, self.job['mode']=='rematch')
        product = linked or (candidates[0] if len(candidates)==1 else None)
        if product:
            decision['code'] = product.get('code')
            decision['productName'] = product.get('name')
            if not linked and product['isPackage'] and product['bom'] != item['expected']:
                decision.update(action='updateBind', goodsId=product['goodsId'])
                decision.pop('reason', None)
            if decision['action'] in ('already', 'update', 'updateBind', 'reuse'):
                self._verify_shop_links(item, product, linked=linked is not None)
        return {**decision,
                'platformName':str(remote.get('name') or ''), 'nameChanged':str(remote.get('name') or '')!=item['name']}

    def _launch(self, phase, function, new_job=None):
        require(not self.active(), '同一时间只能运行一批 ERP 任务。', 'ERP_OPERATION_BUSY')
        gate = OperationLock(self.root)
        try:
            gate.__enter__()
        except OperationBusy as error:
            raise MatchError('ERP_OPERATION_BUSY', str(error)) from None
        try:
            # 记录端预分配编号用于丢回执恢复，持锁核对，禁止重放覆盖原回执。
            if new_job is not None and new_job.get('direct') and (self.root / ('job-' + new_job['id'] + '.json')).exists():
                raise FileExistsError()
            if new_job is not None:
                self.job = new_job
                self.bindings = ShopBindingEvidence()
            # 每次拿到操作锁都重读原记录，防止另一会话在预览与执行之间新增阻断。
            self._load_record_blocks()
            self.stop.clear()
            self.throttled.clear()
            self.job['phase'] = phase
            self.job['message'] = ''
            self._save()
        except FileExistsError:
            gate.__exit__(None,None,None)
            if self.job is new_job:
                self.job['phase']='failed'
            raise MatchError('RECEIPT_INVALID','任务编号或回执文件已存在，请核验原任务。') from None
        except Exception:
            gate.__exit__(None,None,None)
            if self.job:
                self.job['phase']='failed'
            raise MatchError('RECEIPT_INVALID','本机回执未能持久化，尚未发送 ERP 写入。') from None
        def run():
            message = ''
            try:
                final_phase = function()
            except Exception as error:
                with self.mutex:
                    binding_conflict = phase != 'previewing' and self._keep_binding_holds()
                    unknown = any(unresolved(row) for row in self.job['items'])
                    verified = any(row['state']=='verified' for row in self.job['items'])
                final_phase = 'needs_review' if unknown else 'partial' if binding_conflict and verified else 'failed'
                message = '写入结果未确认，已停止本批剩余写入，可只读核验。' if unknown else (error.message if isinstance(error, MatchError) else '本机匹配任务未完成，请重新预览。')
                if any((row.get('pendingStep') or {}).get('operation')=='repair_orders' for row in self.job['items']):
                    message='订单修复回执未确认，已停止剩余写入。请核对 ERP 订单，套餐核验不能代替订单确认。'
            if self.throttled.is_set():
                message='ERP 返回 405 或限流，已停发，请稍后人工核验。'
                if final_phase!='needs_review':
                    final_phase='failed'
            # 发布终态、回执落盘和解锁对轮询原子可见，收到终态便可立即清空或重新预览。
            with self.mutex:
                try:
                    if self.stop.is_set() and phase == 'previewing':
                        # 取消与读取报错同时返回时，预览未写入 ERP，可以直接结束。
                        final_phase, message = 'stopped', ''
                    self.preview_cache.clear()
                    self.job['phase'] = final_phase
                    if final_phase == 'needs_review':
                        for row in self.job['items']:
                            if row['state'] == 'running' and unresolved(row):
                                row['state'] = 'needs_review'
                    self.job['message'] = message
                    self._save()
                except OSError:
                    self.job['phase'] = 'needs_review' if any(unresolved(row) for row in self.job['items']) else 'failed'
                    self.job['message'] = '本机回执处理失败，请检查本机目录后重试。'
                finally:
                    gate.__exit__(None,None,None)
        self.thread = threading.Thread(target=run, name='erp-matching', daemon=True)
        self.thread.start()
        return self.status()

    def preview(self, payload):
        return self._start(payload, direct=False)

    def direct(self, payload):
        # 仅勾选页新协议能新建，记录入口与旧客户端保持原范围。
        create = payload.get('allowCreate') is True
        require(('allowCreate' not in payload or create and 'recordId' not in payload and 'jobId' in payload)
                and payload.get('updateOnly') is (not create), '直接匹配范围无效。')
        require(set(payload) <= {'items','mode','matchingProtocol','updateOnly','allowCreate','retryJobId','recordId','jobId'}
                and payload.get('matchingProtocol') == 2 and payload.get('mode') == 'rematch', '直接匹配协议无效。')
        if 'jobId' in payload:
            require(isinstance(payload['jobId'], str) and re.fullmatch(r'[0-9a-f]{32}', payload['jobId']),
                    '直接匹配任务编号无效。')
        return self._start(payload, direct=True)

    def _start(self, payload, *, direct):
        with self.mutex:
            require(not self.active(), '请先完成当前任务。', 'ERP_OPERATION_BUSY')
            # 后台预览不能覆盖人工待确认、回执未知或其他账号的任务。
            guard = payload.get('actualAppend')
            if guard is not None:
                require(isinstance(guard,dict) and set(guard)=={'goodsId','qty'} and
                        identifier(guard['goodsId'])==guard['goodsId'] and quantity(guard['qty'])==guard['qty']
                        and not direct and 'recordId' not in payload and payload.get('mode')=='rematch', '实际补件范围无效。')
                if self.job:
                    require(self.job['phase'] not in {'needs_review','preview'} or
                            (self.job['phase']=='preview' and self.job.get('actualAppend') and self.job['owner']==self.owner),
                            '请先核对当前 ERP 任务。','ERP_OPERATION_BUSY')
            record_id = payload.get('recordId')
            require('recordId' not in payload or isinstance(record_id, str) and
                    re.fullmatch(r'[A-Za-z0-9_-]{1,128}', record_id), '原批量记录编号无效。')
            snapshots = payload.get('items')
            require(isinstance(snapshots,list) and 1<=len(snapshots)<=500, '请选择 1–500 套已保存配置。')
            require(payload.get('mode','rematch') in {'normal','rematch'}, '匹配模式无效。')
            items, config_ids = [], set()
            for snap in snapshots:
                require(isinstance(snap,dict) and snap.get('saved') is True, '存在未保存的本地草稿，请先保存到服务端。', 'UNSAVED_DRAFT')
                require(set(snap)<={'configId','localShopId','shopId','spu','sku','name','saved','savedVersion','actualParts','extras','validationIssue'},'匹配快照包含不支持的字段。')
                require(isinstance(snap.get('configId'),str) and 1<=len(snap['configId'])<=200 and isinstance(snap.get('name'),str) and len(snap['name'])<=2000,'配置名称或身份无效。')
                require(snap['configId'] not in config_ids, '同一配置在本批中重复。', 'IDENTITY_CONFLICT')
                config_ids.add(snap['configId'])
                # 本地已确认不合规的配置仅携带定位信息，绝不把空 BOM 送进预览或执行。
                shop = identifier(snap.get('shopId'))
                require(shop in SHOPS, 'ERP 店铺只能选择已确认的 76 / 32 / 33。')
                if 'validationIssue' in snap:
                    require(isinstance(snap['validationIssue'],str) and 0<len(snap['validationIssue'])<=200, '配置校验说明无效。')
                    items.append({**{key:str(snap.get(key,''))[:200] for key in ('configId','name','shopId','spu','sku')},
                                  'shopId':shop, 'expected':{}, **conflict(snap['validationIssue'])})
                    continue
                spu, sku = identifier(snap.get('spu'),zero=True), identifier(snap.get('sku'),zero=True)
                try:
                    expected = build_bom(snap.get('actualParts'),snap.get('extras',[]))
                except MatchError as error:
                    items.append({'configId':snap['configId'],'name':snap['name'],'shopId':shop,'spu':spu,'sku':sku,
                                  'expected':{}, **conflict(error.message)})
                    continue
                items.append({'configId':str(snap.get('configId','')), 'name':str(snap.get('name','')), 'shopId':shop,'spu':spu,'sku':sku,
                              'snapshot':copy.deepcopy(snap), 'packageName':shop+'-'+sku+'-AUTO', 'expected':expected,'state':'pending','pendingStep':None,'steps':[]})
            require(len({row['shopId'] for row in items}) == 1, '每次任务只允许处理一个 ERP 店铺。', 'IDENTITY_CONFLICT')
            # 同店重复 SKU 的所有行都阻断，不能因为另一行先被排除就选中剩下的一行。
            identities = Counter((row['shopId'],row['sku']) for row in items)
            for row in items:
                if row['state']=='pending' and identities[row['shopId'],row['sku']]>1:
                    row.update(conflict('多套配置使用同一店铺 SKU，请先修正。'))
            require(sum(len(row['expected']) for row in items)<=10000, '本批配件明细超过允许范围。')
            new_job = {'format':1,'id':uuid.uuid4().hex,'owner':self.owner,'mode':payload.get('mode','rematch'),'phase':'idle','createdAt':self.clock(),'expiresAt':self.clock()+1800,'items':items,'message':''}
            if guard is not None:
                new_job['actualAppend']=copy.deepcopy(guard)
            if record_id is not None:
                new_job['recordId'] = record_id
            if direct:
                require(not self.job or self.job['phase'] != 'needs_review', '请先核验未确认的写入。')
                if 'retryJobId' in payload:
                    prior = self.job
                    require(prior and prior.get('direct') and not prior.get('actualAppend') and prior['id'] == payload['retryJobId']
                            and prior.get('allowCreate', False) is payload.get('allowCreate', False)
                            and prior.get('recordId') == record_id and prior['owner'] == self.owner and prior['phase'] in ('partial','failed','stopped'),
                            '重试任务或账号已变化。')
                    remaining = {row['configId']:(row['shopId'],row['spu'],row['sku']) for row in prior['items']
                                 if row['state'] != 'verified' and not unresolved(row)}
                    require(all(remaining.get(row['configId']) == (row['shopId'],row['spu'],row['sku'])
                                for row in items), '重试范围或绑定身份已变化。')
                new_job.update(direct=True, updateOnly=payload['updateOnly'], allowCreate=payload.get('allowCreate', False), id=payload.get('jobId', new_job['id']))
                return self._launch('running', self._direct_batch, new_job)
            return self._launch('previewing', self._preview_batch, new_job)

    def _component_name(self, gid):
        info = self._read('product_info', goodsId=gid)
        require(isinstance(info, dict) and str(info.get('goodsId')) == gid and isinstance(info.get('name'), str) and info['name'].strip(),
                '配件信息核验失败（数据校验失败）。', 'INVALID_RESPONSE')
        return info['name']

    def _resolve_parts(self, item, components):
        # 直接匹配与预览使用同一套非出货标记、附加件及数量校验。
        resolved = []
        for key in ('actualParts', 'extras'):
            parts = []
            for part in item['snapshot'].get(key, []):
                # 与初次 BOM 校验使用同一规则，预览解析不查询空槽位。
                if key == 'actualParts' and blank_part(part):
                    continue
                if part.get('special') is True or MARKER in str(part.get('erpName') or part.get('name') or ''):
                    parts.append(part)
                else:
                    gid = identifier(part.get('goodsId'))
                    parts.append({**part, 'erpName':components[gid].result()})
            resolved.append(parts)
        expected = build_bom(*resolved)
        names = {identifier(part['goodsId']):part['erpName'][:200] for parts in resolved for part in parts
                 if part.get('special') is not True and part.get('erpName') and MARKER not in part['erpName'] and str(part.get('goodsId')) in expected}
        return expected, names

    def _preview_item(self, item, components, platform):
        expected, names = self._resolve_parts(item, components)
        decision = self._inspect({**item, 'expected':expected}, platform.result())
        return {**decision, 'expected':expected, 'componentNames':names}

    def _pending_creations(self):
        # 操作锁内只扫描一次，重启或清空面板后仍不能重复发送结果未知的创建。
        pending = set()
        for path in self.root.glob('job-*.json'):
            check_operation_path(path)
            receipt = json.loads(path.read_text(encoding='utf-8'))
            for row in receipt['items']:
                if row.get('action') == 'create' and unresolved(row) and (
                        (row.get('pendingStep') or {}).get('operation') == 'create_package' or row.get('goodsId')):
                    pending.add((row['shopId'], row['sku']))
        return pending

    def _direct_batch(self):
        pending_creations = None
        # 只在单次任务内保留配件和 SPU 首读。依次处理每套，所有读线程退出当前阶段后才写。
        components, platforms = {}, {}
        ceiling = 3 if getattr(self.gateway, 'concurrent_reads', False) is True else 1
        width, healthy = min(2, ceiling), 0
        with ThreadPoolExecutor(max_workers=ceiling, thread_name_prefix='erp-direct') as pool:
            def reads(calls, *, committed=False):
                nonlocal width, healthy
                results = []
                while calls:
                    if self.throttled.is_set() or (self.stop.is_set() and not committed):
                        raise MatchError('STOPPED', '已停止发送请求。')
                    started = time.monotonic()
                    wave, calls = calls[:width], calls[width:]
                    futures = [pool.submit(fn, *args) for fn, *args in wave]
                    # 整波等齐，失败结果也留给相同配件，限流不重试。
                    errors = [future.exception() for future in futures]
                    results.extend(futures)
                    if any(errors) or time.monotonic() - started > 1.5:
                        width, healthy = min(2, ceiling), 0
                    else:
                        healthy += len(wave)
                        if healthy >= 6:
                            width = ceiling
                return results

            def load_group(shop, spu):
                # 刷新平台商品可能触发远端同步，不能放入只读池。
                result = self._read('refresh_product', shopId=shop, spu=spu)
                require(isinstance(result, dict) and result.get('complete') is True, '平台商品刷新失败。')
                if self.stop.is_set():
                    raise MatchError('STOPPED', '已停止发送请求。')
                return self._platform_rows(shop, spu)

            def inspect(item, rows, *, committed=False):
                # 精确 SKU 每次都回查，必须仍与原 SPU 中的店铺、上架状态、绑定一致。
                exact = [row for row in rows if str(row['sku']) == item['sku']]
                require(len(exact) == 1, '平台 SKU 缺失或重复。', 'IDENTITY_CONFLICT')
                goods = exact[0]['goodsId']
                calls = [(self._identity, item, rows)]
                if goods not in (None, '', 0, '0'):
                    gid = identifier(goods)
                    calls.extend([(self._read_product_info, gid), (self._read_product_bom, gid)])
                values = [future.result() for future in reads(calls, committed=committed)]
                if len(values) == 1:
                    return None
                require(self.bindings.allows(item, gid), BINDING_CONFLICT, 'BINDING_CONFLICT')
                return self._checked_product(gid, values[1], values[2])

            for item in self.job['items']:
                if self.stop.is_set() or self.throttled.is_set():
                    return 'stopped'
                if item['state'] != 'pending':
                    continue
                try:
                    require(not self.bindings.conflicted(item), BINDING_CONFLICT, 'BINDING_CONFLICT')
                    missing = [gid for gid in item['expected'] if gid not in components]
                    components.update(zip(missing, reads([(self._component_name, gid) for gid in missing])))
                    expected, names = self._resolve_parts(item, components)
                    key = item['shopId'], item['spu']
                    if key not in platforms:
                        if self.stop.is_set():
                            return 'stopped'
                        try:
                            platforms[key] = load_group(*key)
                        except MatchError as error:
                            platforms[key] = error
                    rows = platforms[key]
                    if isinstance(rows, MatchError):
                        raise rows
                    product = inspect(item, rows)
                    # 核对冻结的套餐和明细，禁止沿用换号或改绑后的新状态。
                    if self.job.get('actualAppend'):
                        require(product is not None and product['isPackage'] and expected == item['expected']
                                and product['goodsId'] == item['goodsId'] and product['bom'] == item['originalBom']
                                and product.get('code') == item['code'] and product.get('name') == item['productName'],
                                '预览后绑定、套餐身份或 BOM 已变化。', 'PREVIEW_STALE')
                        self._verify_shop_links(item, product, linked=True)
                    with self.mutex:
                        item.update(expected=expected, componentNames=names)
                    if product is None and self.job.get('allowCreate'):
                        # 复用和改料再绑定仍需预览确认。查询失败、缺失与真未绑定分开处理。
                        if pending_creations is None:
                            pending_creations = self._pending_creations()
                        require((item['shopId'], item['sku']) not in pending_creations,
                                '该 SKU 有未确认的创建回执，请人工核验。')
                        decision = self._inspect(item)
                        require(decision['action']=='create' and not self.bindings.conflicted(item),
                                decision.get('reason') or '绑定变化或存在同名套餐，请只读预览核对。')
                        item.update(decision)
                    elif product is None:
                        item.update(action='unbound', state='skipped', reason='未绑定套餐，仅更新模式已跳过。')
                        continue
                    else:
                        item.update(decide(expected, product, [], rematch=True),
                                    productName=product.get('name'), code=product.get('code'))
                        if item['action'] != 'update':
                            item['state'] = 'verified' if item['action'] == 'already' else 'conflict'
                            continue
                        # 两次读取之间机器人可能改绑或改料，禁止把新状态当作本次基线。
                        current = inspect(item, rows)
                        require(all(current.get(k) == product.get(k) for k in ('goodsId','isPackage','code','name','bom')),
                                '写入前套餐身份或 BOM 已变化，已跳过。', 'PREVIEW_STALE')
                except MatchError as error:
                    if self.stop.is_set() or self.throttled.is_set():
                        return 'stopped'
                    if self.record_blocks_failed:
                        raise
                    with self.mutex:
                        item.update(conflict(error.message))
                        if self.bindings.conflicted(item) or error.code == 'BINDING_CONFLICT':
                            item['blockCode'] = 'BINDING_CONFLICT'
                    continue

                if self.stop.is_set() or self.throttled.is_set():
                    return 'stopped'
                item['state'] = 'running'
                if item['action']=='create':
                    self._apply_package(item)
                    with self.mutex:
                        item['state'] = 'verified'
                        self._save()
                    continue
                self._write(item, 'save_bom', goodsId=item['goodsId'],
                            items=[{'goodsId':gid, 'qty':qty} for gid,qty in expected.items()])
                # 已提交后，普通取消也要等本套回读。任何不明确结果交给只读核验，不自动补写。
                saved = inspect(item, rows, committed=True)
                if self.job.get('actualAppend'):
                    self._verify_shop_links(item, saved, linked=True)
                require(saved['bom'] == expected and all(saved.get(k) == product.get(k)
                        for k in ('goodsId','isPackage','code','name')), '写后套餐身份或明细不符。', 'VERIFY_FAILED')
                with self.mutex:
                    item['state'] = 'verified'
                    self._save()
        return 'done' if all(row['state']=='verified' for row in self.job['items']) else 'partial'

    def _preview_batch(self):
        for row in self.job['items']:
            if row['state']=='pending' and self.bindings.conflicted(row):
                row.update(conflict(BINDING_CONFLICT), blockCode='BINDING_CONFLICT')
        items = [row for row in self.job['items'] if row['state']=='pending']
        groups = list(dict.fromkeys((item['shopId'], item['spu']) for item in items))
        # 刷新会触发 ERP 拉取平台商品，始终串行且在查询前完成。
        failed_groups = {}
        for shop, spu in groups:
            if self.stop.is_set() or self.throttled.is_set():
                return 'stopped'
            try:
                result = self._read('refresh_product', shopId=shop, spu=spu)
                require(isinstance(result, dict) and result.get('complete') is True, '平台商品刷新失败（数据校验失败）。')
            except MatchError as error:
                failed_groups[shop,spu] = error
        if failed_groups:
            # 同一 SPU 的配置共享刷新结果，其他 SPU 仍可完成只读巡检。
            with self.mutex:
                for item in items:
                    error = failed_groups.get((item['shopId'],item['spu']))
                    if error:
                        item.update(conflict(error.message))
            groups = [key for key in groups if key not in failed_groups]
            if not groups:
                raise next(iter(failed_groups.values()))
            items = [row for row in items if row['state']=='pending']
        # 旧组件未声明并发安全时继续串行读取。
        workers = 6 if getattr(self.gateway, 'concurrent_reads', False) else 1
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix='erp-preview') as pool:
            def submit(function, *args):
                # 取消后不启动排队中的任何 ERP 读取。
                def run():
                    if not self.stop.is_set() and not self.throttled.is_set():
                        return function(*args)
                return pool.submit(run)
            parts = dict.fromkeys(gid for item in items for gid in item['expected'])
            components = {gid:submit(self._component_name, gid) for gid in parts}
            platforms = {key:submit(self._platform_rows, *key) for key in groups}
            futures = {submit(self._preview_item, item, components, platforms[(item['shopId'], item['spu'])]):item for item in items}
            for future in as_completed(futures):
                if self.stop.is_set():
                    break
                item = futures[future]
                try:
                    result = future.result()
                    if result is None:
                        continue
                    result['state'] = 'conflict' if result['action']=='conflict' else 'previewed'
                except MatchError as error:
                    result = conflict(error.message)
                    if error.code == 'BINDING_CONFLICT':
                        result['blockCode'] = error.code
                with self.mutex:
                    item.update(result)
        # 预览中间态只用于实时进度；整批结束时一次性冻结快照并持久化。
        with self.mutex:
            if self.stop.is_set():
                return 'stopped'
            # 精确 SKU 或其他 SPU 的矛盾，即使来自本身已失败的行，也须影响相关套餐。
            for row in items:
                if row.get('action') != 'conflict' and not self.bindings.allows(row, row.get('goodsId')):
                    row.update(conflict(BINDING_CONFLICT), blockCode='BINDING_CONFLICT')
            # 同批任务也不能将一个原套餐分配给多个未绑定 SKU。
            bind_actions = {'updateBind', 'reuse'}
            targets = Counter(row.get('goodsId') for row in items if row.get('action') in bind_actions)
            for row in items:
                if row.get('action') in bind_actions and targets[row['goodsId']] > 1:
                    row.update(conflict('同店套餐有多个待绑定 SKU，请核对关联。'))
            # AI 只能为已绑定套餐追加本次目标件，与普通直接匹配共用单店反查规则。
            guard = self.job.get('actualAppend')
            if guard:
                gid, qty = guard['goodsId'], guard['qty']
                for row in items:
                    if row['action'] == 'conflict':
                        continue
                    if row['action'] not in ('update', 'already') or row['expected'].get(gid) != qty or (
                            row['action'] == 'update' and row.get('diff') != [{'goodsId':gid,'before':0,'after':qty}]):
                        row.update(conflict('存在其他 BOM 差异或目标件数量不符。'))
            self.job['expiresAt'] = self.clock() + 1800
            self.job['previewDigest'] = digest({'items':self.job['items'], 'mode':self.job['mode'], 'expiresAt':self.job['expiresAt']})
            return 'preview'

    def _write(self,item,operation,**payload):
        if self.job.get('direct'):
            creating = self.job.get('allowCreate') and item['action']=='create'
            allowed = {'get_code','create_package','save_bom','set_bom_type','link_sku','repair_link'} if creating else {'save_bom'}
            require(operation in allowed and self.bindings.allows(item, item.get('goodsId'))
                    and not self.throttled.is_set(), '直接匹配写入已阻断。')
        else:
            self._guard_batch_bindings()
        require(operation in WRITES,'不支持的 ERP 写操作。')
        with self.mutex:
            item['pendingStep']={'operation':operation,'payload':payload,'at':self.clock()}
            self._save()
            if operation == 'link_sku':
                self.bindings.planned_links[(item['shopId'], item['sku'])] = (item['spu'], item['goodsId'])
        # 此处只能调用一次。任何异常或不明确回执都让 pendingStep 留在磁盘。
        from session import silence_sdk
        with silence_sdk():
            try:
                response=self.gateway.write(operation,payload,timeout=20)
            except Exception as error:
                self._check_limit(error)
                raise
        require(isinstance(response,dict) and response.get('confirmed') is True,'ERP 写入回执尚未确认。','WRITE_UNKNOWN')
        require(set(response)<={'confirmed','goodsId','code'},'ERP 写入回执包含不支持的字段。','WRITE_UNKNOWN')
        if operation=='create_package':identifier(response.get('goodsId'))
        if operation=='get_code':require(isinstance(response.get('code'),str) and response['code'].strip() and len(response['code'])<=200,'ERP 商品编码回执无效。','WRITE_UNKNOWN')
        with self.mutex:
            item['steps'].append({'operation':operation,'result':response})
            item['pendingStep']=None
            if operation=='create_package':item['goodsId']=identifier(response.get('goodsId'))
            self._save()
        return response

    def _verified(self,item):
        remote = self._identity(item)
        goods = remote.get('goodsId')
        if goods in (None, '', 0, '0'):
            return False
        product = self._product(identifier(goods))
        matches = (product['isPackage'] is True and product['bom'] == item['expected']
                   and (not item.get('goodsId') or identifier(goods) == item['goodsId'])
                   and (not item.get('productName') or product.get('name') == item['productName'])
                   and (not item.get('code') or product.get('code') == item['code']))
        if matches and (not self.job.get('direct') or item.get('action')=='create'):
            self._verify_shop_links(item, product, linked=True)
        return matches

    def _apply_package(self, item):
        # 直接新建与预览执行共用逐步落盘、关联和回读，订单操作独立于此流程。
        action = item['action']
        group = item['shopId'], item['spu']
        if action=='create':
            code=self._write(item,'get_code',categoryId=315).get('code')
            require(isinstance(code,str) and code.strip(), 'ERP 商品编码回执无效。','WRITE_UNKNOWN')
            if self.job.get('direct'):
                # 取码期间机器人可能完成绑定或创建同名商品，必须重新判断。
                require(self._inspect(item)['action']=='create' and not self.bindings.conflicted(item),
                        '取码后 SKU 或同名商品已变化。','PREVIEW_STALE')
                item.update(code=code, productName=item['packageName'])
            self._write(item,'create_package',code=code,name=item['packageName'],categoryId=406)
            created=self._product(item['goodsId'])
            require((not self.job.get('direct') or created.get('code')==code) and created.get('name')==item['packageName'] and created['isPackage'] is False and created['bom']=={item['goodsId']:1},'创建套餐的身份或初始内容无法核验。','VERIFY_FAILED')
        if action in {'create','update','updateBind'}:
            self._write(item,'save_bom',goodsId=item['goodsId'],items=[{'goodsId':key,'qty':qty} for key,qty in item['expected'].items()])
        if action=='create':self._write(item,'set_bom_type',goodsId=item['goodsId'],bomType='group')
        if action in {'create','reuse','updateBind'}:
            # 复用在写前已核过身份和明细。改料后必须先验明细，再确认仍未绑定。
            if action!='reuse':
                saved=self._product(item['goodsId'])
                require(saved['isPackage'] and saved['bom']==item['expected'] and
                        saved.get('name')==item.get('productName',item['packageName']) and
                        (not item.get('code') or saved.get('code')==item['code']),
                        '关联前套餐 BOM 或身份已变化。','PREVIEW_STALE')
                platform_rows = self._platform_rows(*group)
                require(self._identity(item, platform_rows).get('goodsId') in (None,'',0,'0'),
                        '关联前 SKU 已被绑定。','PREVIEW_STALE')
                if action == 'updateBind' or self.job.get('direct'):
                    self._verify_shop_links(item, saved, linked=False)
            self._write(item,'link_sku',shopId=item['shopId'],spu=item['spu'],sku=item['sku'],goodsId=item['goodsId'])
            if action=='create':self._write(item,'repair_link',shopId=item['shopId'],sku=item['sku'])
        require(action=='already' or self._verified(item),'平台 SKU 关联或套餐 BOM 回读不一致，请只读核验。','VERIFY_FAILED')

    def execute(self,payload):
        with self.mutex:
            require(self.job and self.job['phase']=='preview' and payload.get('jobId')==self.job['id'] and payload.get('previewDigest')==self.job.get('previewDigest') and self.clock()<self.job['expiresAt'], '预览已过期或摘要不一致，请重新预览。','PREVIEW_EXPIRED')
            require(self.job['owner']==self.owner and payload.get('recordId')==self.job.get('recordId'),
                    'ERP 账号或原批量记录已变化，请重新预览。')
            require(digest({key:self.job[key] for key in ('items','mode','expiresAt')})==self.job['previewDigest'],
                    '冻结目标已变化，请重新预览。','PREVIEW_STALE')
            # 执行范围只取本机已冻结的判定，外部不能用一份自选编号覆盖冲突或注入新配置。
            items = self.job['items']
            blocked = [row for row in items if row['action']=='conflict']
            only=payload.get('repairOnly') is True
            update_only=payload.get('updateOnly') is True
            if self.job.get('actualAppend'):
                # 独立确认后复用直接更新引擎，跳过冲突行，不允许扩大为新建、改绑或订单修复。
                require(set(payload) <= {'jobId','previewDigest','matchingProtocol','actualAppend','confirmRematch',
                                         'updateOnly','skipConflicts'} and payload.get('actualAppend') == self.job['actualAppend']
                        and update_only and payload.get('confirmRematch') is True and payload.get('skipConflicts') is True
                        and any(row['action'] in ('already','update') for row in items), '后台补件只能按预览更新原套餐。')
                def run_actual():
                    with self.mutex:
                        self.job.update(direct=True, updateOnly=True, allowCreate=False)
                        for row in items:
                            row['state'] = 'pending' if row['action'] in ('already','update') else 'skipped'
                    return self._direct_batch()
                return self._launch('running', run_actual)
            require(type(payload.get('updateOnly',False)) is bool,'仅更新原套餐的标记无效。')
            require(not (only and (update_only or payload.get('confirmRematch') is True)), '订单修复必须单独确认。')
            # 旧桌面端可能在重新匹配时附带 repairOrders。重新匹配只操作套餐，不能顺带修复订单。
            require(not only or getattr(self.gateway,'supports_order_repair',False),'请先更新 ERP 匹配组件。')
            require(set(payload) <= {'jobId', 'previewDigest', 'matchingProtocol', 'confirmRematch', 'recordId',
                                      'updateOnly', 'skipConflicts', 'repairOnly', 'repairOrders'},
                    '执行请求包含已停用或未知字段，请重新预览。')
            if only:
                require(any(row['action']=='already' for row in items),'没有已一致的套餐可修复。')
                blocked=[row for row in items if row['action']!='already']
            elif blocked:
                require(payload.get('skipConflicts') is True, '预览存在冲突，请确认跳过异常配置。')
                require(any(row['action'] in {'create','reuse','update','updateBind'} for row in items), '本批没有可执行的匹配。')
            require(only or not any(row['action'] in ('update','updateBind') for row in items) or payload.get('confirmRematch') is True, '重新匹配必须明确确认更新原套餐。')
            if update_only:
                require(self.job['mode']=='rematch' and any(row['action']=='update' for row in items),'没有需要更新的原套餐。')
                # 已一致行仍做只读核验，未绑定的 SKU 既不新建也不复用，留在未完成列表。
                blocked=[row for row in items if row['action'] not in {'update','already'}]
            self.job['updateOnly']=update_only
            def execute():
                with self.mutex:
                    for row in blocked:
                        row['state']='skipped'
                    # 批次中断后，未发送的订单修复也必须保留在未完成清单。
                    for row in items:
                        if row['state']!='skipped' and only:
                            row['orderRepair']='pending'
                names={}
                groups = list(dict.fromkeys((item['shopId'], item['spu']) for item in items
                                           if item['state'] != 'skipped'))
                # 首笔写入前重新核验本批其他已通过预览的同店 SPU，包含本次跳过写入的配置。
                # 每套写入仍单独读取当前 SPU，避免沿用首笔写入时的同组数据。
                verified_groups = dict.fromkeys((item['shopId'], item['spu']) for item in items
                                                if item['action'] != 'conflict')
                for group in verified_groups:
                    if not groups or group == groups[0]:
                        continue
                    if self.stop.is_set():
                        return 'stopped'
                    self._platform_rows(*group)
                self._guard_batch_bindings()
                for item in items:
                    if self.stop.is_set():
                        return 'stopped'
                    if item['state']=='skipped':
                        continue
                    # 写前再读：预览后平台关联、套餐身份或原 BOM 漂移时不发送写入。
                    # 重新解析配件和店铺附加的实时非出货标记，禁止沿用失效目标。
                    resolved=[]
                    for group in ('actualParts','extras'):
                        parts=[]
                        for part in item['snapshot'].get(group,[]):
                            if part.get('special') or blank_part(part) or MARKER in str(part.get('erpName') or part.get('name') or ''):
                                parts.append(part)
                                continue
                            gid=identifier(part.get('goodsId'))
                            if gid not in names:
                                names[gid]=self._component_name(gid)
                            parts.append({**part,'erpName':names[gid]})
                        resolved.append(parts)
                    require(build_bom(*resolved)==item['expected'],'目标出货明细已变化，请重新预览。','PREVIEW_STALE')
                    group = (item['shopId'], item['spu'])
                    platform_rows = self._platform_rows(*group)
                    current = self._inspect(item, platform_rows)
                    self._guard_batch_bindings()
                    require(all(current.get(key)==item.get(key) for key in ['action','goodsId','originalBom','productName','code']), '预览后 ERP 状态已变化，已停止本批，请重新预览。','PREVIEW_STALE')
                    item['state']='running';self._save()
                    self._apply_package(item)
                    if item.get('orderRepair')=='pending':
                        self._write(item,'repair_orders',shopId=item['shopId'],sku=item['sku'])
                        item['orderRepair']='confirmed'
                    with self.mutex:
                        item['state']='verified';self._save()
                    self._guard_batch_bindings()
                return 'partial' if blocked else 'done'
            return self._launch('running',execute)

    def recover(self,payload):
        with self.mutex:
            require(self.job and self.job['phase'] in {'needs_review','failed','stopped','partial'} and payload.get('jobId')==self.job['id'], '没有可核验的回执。')
            require(self.job['owner']==self.owner and payload.get('recordId')==self.job.get('recordId'),
                    '请使用原 ERP 账号和原批量记录核验回执。')
            def recover():
                for item in self.job['items']:
                    if self.stop.is_set():
                        return 'needs_review' if any(unresolved(row) for row in self.job['items']) else 'stopped'
                    # 只读核验不能把被跳过的异常配置误报为匹配成功。
                    if (not item.get('action') or item['action']=='conflict' or item['state'] in ('skipped','verified')
                            or item.get('bindingHold') or self.bindings.conflicted(item)):
                        continue
                    # 未收到创建编号时，其他机器人绑定的相同 BOM 不能证明本次创建成功。
                    if self.job.get('direct') and item['action']=='create' and not item.get('goodsId'):
                        item['state']='needs_review'
                        continue
                    if self._verified(item):
                        # 只读回查只能证明套餐正确。订单接口无明确回执时绝不自动重发。
                        if item.get('orderRepair')=='pending':
                            item['state']='not_run'
                            item['reason']='套餐已核验，订单修复未确认。请先核对订单，再按需重新预览并单独修复。'
                            self._save()
                            continue
                        item['pendingStep']=None;item['state']='verified'
                    elif (item['action'] in ('updateBind','create') and item.get('goodsId')
                          and (item.get('pendingStep') or {}).get('operation')!='link_sku'
                          and not any(step['operation']=='link_sku' for step in item['steps'])
                          and (check:=self._inspect(item)).get('action')=='reuse' and check['goodsId']==item['goodsId']):
                        # 未绑定且同一套餐已是目标明细，重新预览只能走复用，不重发保存。
                        item['state']='not_run'
                        item['pendingStep']=None
                        item['reason']='套餐已改料，尚未绑定。请只重试未完成项并确认复用。'
                    elif unresolved(item):
                        item['state']='needs_review'
                    else:item['state']='not_run'
                    self._save()
                with self.mutex:
                    if self._keep_binding_holds():
                        self._save()
                return 'needs_review' if any(row['state']=='needs_review' for row in self.job['items']) else 'done' if all(row['state']=='verified' for row in self.job['items']) else 'partial'
            return self._launch('recovering',recover)
