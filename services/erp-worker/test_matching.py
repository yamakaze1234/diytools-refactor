"""套餐队列离线验收：仅使用内存 ERP，写前直接检查磁盘 pendingStep。"""
import copy
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from session import Session, WorkerError
from matching import MatchingService, MatchError, build_bom, decide
from operation_lock import OperationLock, OperationBusy


# 总数相符也不能覆盖其他证据；这 30 个变体在每种读取阶段单独注入。
PAGING_FAILURES = (
    {'isTruncated':True}, {'hasNextPage':True}, {'totalPages':2}, {'hasNext':True},
    {'nextCursor':'more'}, {'pageIndex':1}, {'pageCount':2}, {'pages':2}, {'offset':1},
    {'pagination':{'hasMore':True}}, {'page':{'pageIndex':1}}, {'meta':{'nextCursor':'more'}},
    {'hasMore':True}, {'permissionDenied':True}, {'partial':True}, {'truncated':True},
    {'complete':False}, {'allStatuses':False}, {'total':2}, {'total':None},
    {'total':' '}, {'total':True}, {'pagination':{}}, {'meta':None},
    {'paginationStatus':'unknown'}, {'pageSize':0}, {'hasMore':'false'}, {'nextPage':2},
    {'result':False}, {'success':False},
)


def snapshot(sku='100', **changes):
    return {'configId':'c'+sku,'name':'配置'+sku,'shopId':'76','spu':'900','sku':sku,'saved':True,
            'actualParts':[{'goodsId':'1','qty':1,'name':'CPU'}], 'extras':[], **changes}


class FakeGateway:
    matching_protocol = 2
    supports_shop_matching = True
    concurrent_reads = True
    sku_package_search = True
    def __init__(self, root, skus=('100',)):
        self.root = Path(root)
        self.platform = [{'shopId':'76','spu':'900','sku':sku,'goodsId':None,'onSale':True,'name':'平台名'+sku} for sku in skus]
        self.products = {'1':{'goodsId':'1','name':'CPU','isPackage':False,'bom':{}}}
        self.calls, self.writes, self.fail, self.pause, self.at_step = [], [], None, None, threading.Event()

    def package(self, goods='90', name='76-100-AUTO', parts=None):
        self.products[goods] = {'goodsId':goods,'name':name,'isPackage':True,'code':'AUTO'+goods,'bom':parts or {'1':1}}

    def read(self, operation, payload, timeout):
        self.calls.append((operation, copy.deepcopy(payload), timeout))
        if operation=='refresh_product':return {'complete':True}
        if operation=='platform_goods':
            rows=[r for r in self.platform if r['shopId']==payload['shopId'] and (r['spu']==payload['spu'] if 'spu' in payload else r['sku']==payload['sku'])]
            return dict(shopId=payload['shopId'],complete=True,allStatuses=True,bindingRowsPreserved=True,
                        rows=copy.deepcopy(rows),total=len(rows))
        if operation=='shop_package_links':
            rows=[{**r,'status':'上架' if r['onSale'] else '下架'} for r in self.platform if r['shopId']==payload['shopId'] and r['goodsId']==payload['goodsId']]
            return {**payload,'rows':rows,'total':len(rows),'complete':True,'allStatuses':True}
        if operation=='find_packages':
            query = payload.get('sku', payload.get('name'))
            rows=[{'goodsId':r['goodsId'],'name':r['name']} for r in self.products.values() if query in r['name']]
            return {'rows':rows,'total':len(rows)}
        product=self.products[payload['goodsId']]
        if operation=='product_info':return {k:v for k,v in product.items() if k!='bom'}
        if operation=='bom':return {'items':[{'goodsId':key,'qty':qty} for key,qty in product['bom'].items()]}
        raise AssertionError(operation)

    def write(self, operation, payload, timeout):
        self.writes.append((operation,copy.deepcopy(payload),timeout))
        receipts=[json.loads(path.read_text(encoding='utf-8')) for path in self.root.glob('job-*.json')]
        assert any(row.get('pendingStep',{}).get('operation')==operation for receipt in receipts for row in receipt['items'] if row.get('pendingStep'))
        if self.pause and operation==self.pause[0]:
            self.at_step.set();self.pause[1].wait(5)
        result={'confirmed':True}
        if operation=='get_code':result['code']='AUTO-TEST'
        if operation=='create_package':
            self.products['91']={'goodsId':'91','name':payload['name'],'code':payload['code'],'isPackage':False,'bom':{}}
            result['goodsId']='91'
        if operation=='save_bom':self.products[payload['goodsId']]['bom']={r['goodsId']:r['qty'] for r in payload['items']}
        if operation=='set_bom_type':self.products[payload['goodsId']]['isPackage']=True
        if operation=='link_sku':
            for row in self.platform:
                if row['shopId']==payload['shopId'] and row['sku']==payload['sku']:row['goodsId']=payload['goodsId']
        if operation==self.fail:raise TimeoutError('mock unknown write')
        return result


class MatchingTests(unittest.TestCase):
    def fixture(self, skus=('100',), clock=time.time):
        temporary=tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        gateway=FakeGateway(temporary.name,skus)
        service=MatchingService(gateway,temporary.name,'test-owner',clock)
        self.addCleanup(lambda:service.thread.join(6) if service.thread else None)
        return service,gateway

    def wait(self, service, phase=None):
        service.thread.join(6);self.assertFalse(service.thread.is_alive())
        job=service.status()['job']
        if phase:self.assertEqual(job['phase'],phase,job)
        return job

    def preview(self, service, items=None, mode='normal'):
        service.preview({'items':items or [snapshot()],'mode':mode})
        return self.wait(service,'preview')

    def execute(self, service, job, rematch=False):
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'confirmRematch':rematch})
        return self.wait(service)

    def test_bom_extent_accepts_only_legacy_empty_string_or_omitted_total(self):
        from matching import validate_extent

        def validate_bom_extent(response, rows, *, raw=False):
            return validate_extent(response, rows, raw=raw, detail=True)
        # 模拟 17 行脱敏明细。按行验总数，不能误用配件数量和。
        rows = [dict(goodsId=str(i), qty=2) for i in range(1, 18)]
        for total in (17, '17', ' 17 ', '+17'):
            validate_bom_extent(dict(total=total), rows, raw=True)
        validate_bom_extent(dict(total=0), [], raw=True)
        validate_bom_extent(dict(items=rows), rows)
        # 兼容旧接口省略字段的原始响应，不为其生成总数。
        validate_bom_extent({}, rows, raw=True)
        validate_bom_extent(dict(total=17, pageIndex=0, pageSize=20, totalPages=1), rows, raw=True)
        validate_bom_extent(dict(total=''), rows, raw=True)
        validate_bom_extent(dict(total='', complete=True), rows)
        for bad in (dict(hasMore=True), dict(pageSize=20), dict(total='', hasMore=True),
                    dict(total='', pageIndex=0), dict(total='', truncated=True), dict(total=None),
                    dict(total='null'), dict(total='17.0'), dict(total=False),
                    dict(total=18), dict(total=16), dict(total=' '), dict(total=17, pageSize=10), dict(total=17.0),
                    dict(total=17, hasMore=True), dict(total=17, partial=True),
                    dict(total=17, truncated=True), dict(total=17, complete=False),
                    dict(total=17, pageIndex=1), dict(total=17, nextCursor='more')):
            with self.subTest(bad=bad), self.assertRaises(MatchError):
                validate_bom_extent(bad, rows, raw=True)
        for total, data in ((True, rows[:1]), (False, []), (0, None), (501, rows * 29 + rows[:8])):
            with self.assertRaises(MatchError):
                validate_bom_extent(dict(total=total), data, raw=True)

    def test_empty_string_bom_total_preserves_binding_and_existing_lines(self):
        # 直接覆盖服务层，确保空字符串在预览、写前及回读三个阶段走相同校验。
        service, gateway = self.fixture()
        old = {str(i): 2 if i == 1 else 1 for i in range(1, 18)}
        gateway.package(parts=old)
        gateway.platform[0]['goodsId'] = '90'
        target = {**old, '18': 1}
        for gid in target:
            gateway.products[gid] = dict(goodsId=gid, name='配件'+gid, isPackage=False, bom={})
        read = gateway.read
        sizes = []

        def legacy(operation, payload, timeout):
            result = read(operation, payload, timeout)
            if operation == 'bom':
                sizes.append(len(result['items']))
                result['total'] = ''
            return result

        gateway.read = legacy
        parts = [dict(goodsId=gid, qty=qty) for gid, qty in target.items()]
        job = self.preview(service, [snapshot(actualParts=parts)], 'rematch')
        self.assertEqual(job['items'][0]['diff'], [dict(goodsId='18', before=0, after=1)])
        self.assertEqual(self.execute(service, job, True)['phase'], 'done')
        self.assertEqual(sizes, [17, 17, 18])
        self.assertEqual([op for op, _, _ in gateway.writes], ['save_bom'])
        self.assertEqual(gateway.products['90']['bom'], target)
        self.assertEqual(gateway.platform[0]['goodsId'], '90')

    def test_three_shops_use_only_their_own_package_links(self):
        for shop in ('76', '32', '33'):
            with self.subTest(shop=shop):
                service, gateway = self.fixture()
                gateway.platform[0].update(shopId=shop, goodsId='90')
                gateway.package(parts={'1':2})
                # 另一店模拟数据不应出现在请求中，也不参与当前店的决定。
                gateway.platform.append({**gateway.platform[0], 'shopId':'32' if shop=='76' else '76'})
                job = self.preview(service, [snapshot(shopId=shop)], 'rematch')
                self.assertEqual(job['actionCounts'], {'update':1})
                self.assertEqual(self.execute(service, job, True)['phase'], 'done')
                self.assertEqual([op for op,_,_ in gateway.writes], ['save_bom'])
                self.assertEqual(gateway.products['90']['bom'], {'1':1})
                self.assertEqual([r['goodsId'] for r in gateway.platform], ['90','90'])
                self.assertEqual([p for op,p,_ in gateway.calls if op=='shop_package_links'],
                                 [dict(shopId=shop, goodsId='90', code='AUTO90')]*3)
                self.assertEqual({p.get('shopId') for op,p,_ in gateway.calls
                                  if op in ('shop_package_links','platform_goods','refresh_product')}, {shop})

    def test_new_offsale_binding_seen_only_by_platform_blocks_update(self):
        for shop in ('76','32','33'):
            for phase in ('preview','execute'):
                with self.subTest(shop=shop, phase=phase):
                    service, gateway = self.fixture()
                    gateway.platform[0].update(shopId=shop, goodsId='90')
                    gateway.package(parts={'1':2})
                    snap = snapshot(shopId=shop)
                    if phase == 'execute':
                        job = self.preview(service, [snap], 'rematch')
                        self.assertEqual(job['actionCounts'], {'update':1})
                    original = gateway.read
                    injections = []

                    def read_once(operation, payload, timeout):
                        result = original(operation, payload, timeout)
                        if operation == 'platform_goods' and 'spu' in payload and not injections:
                            result['rows'].append({**result['rows'][0], 'sku':'101', 'onSale':False})
                            result['total'] += 1
                            injections.append(payload['spu'])
                        return result

                    gateway.read = read_once
                    if phase == 'preview':
                        job = self.preview(service, [snap], 'rematch')
                        self.assertEqual(job['actionCounts'], {'conflict':1})
                        self.assertIn('已知绑定', job['items'][0]['reason'])
                    else:
                        self.assertEqual(self.execute(service, job, True)['phase'], 'failed')
                    self.assertEqual(injections, ['900'])
                    self.assertEqual(gateway.writes, [])

    def test_disagreeing_exact_sku_blocks_both_observed_packages(self):
        service, gateway = self.fixture(('100','101'))
        gateway.platform[0].update(goodsId='90')
        gateway.platform[1].update(spu='901',goodsId='91')
        gateway.package(parts={'1':2})
        gateway.package('91','76-101-AUTO',{'1':2})
        original = gateway.read

        def read(operation, payload, timeout):
            response = original(operation, payload, timeout)
            if operation == 'platform_goods' and payload.get('sku') == '101':
                response['rows'][0]['goodsId'] = '90'
            return response

        gateway.read = read
        job = self.preview(service, [snapshot(),snapshot('101',spu='901')], 'rematch')
        self.assertEqual(job['actionCounts'], {'conflict':2})
        with self.assertRaises(MatchError):
            service.execute(dict(jobId=job['id'],previewDigest=job['previewDigest'],
                                 confirmRematch=True,skipConflicts=True))
        self.assertEqual(gateway.writes, [])

    def test_record_holds_survive_new_service_and_protect_unseen_package_owner(self):
        service, gateway = self.fixture(('100','101'))
        gateway.platform[0].update(goodsId='90')
        gateway.platform[1].update(spu='901',goodsId='91')
        gateway.package(parts={'1':2})
        gateway.package('91','76-101-AUTO',{'1':2})
        samples = [snapshot(),snapshot('101',spu='901')]
        service.preview(dict(items=samples, recordId='original'))
        job = self.wait(service,'preview')
        stale = MatchingService(gateway,service.root,'test-owner')
        stale.preview(dict(items=[samples[1]], recordId='original'))
        stale_preview = self.wait(stale,'preview')
        self.assertEqual(stale_preview['actionCounts'],{'update':1})
        original = gateway.read
        injected = False

        def read(operation, payload, timeout):
            nonlocal injected
            response = original(operation, payload, timeout)
            if operation == 'platform_goods' and payload.get('spu') == '901' and not injected:
                response['rows'].append(dict(response['rows'][0],sku='102',onSale=False))
                response['total'] += 1
                injected = True
            return response

        gateway.read = read
        service.execute(dict(jobId=job['id'],recordId='original',previewDigest=job['previewDigest'],confirmRematch=True))
        aborted = self.wait(service,'failed')
        self.assertEqual(aborted['bindingBlocks'],dict(goodsIds=['91'],skus=['101','102']))
        self.assertEqual(aborted['items'][1]['blockCode'],'BINDING_CONFLICT')
        self.assertEqual(gateway.writes, [])

        gateway.read = original
        stale.execute(dict(jobId=stale_preview['id'],recordId='original',
                           previewDigest=stale_preview['previewDigest'],confirmRematch=True))
        self.assertEqual(self.wait(stale,'failed')['items'][0]['blockCode'],'BINDING_CONFLICT')
        self.assertEqual(gateway.writes, [])

        # 模拟共用回包漏行，以及同一套餐被另一个所选 SKU 报为当前绑定。
        gateway.platform[1].update(sku='103')
        reopened = MatchingService(gateway,service.root,'another-owner')
        reopened.preview(dict(items=[snapshot('103',spu='901')],recordId='original'))
        blocked = self.wait(reopened,'preview')
        self.assertEqual(blocked['actionCounts'],{'conflict':1})
        self.assertEqual(blocked['items'][0]['blockCode'],'BINDING_CONFLICT')
        self.assertEqual(gateway.writes, [])

        # 新记录重新读同店全状态证据，满足唯一条件时可以继续。
        reopened.preview(dict(items=[snapshot('103',spu='901')],recordId='new'))
        new = self.wait(reopened,'preview')
        with self.assertRaises(MatchError):
            reopened.execute(dict(jobId=new['id'],recordId='original',previewDigest=new['previewDigest'],confirmRematch=True))
        reopened.execute(dict(jobId=new['id'],recordId='new',previewDigest=new['previewDigest'],confirmRematch=True))
        self.assertEqual(self.wait(reopened,'done')['items'][0]['state'],'verified')
        self.assertEqual([payload['goodsId'] for op,payload,_ in gateway.writes], ['91'])

    def test_later_readback_with_shared_binding_keeps_already_written_item_in_review(self):
        service, gateway = self.fixture(('100','101'))
        gateway.platform[0].update(goodsId='90')
        gateway.platform[1].update(spu='901',goodsId='91')
        gateway.package(parts={'1':2})
        gateway.package('91','76-101-AUTO',{'1':2})
        job = self.preview(service, [snapshot(),snapshot('101',spu='901')], 'rematch')
        original = gateway.read
        injected = False

        def read(operation, payload, timeout):
            nonlocal injected
            response = original(operation, payload, timeout)
            if operation == 'platform_goods' and payload.get('spu') == '901' and len(gateway.writes)==2 and not injected:
                response['rows'].append(dict(response['rows'][0],sku='102',onSale=False,goodsId='90'))
                response['total'] += 1
                injected = True
            return response

        gateway.read = read
        result = self.execute(service, job, True)
        self.assertTrue(injected)
        self.assertEqual(result['phase'], 'needs_review')
        self.assertEqual([row['state'] for row in result['items']], ['needs_review','verified'])
        service.recover(dict(jobId=job['id']))
        self.assertEqual(self.wait(service,'needs_review')['items'][0]['state'], 'needs_review')
        self.assertEqual([(op,payload['goodsId']) for op,payload,_ in gateway.writes],
                         [('save_bom','90'),('save_bom','91')])

    def test_new_binding_in_other_batch_spu_stops_before_any_write(self):
        service, gateway = self.fixture(('100','101'))
        gateway.platform[0]['goodsId'] = '90'
        gateway.platform[1]['spu'] = '901'
        gateway.package(parts={'1':2})
        job = self.preview(service, [snapshot(), snapshot('101',spu='901')], 'rematch')
        self.assertEqual(job['actionCounts'], {'update':1,'create':1})
        original = gateway.read

        def read(operation, payload, timeout):
            result = original(operation, payload, timeout)
            if operation == 'platform_goods' and payload.get('spu') == '901':
                result['rows'][0].update(goodsId='90', onSale=False)
            return result

        gateway.read = read
        service.execute(dict(jobId=job['id'],previewDigest=job['previewDigest'],
                             confirmRematch=True,updateOnly=True))
        self.assertEqual(self.wait(service)['phase'], 'failed')
        self.assertEqual(gateway.writes, [])

    def test_platform_spu_and_sku_both_reject_paging_and_missing_proof(self):
        for shop in ('76','32','33'):
            for phase in ('preview','execute'):
                for criterion in ('spu','sku'):
                    for invalid in (*PAGING_FAILURES[:12], {'permissionDenied':True}, {'shopId':None},
                                    {'complete':False}, {'allStatuses':False}, {'bindingRowsPreserved':False}):
                        with self.subTest(shop=shop, phase=phase, criterion=criterion, invalid=invalid):
                            service, gateway = self.fixture()
                            gateway.platform[0].update(shopId=shop, goodsId='90')
                            gateway.package(parts={'1':2})
                            snap = snapshot(shopId=shop)
                            if phase == 'execute':
                                job = self.preview(service, [snap], 'rematch')
                                self.assertEqual(job['actionCounts'], {'update':1})
                            original = gateway.read

                            def read(operation, payload, timeout):
                                result = original(operation, payload, timeout)
                                return {**result, **invalid} if operation == 'platform_goods' and criterion in payload else result

                            gateway.read = read
                            if phase == 'preview':
                                self.assertEqual(self.preview(service, [snap], 'rematch')['actionCounts'], {'conflict':1})
                            else:
                                self.assertEqual(self.execute(service, job, True)['phase'], 'failed')
                            self.assertEqual(gateway.writes, [])

    def test_paging_failures_block_bom_and_reverse_before_write(self):
        for operation in ('shop_package_links', 'bom'):
            for phase in ('preview', 'execute'):
                for meta in PAGING_FAILURES:
                    with self.subTest(operation=operation, phase=phase, meta=meta):
                        service, gateway = self.fixture()
                        gateway.platform[0]['goodsId'] = '90'
                        gateway.package(parts={'1':2})
                        original = gateway.read

                        def invalid(op, payload, timeout):
                            response = original(op, payload, timeout)
                            if op == operation and payload.get('goodsId') == '90':
                                return {**response, 'total':1, **meta}
                            return response

                        if phase == 'preview':
                            gateway.read = invalid
                            job = self.preview(service, mode='rematch')
                            self.assertEqual(job['actionCounts'], {'conflict':1})
                        else:
                            job = self.preview(service, mode='rematch')
                            self.assertEqual(job['actionCounts'], {'update':1})
                            gateway.read = invalid
                            self.assertEqual(self.execute(service, job, True)['phase'], 'failed')
                        self.assertEqual(gateway.writes, [])

    def test_same_shop_reverse_identity_and_write_preflight(self):
        for scenario in ('missingShop','wrongShop','wrongRowShop','wrongSpu','wrongSku','wrongGoods',
                         'unavailable','shared','missing','missingTotal','emptyTotal','noProof'):
            for phase in ('preview','execute'):
                with self.subTest(scenario=scenario, phase=phase):
                    service, gateway = self.fixture()
                    gateway.platform[0]['goodsId'] = '90'
                    gateway.package(parts={'1':2})
                    original = gateway.read

                    def invalid(op, payload, timeout):
                        result = original(op, payload, timeout)
                        if op != 'shop_package_links':
                            return result
                        row = result['rows'][0]
                        if scenario == 'missingShop': result.pop('shopId')
                        if scenario == 'wrongShop': result['shopId'] = '32'
                        if scenario == 'wrongRowShop': row['shopId'] = '32'
                        if scenario == 'wrongSpu': row['spu'] = '901'
                        if scenario == 'wrongSku': row['sku'] = '101'
                        if scenario == 'wrongGoods': row['goodsId'] = '91'
                        if scenario == 'unavailable': row['status'] = '暂停销售'
                        if scenario == 'shared':
                            result.update(total=2, rows=[row, {**row,'sku':'101','status':'下架'}])
                        if scenario == 'missing': result.update(total=0, rows=[])
                        if scenario == 'missingTotal': result.pop('total')
                        if scenario == 'emptyTotal': result['total'] = ''
                        if scenario == 'noProof': result.pop('allStatuses')
                        return result

                    if phase == 'preview':
                        gateway.read = invalid
                        self.assertEqual(self.preview(service, mode='rematch')['actionCounts'], {'conflict':1})
                    else:
                        job = self.preview(service, mode='rematch')
                        gateway.read = invalid
                        self.assertEqual(self.execute(service, job, True)['phase'], 'failed')
                    self.assertEqual(gateway.writes, [])

    def test_mixed_shop_task_rejected_before_any_reads(self):
        service, gateway = self.fixture()
        with self.assertRaisesRegex(MatchError, '一个 ERP 店铺'):
            service.preview({'items':[snapshot(), snapshot('101', shopId='32')]})
        self.assertEqual(gateway.calls, [])
        self.assertEqual(gateway.writes, [])

    def test_gateway_incomplete_bom_blocks_preview(self):
        # 已归一化的网关也不能携带截断标志或无效总数继续执行。
        for meta in (dict(total=None), dict(total=2), dict(truncated=True), dict(hasMore=True),
                     dict(total='', partial=True), dict(total='', permissionDenied=True)):
            service, gateway = self.fixture()
            gateway.package(parts={'1': 2})
            gateway.platform[0]['goodsId'] = '90'
            read = gateway.read

            def incomplete(operation, payload, timeout):
                result = read(operation, payload, timeout)
                return {**result, **meta} if operation == 'bom' else result

            gateway.read = incomplete
            job = self.preview(service, mode='rematch')
            self.assertEqual(job['items'][0]['action'], 'conflict')
            self.assertFalse(gateway.writes)

    def test_bom_merge_exclude_extras_and_single(self):
        self.assertEqual(build_bom([{'goodsId':'1','qty':2},{'special':True},{'name':'【写配置用/不会出货】X'}],
                                   [{'goodsId':'1','qty':3},{'goodsId':'2','qty':1}]),{'1':5,'2':1})
        self.assertEqual(build_bom([{'goodsId':'1','qty':1}],[]),{'1':1})
        for parts,extras in [([], [{'goodsId':'1','qty':1}]),([{'special':True}],[]),([{'goodsId':'1','qty':True}],[]),([{'goodsId':'1','qty':0}],[])]:
            with self.assertRaises(MatchError):build_bom(parts,extras)

    def test_blank_actual_slots_are_skipped_but_missing_goods_ids_are_blocked(self):
        blanks = [{'goodsId':'', 'name':'', 'erpName':'', 'qty':1}, {'goodsId':'\t', 'name':'  ', 'qty':1}]
        actual = [{'goodsId':'1', 'name':'CPU', 'qty':1}, *blanks]
        self.assertEqual(build_bom(actual, []), {'1':1})
        with self.assertRaisesRegex(MatchError, '没有实际出货配件'):
            build_bom(blanks, [{'goodsId':'2', 'qty':1}])
        for invalid in [{'name':'风扇'}, {'erpName':'电源'}, {'goodsId':0}]:
            with self.subTest(invalid=invalid), self.assertRaises(MatchError):
                build_bom([*actual, {'goodsId':'', 'qty':1, **invalid}], [])

        # 直接传给 worker 的旧快照也能预览，空行不触发远端商品查询。
        service, gateway = self.fixture()
        job = self.preview(service, [{**snapshot(), 'actualParts':actual}])
        self.assertEqual(job['items'][0]['expected'], {'1':1})
        self.assertEqual(job['items'][0]['action'], 'create')
        self.assertEqual([payload['goodsId'] for op, payload, _ in gateway.calls if op == 'product_info'], ['1'])

    def test_decision_all_branches(self):
        expected={'1':1};matching={'goodsId':'90','isPackage':True,'bom':expected}
        different={**matching,'bom':{'1':2}}
        self.assertEqual(decide(expected,matching,[])['action'],'already')
        self.assertEqual(decide(expected,different,[])['action'],'conflict')
        update=decide(expected,different,[],True)
        self.assertEqual((update['action'],update['goodsId'],update['originalBom']),('update','90',{'1':2}))
        self.assertEqual(decide(expected,None,[matching])['action'],'reuse')
        self.assertEqual(decide(expected,None,[])['action'],'create')
        for candidates in [[matching,matching],[different],[{**matching,'isPackage':False}]]:
            self.assertEqual(decide(expected,None,candidates)['action'],'conflict')
        self.assertEqual(decide(expected,{**different,'isPackage':False},[],True)['action'],'conflict')

    def test_single_item_always_runs_six_package_steps_and_readback(self):
        service,gateway=self.fixture();job=self.preview(service)
        self.assertTrue(job['items'][0]['nameChanged'])
        self.assertFalse(gateway.writes)
        result=self.execute(service,job)
        self.assertEqual(result['phase'],'done');self.assertEqual(result['items'][0]['state'],'verified')
        self.assertEqual([r[0] for r in gateway.writes],['get_code','create_package','save_bom','set_bom_type','link_sku','repair_link'])
        self.assertEqual(gateway.writes[0][1]['categoryId'],315);self.assertEqual(gateway.writes[1][1]['categoryId'],406)
        self.assertEqual(gateway.writes[1][1]['name'],'76-100-AUTO')
        self.assertTrue(all(call[2]==(120 if call[0]=='refresh_product' else 20) for call in gateway.calls))
        self.assertTrue(all(call[2]==20 for call in gateway.writes))
        self.assertEqual(json.loads(next(service.root.glob('job-*.json')).read_text(encoding='utf-8'))['phase'], 'done')
        service.clear()
        self.assertIsNone(service.status()['job'])

    def test_reuse_already_and_rematch_do_not_rebind_or_resave(self):
        for mode in ['reuse','already','update','conflict']:
            with self.subTest(mode=mode):
                service,gateway=self.fixture();gateway.package(name='100-AUTO',parts={'1':2} if mode in {'update','conflict'} else {'1':1})
                if mode!='reuse':gateway.platform[0]['goodsId']='90'
                job=self.preview(service,mode='rematch' if mode=='update' else 'normal')
                self.assertEqual(job['items'][0]['action'],mode)
                if mode=='conflict':
                    with self.assertRaises(MatchError):self.execute(service,job)
                    self.assertFalse(gateway.writes);continue
                result=self.execute(service,job,mode=='update');self.assertEqual(result['phase'],'done')
                self.assertEqual([row[0] for row in gateway.writes],{'reuse':['link_sku'],'already':[],'update':['save_bom']}[mode])

    def test_actual_append_blocks_other_deltas_and_shared_or_unbound_packages(self):
        # 同时覆盖原套餐已一致、未绑定、同店下架共用、其他差异和重复数量。
        skus=('100','101','102','103','104','105','106')
        service,g=self.fixture(skus)
        g.supports_order_repair=True
        g.products['2']={'goodsId':'2','name':'电源线','isPackage':False,'bom':{}}
        for i,parts in enumerate([{'1':1},{'1':1,'2':1},{'1':2},{'1':1},{'1':1,'2':2}]):
            gid=str(90+i)
            g.platform[i]['goodsId']=gid
            g.package(gid,'76-'+skus[i]+'-AUTO',parts)
        g.package('96','76-106-AUTO',{'1':1,'2':1})
        g.platform.append(dict(shopId='76',spu='901',sku='800',goodsId='93',onSale=False))
        before=copy.deepcopy(g.platform)
        guard={'goodsId':'2','qty':1}
        items=[snapshot(sku,actualParts=[{'goodsId':'1','qty':1},{'goodsId':'2','qty':1}]) for sku in skus]
        service.preview({'items':items,'mode':'rematch','actualAppend':guard})
        job=self.wait(service,'preview')
        self.assertEqual(job['actionCounts'],dict(update=1,already=1,conflict=5))
        request=dict(jobId=job['id'],previewDigest=job['previewDigest'],actualAppend=guard,
                     confirmRematch=True,updateOnly=True,skipConflicts=True)
        for extra in [dict(repairOrders=True),dict(confirmShared='x'),dict(updateOnly=False),dict(actualAppend=None)]:
            with self.assertRaises(MatchError):
                service.execute({**request,**extra})
        self.assertFalse(g.writes)
        service.execute(request)
        result=self.wait(service,'partial')
        self.assertEqual(result['verifiedCount'],2)
        self.assertEqual(g.platform,before)
        self.assertEqual([(op,p['goodsId']) for op,p,_ in g.writes],[('save_bom','90')])

    def test_actual_append_rechecks_links_and_preserves_manual_preview(self):
        service,g=self.fixture()
        g.platform[0]['goodsId']='90'
        g.package(parts={'1':1})
        guard={'goodsId':'1','qty':1}
        self.preview(service)
        with self.assertRaises(MatchError):
            service.preview({'mode':'rematch','items':[snapshot()],'actualAppend':guard})
        service.clear()
        g.products['2']={'goodsId':'2','name':'线','isPackage':False,'bom':{}}
        guard={'goodsId':'2','qty':1}
        service.preview({'mode':'rematch','items':[snapshot(actualParts=[{'goodsId':'1','qty':1},guard])],'actualAppend':guard})
        job=self.wait(service,'preview')
        g.package('91', parts={'1':1})
        g.platform[0]['goodsId']='91'
        service.execute(dict(jobId=job['id'],previewDigest=job['previewDigest'],actualAppend=guard,
                             confirmRematch=True,updateOnly=True,skipConflicts=True))
        self.wait(service,'partial')
        self.assertFalse(g.writes)

    def test_update_only_skips_unlinked_and_leaves_orders_untouched(self):
        # 更新、已一致、新建、复用、异常混在同一批，只允许修改原套餐的 BOM。
        skus=('100','101','102','103','104')
        service,gateway=self.fixture(skus)
        gateway.supports_order_repair=True
        gateway.package(parts={'1':2})
        gateway.package('92','76-101-AUTO')
        gateway.package('93','76-103-AUTO')
        gateway.platform[0]['goodsId']='90'
        gateway.platform[1]['goodsId']='92'
        gateway.platform[4]['onSale']=False
        before=copy.deepcopy(gateway.platform)
        job=self.preview(service,[snapshot(sku) for sku in skus],'rematch')
        self.assertTrue(job['supportsUpdateOnly'])
        self.assertEqual(job['actionCounts'],dict(update=1,already=1,create=1,reuse=1,conflict=1))
        request={'jobId':job['id'],'previewDigest':job['previewDigest'],'confirmRematch':True,
                 'skipConflicts':True,'updateOnly':True,'repairOrders':True}
        for changes in ({'repairOnly':True},{'confirmRematch':False},{'skipConflicts':False},{'updateOnly':1}):
            with self.assertRaises(MatchError):service.execute({**request,**changes})
        self.assertFalse(gateway.writes)
        service.execute(request)
        result=self.wait(service,'partial')
        self.assertEqual(result['unfinishedIds'],['c102','c103','c104'])
        self.assertEqual(result['verifiedCount'],2)
        self.assertEqual(result['orderRepairCount'],0)
        self.assertEqual(gateway.platform,before)
        self.assertEqual([(op,p) for op,p,_ in gateway.writes],[('save_bom',{'goodsId':'90','items':[{'goodsId':'1','qty':1}]})])
        self.assertFalse(any(row.get('orderRepair') for row in result['items']))

    def test_legacy_rematch_never_repairs_orders(self):
        # 旧版桌面端新建和复用时会自动带上 repairOrders，重新匹配不能沿用它。
        for reuse in (False,True):
            service,gateway=self.fixture()
            gateway.supports_order_repair=True
            if reuse:gateway.package()
            job=self.preview(service,mode='rematch')
            request={'jobId':job['id'],'previewDigest':job['previewDigest'],'confirmRematch':True,'repairOrders':True}
            with self.assertRaises(MatchError):service.execute({**request,'updateOnly':True})
            self.assertFalse(gateway.writes)
            service.execute(request)
            self.assertEqual(self.wait(service,'done')['orderRepairCount'],0)
            self.assertNotIn('repair_orders',[op for op,*_ in gateway.writes])

    def test_package_matching_never_repairs_orders(self):
        # 旧客户端误带订单修复标记时，普通匹配也不能操作订单。
        for reuse in (True,False):
            service,gateway=self.fixture()
            gateway.supports_order_repair=True
            if reuse:gateway.package()
            job=self.preview(service)
            service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'repairOrders':True})
            self.assertEqual(self.wait(service,'done')['orderRepairCount'],0)
            self.assertFalse(any(op=='repair_orders' for op,*_ in gateway.writes))

    def test_order_only_skips_other_rows_and_never_replays_unknown(self):
        service,gateway=self.fixture(('100','101'))
        gateway.supports_order_repair=True
        gateway.package()
        gateway.platform[0]['goodsId']='90'
        job=self.preview(service,[snapshot(),snapshot('101')])
        self.assertEqual(job['alreadyIds'],['c100'])
        gateway.fail='repair_orders'
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'repairOnly':True})
        self.assertIn('订单修复',self.wait(service,'needs_review')['message'])
        service.recover({'jobId':job['id']})
        result=self.wait(service,'partial')
        self.assertEqual(result['verifiedCount'],0)
        self.assertEqual(result['orderRepairCount'],0)
        self.assertEqual([op for op,*_ in gateway.writes],['repair_orders'])
        self.assertEqual(result['items'][1]['state'],'skipped')

    def test_unknown_write_is_scoped_and_recovery_is_read_only(self):
        service,gateway=self.fixture(('100','101'));gateway.package(parts={'1':2});gateway.platform[0]['goodsId']='90'
        job=self.preview(service,[snapshot(),snapshot('101')],mode='rematch');gateway.fail='save_bom'
        # 第二项为独立套餐，模拟两次保存均超时，核验只读且不重复提交。
        result=self.execute(service,job,True)
        self.assertEqual(result['phase'],'needs_review')
        count=len(gateway.writes)
        self.assertEqual([op for op,*_ in gateway.writes],['save_bom','get_code','create_package','save_bom'])
        self.assertEqual(result['items'][0]['pendingStep']['operation'],'save_bom')
        service.recover({'jobId':job['id']});result=self.wait(service,'needs_review')
        self.assertEqual(result['items'][0]['state'],'verified');self.assertEqual(result['items'][1]['state'],'needs_review')
        self.assertEqual(len(gateway.writes),count)

    def test_duplicate_identity_offsale_and_unsaved_block(self):
        for change in ['duplicate','offsale','shop','spu']:
            service,gateway=self.fixture()
            if change=='duplicate':gateway.platform.append(copy.deepcopy(gateway.platform[0]))
            if change=='offsale':gateway.platform[0]['onSale']=False
            if change=='shop':gateway.platform[0]['shopId']='32'
            if change=='spu':gateway.platform[0]['spu']='901'
            job=self.preview(service);self.assertEqual(job['items'][0]['action'],'conflict');self.assertFalse(gateway.writes)
        for items in [[snapshot(saved=False)],[snapshot(),snapshot()]]:
            service,_=self.fixture()
            with self.assertRaises(MatchError):service.preview({'items':items})

    def test_preview_expiry_and_cross_worker_lock(self):
        service,gateway=self.fixture(clock=lambda:100)
        job=self.preview(service);service.clock=lambda:1901
        with self.assertRaises(MatchError):self.execute(service,job)
        with OperationLock(service.root):
            with self.assertRaises(MatchError) as error:service.preview({'items':[snapshot()]})
            self.assertEqual(error.exception.code,'ERP_OPERATION_BUSY')
            with self.assertRaises(OperationBusy):
                with OperationLock(service.root):pass
        self.assertFalse(gateway.writes)

    def test_skip_conflicts_uses_frozen_full_batch_and_only_retries_skipped_ids(self):
        # 第一页之外的异常也必须保留。筛选不能改变实际执行范围。
        skus = [str(100+i) for i in range(52)]
        service, gateway = self.fixture(skus)
        gateway.package(parts={'1':2})
        gateway.platform[0]['goodsId'] = '90'
        for index, row in enumerate(gateway.platform[1:], 1):
            if index in (1, 51):
                row['onSale'] = False
            else:
                gateway.package('8'+row['sku'], '套餐'+row['sku'])
                row['goodsId'] = '8'+row['sku']
        job = self.preview(service, [snapshot(sku) for sku in skus], 'rematch')
        self.assertEqual(job['conflictIds'], ['c101','c151'])
        self.assertEqual(service.status(action_filter='already')['job']['conflictIds'], job['conflictIds'])
        request = {'jobId':job['id'],'previewDigest':job['previewDigest'],'confirmRematch':True,'skipConflicts':True}
        for patch in ({'skipConflicts':False},{'skipConflicts':1},{'confirmRematch':False},{'previewDigest':'old'},{'jobId':'old'}):
            with self.assertRaises(MatchError):
                service.execute({**request, **patch})
        self.assertFalse(gateway.writes)
        gateway.calls.clear()
        service.execute(request)
        result = self.wait(service, 'partial')
        self.assertEqual((result['id'],result['finished'],result['verifiedCount']), (job['id'],50,50))
        self.assertEqual(result['unfinishedIds'], ['c101','c151'])
        skipped = service.status(action_filter='conflict')['job']['items']
        self.assertTrue(all(row['state']=='skipped' and '未上架' in row['reason'] for row in skipped))
        self.assertEqual([(op,p['goodsId']) for op,p,_ in gateway.writes], [('save_bom','90')])
        self.assertFalse(any(op=='refresh_product' or p.get('sku') in ('101','151') for op,p,_ in gateway.calls))
        with self.assertRaises(MatchError):
            service.execute(request)

    def test_local_issues_duplicate_skus_and_failed_refresh_do_not_block_other_groups(self):
        service, gateway = self.fixture(('100','101','102','103'))
        original = gateway.read
        def read(operation,payload,timeout):
            if operation=='refresh_product' and payload['spu']=='901':
                return {'complete':False}
            return original(operation,payload,timeout)
        gateway.read = read
        problem = {'configId':'bad','name':'本地异常','shopId':'76','sku':'101','spu':'900','saved':True,'validationIssue':'缺少货号'}
        job = self.preview(service,[problem,snapshot('101'),snapshot('102',spu='901'),snapshot('103',actualParts=[]),snapshot()])
        self.assertEqual(job['conflictIds'],['bad','c101','c102','c103'])
        self.assertIn('同一店铺 SKU',job['items'][1]['reason'])
        self.assertIn('刷新失败',job['items'][2]['reason'])
        self.assertIn('实际出货配件',job['items'][3]['reason'])
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'skipConflicts':True})
        result = self.wait(service,'partial')
        self.assertEqual(result['unfinishedIds'],job['conflictIds'])
        self.assertEqual([p['sku'] for op,p,_ in gateway.writes if op=='link_sku'],['100'])
        self.assertEqual(gateway.platform[0]['goodsId'],'91')

    def test_skipping_never_writes_all_conflict_or_replays_unknown_write(self):
        service, gateway = self.fixture(('100','101','102'))
        gateway.platform[0]['onSale']=False
        job = self.preview(service)
        with self.assertRaises(MatchError):
            service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'skipConflicts':True})
        self.assertFalse(gateway.writes)
        gateway.package(parts={'1':2})
        gateway.platform[1]['goodsId']='90'
        gateway.fail='save_bom'
        job = self.preview(service,[snapshot(),snapshot('101'),snapshot('102')],'rematch')
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'skipConflicts':True,'confirmRematch':True})
        result = self.wait(service,'needs_review')
        self.assertEqual(result['items'][1]['pendingStep']['operation'],'save_bom')
        self.assertEqual(result['verifiedCount'],0)
        service.recover({'jobId':job['id']})
        receipt = self.wait(service,'needs_review')
        self.assertEqual(receipt['unfinishedIds'],['c100','c102'])
        self.assertEqual(receipt['items'][0]['state'],'skipped')
        self.assertEqual([op for op,*_ in gateway.writes],['save_bom','get_code','create_package','save_bom'])

    def test_shared_package_with_offsale_sku_cannot_be_updated_indirectly(self):
        # 下架 SKU 在身份校验时已阻断，仍要用平台原始行保护它与另一配置共用的套餐。
        service, gateway = self.fixture(('100','101','102'))
        gateway.package(parts={'1':2})
        gateway.platform[0]['goodsId']=gateway.platform[1]['goodsId']='90'
        gateway.platform[0]['onSale']=False
        job = self.preview(service,[snapshot(),snapshot('101'),snapshot('102')],'rematch')
        self.assertEqual(job['conflictIds'],['c100','c101'])
        self.assertIn('其他已知绑定',job['items'][1]['reason'])
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest'],'skipConflicts':True,'confirmRematch':True})
        self.assertEqual(self.wait(service,'partial')['verifiedCount'],1)
        self.assertEqual(gateway.products['90']['bom'],{'1':2})
        self.assertEqual([p['sku'] for op,p,_ in gateway.writes if op=='link_sku'],['102'])

    def test_background_freezes_snapshot_and_stops_after_current_item(self):
        service,gateway=self.fixture(('100','101'));release=threading.Event();gateway.pause=('get_code',release)
        items=[snapshot(),snapshot('101')];job=self.preview(service,items)
        items[0]['actualParts'][0]['qty']=99
        service.execute({'jobId':job['id'],'previewDigest':job['previewDigest']})
        self.assertTrue(gateway.at_step.wait(2));self.assertTrue(service.status()['job']['active'])
        self.assertEqual(service.status()['job']['items'][0]['expected'],{'1':1})
        self.assertTrue(service.cancel()['job']['active'])
        self.assertTrue(service.clear()['job']['active'])
        release.set();result=self.wait(service,'stopped')
        self.assertEqual(result['unfinishedIds'], ['c101'])
        self.assertIsNone(gateway.platform[1]['goodsId'])
        self.assertEqual(json.loads(next(service.root.glob('job-*.json')).read_text(encoding='utf-8'))['phase'], 'stopped')
        self.assertEqual(result['items'][0]['state'],'verified');self.assertEqual(len(gateway.writes),6)

    def test_repeated_recovery_never_unprotects_confirmed_but_unverified_write(self):
        service,gateway=self.fixture();job=self.preview(service)
        original=gateway.read
        def read(operation,payload,timeout):
            value=original(operation,payload,timeout)
            if operation=='platform_goods' and gateway.writes:
                for row in value['rows']:row['goodsId']=None
            return value
        gateway.read=read
        result=self.execute(service,job);self.assertEqual(result['phase'],'needs_review')
        count=len(gateway.writes)
        for _ in range(3):
            service.recover({'jobId':job['id']});result=self.wait(service,'needs_review')
            self.assertEqual(result['items'][0]['state'],'needs_review')
        gateway.read=lambda *args,**kwargs:(_ for _ in ()).throw(ConnectionError())
        service.recover({'jobId':job['id']});self.wait(service,'needs_review')
        self.assertEqual(len(gateway.writes),count)

    def test_cancel_preview_stops_reads_and_removes_receipts(self):
        service, gateway = self.fixture()
        entered, release = threading.Event(), threading.Event()
        original = gateway.read

        # 暂停在刷新阶段，确认发出取消后不会开始后续配件和 SKU 查询。
        def read(operation, payload, timeout):
            entered.set()
            release.wait(3)
            return original(operation, payload, timeout)

        gateway.read = read
        service.preview({'items': [snapshot()]})
        self.assertTrue(entered.wait(2))
        self.assertTrue(service.cancel()['job']['active'])
        release.set()
        self.wait(service, 'stopped')
        self.assertEqual([row[0] for row in gateway.calls], ['refresh_product'])
        self.assertEqual(json.loads(next(service.root.glob('job-*.json')).read_text(encoding='utf-8'))['phase'], 'stopped')

    def test_status_read_only_without_directory_or_lock(self):
        # 首次状态读取不建目录或锁，也不扫描或删除上个进程的回执。
        service, _ = self.fixture()
        root = service.root / 'absent'
        for exists in (False, True):
            if exists:
                root.mkdir(exist_ok=True)
                for name in ('job-review.json','job-running.json','job-old.tmp'):
                    (root/name).write_bytes(b'unconfirmed')
            with patch.dict(os.environ, {'DIYTOOLS_ERP_OPERATIONS': str(root)}), patch.object(Path, 'unlink') as unlink:
                self.assertEqual(Session(config={}).handle({'id':'first','action':'match_status'}), {'job':None})
                self.assertFalse(unlink.called)
                self.assertEqual(root.exists(), exists)
                self.assertFalse((root/'operation.lock').exists())

    @unittest.skipUnless(os.name=='nt','NTFS 目录联接')
    def test_junction_chain_blocked_for_lock_and_receipts(self):
        import _winapi
        service,_=self.fixture()
        outside=service.root/'sentinel'
        outside.mkdir()
        linked=service.root/'junction'
        _winapi.CreateJunction(str(outside),str(linked))
        for root in (linked,linked/'child'):
            with self.assertRaises(OperationBusy), OperationLock(root):
                self.fail('持有了外部目录的锁')
            copy=MatchingService(None,root,None)
            copy.job={'id':'abc'}
            with self.assertRaises((OSError,OperationBusy)):
                copy._save()
        for leaf in ('operation.lock','job-abc.json','job-abc.tmp'):
            root=service.root/leaf.replace('.','-')
            root.mkdir()
            _winapi.CreateJunction(str(outside),str(root/leaf))
            if leaf=='operation.lock':
                with self.assertRaises(OperationBusy), OperationLock(root):
                    self.fail('持有了不安全的锁')
            else:
                copy=MatchingService(None,root,None)
                copy.job={'id':'abc'}
                with self.assertRaises((OSError,OperationBusy)):
                    copy._save()
                self.assertEqual([f.name for f in root.iterdir()],[leaf])
        self.assertEqual(list(outside.iterdir()),[])

    def test_restart_preserves_matching_receipts(self):
        service, gateway = self.fixture()
        self.preview(service)
        (service.root / 'job-interrupted.json.tmp').write_bytes(b'partial')
        (service.root / 'job-corrupt.json').write_bytes(b'invalid')
        (service.root / 'other.json').write_bytes(b'keep')
        reopened = MatchingService(gateway, service.root, 'test-owner')
        self.assertIsNone(reopened.status()['job'])
        self.assertEqual(len(list(service.root.glob('job-*'))), 3)
        self.assertEqual((service.root/'job-corrupt.json').read_bytes(),b'invalid')
        self.assertEqual((service.root / 'other.json').read_bytes(), b'keep')

    def test_unknown_write_can_clear_replace_or_verify(self):
        for action in ('clear', 'preview', 'recover'):
            with self.subTest(action=action):
                service, gateway = self.fixture()
                gateway.fail = 'repair_link'
                old = self.preview(service)
                self.assertEqual(self.execute(service, old)['phase'], 'needs_review')
                self.assertTrue(list(service.root.glob('job-*.json')))
                if action == 'clear':
                    self.assertIsNone(service.clear()['job'])
                elif action == 'preview':
                    new = self.preview(service)
                    self.assertNotEqual(new['id'], old['id'])
                    self.assertEqual(new['items'][0]['action'], 'already')
                    self.assertEqual({p.name for p in service.root.glob('job-*')}, {'job-' + j['id'] + '.json' for j in (new,old)})
                    continue
                else:
                    service.recover({'jobId': old['id']})
                    self.wait(service, 'done')
                self.assertEqual(json.loads((service.root/('job-'+old['id']+'.json')).read_text(encoding='utf-8'))['phase'], 'done' if action=='recover' else 'needs_review')

    def test_session_clear_without_erp_login(self):
        service, _ = self.fixture()
        self.preview(service)
        session = Session(config={})
        session._matching = service
        with patch.dict(os.environ, {'DIYTOOLS_ERP_OPERATIONS': str(service.root)}):
            for action in ('match_clear', 'match_stop'):
                with self.assertRaises(WorkerError):
                    session.handle({'id':'stale', 'action':action, 'payload':{'jobId':'previous'}})
            self.assertIsNotNone(service.job)
            self.assertFalse(service.stop.is_set())
            self.assertEqual(session.handle({'id':'clear', 'action':'match_clear'}), {'job':None})
        self.assertEqual(json.loads(next(service.root.glob('job-*.json')).read_text(encoding='utf-8'))['phase'], 'preview')

    def test_large_preview_is_paged_and_does_not_return_internal_snapshot(self):
        service,gateway=self.fixture(tuple(str(100+i) for i in range(300)))
        # 大批次状态边界在内存验证，落盘顺序由其它写步骤测试单独验证。
        service._save=lambda:None
        items=[snapshot(str(100+i),name='配置名'*500) for i in range(300)]
        job=self.preview(service,items)
        self.assertEqual((job['total'],len(job['items'])),(300,50))
        self.assertLess(len(json.dumps(job,ensure_ascii=False).encode()),2*1024*1024)
        self.assertNotIn('snapshot',job['items'][0]);self.assertNotIn('steps',job['items'][0])
        self.assertEqual(service.status(250)['job']['items'][0]['configId'],'c350')

    def test_network_reads_do_not_retry_and_live_nonshipping_name_is_excluded(self):
        service,gateway=self.fixture();attempts=[];original=gateway.read
        def read(operation,payload,timeout):
            if operation=='refresh_product':
                attempts.append(timeout)
                if len(attempts)<3:raise ConnectionError()
            return original(operation,payload,timeout)
        gateway.read=read;service.preview({'items':[snapshot()]});self.wait(service,'failed');self.assertEqual(attempts,[120])
        service,gateway=self.fixture();gateway.products['1']['name']='【写配置用/不会出货】占位'
        self.assertEqual(self.preview(service)['items'][0]['action'],'conflict');self.assertFalse(gateway.writes)

    def test_shared_preview_reads_filtered_status_and_two_durable_receipts(self):
        service,gateway=self.fixture(('100','101'))
        gateway.package(parts={'1':2})
        gateway.platform[0]['goodsId']='90'
        saves=[]
        original=service._save
        def save():
            saves.append(service.job['phase'])
            original()
        service._save=save
        service.preview({'items':[snapshot(),snapshot('101')]})
        job=self.wait(service,'preview')
        self.assertEqual(saves,['previewing','preview'])
        counts=job['actionCounts']
        self.assertEqual((job['mode'],counts),('rematch',{'update':1,'create':1}))
        self.assertCountEqual([p for op,p,_ in gateway.calls if op=='platform_goods'],
                              [dict(shopId='76',spu='900'),dict(shopId='76',sku='100'),dict(shopId='76',sku='101')])
        self.assertEqual([p for op,p,_ in gateway.calls if op=='find_packages'],[{'sku':'101'}])
        self.assertEqual([p['goodsId'] for op,p,_ in gateway.calls if op=='product_info'].count('1'),1)
        filtered=service.status(action_filter='create')['job']
        self.assertEqual((filtered['filteredTotal'],filtered['total'],filtered['items'][0]['configId']),(1,2,'c101'))
        self.assertEqual(job['items'][0]['componentNames'],{'1':'CPU'})
        with self.assertRaises(MatchError):self.execute(service,job)
        self.assertEqual(gateway.writes,[])

    def test_concurrent_component_reads_with_safe_errors_and_snapshot_order(self):
        service,gateway=self.fixture(('100','101'))
        # 屏障确保两个不同配件实际同时读取；一行失败不会改变另一行结果。
        barrier=threading.Barrier(2,timeout=2)
        original=gateway.read
        def read(operation,payload,timeout):
            if operation=='product_info':
                barrier.wait()
                if payload['goodsId']=='2':
                    raise PermissionError('SENSITIVE-RAW-RESPONSE')
            return original(operation,payload,timeout)
        gateway.read=read
        job=self.preview(service,[snapshot(),snapshot('101',actualParts=[{'goodsId':'2','qty':1}])])
        self.assertEqual([i['action'] for i in job['items']],['create','conflict'])
        self.assertEqual(job['items'][1]['reason'],'配件信息核验失败（登录失效）。')
        self.assertNotIn('SENSITIVE',json.dumps(job))
        self.assertFalse(gateway.writes)

    def test_shop_wide_sku_ambiguity_checked_in_preview_and_before_write(self):
        for phase in ('preview','execute'):
            with self.subTest(phase=phase):
                service,gateway=self.fixture()
                if phase == 'execute':
                    job=self.preview(service)
                    self.assertEqual(job['items'][0]['action'],'create')
                gateway.platform.append({**gateway.platform[0],'spu':'901'})
                if phase == 'preview':
                    self.assertEqual(self.preview(service)['items'][0]['action'],'conflict')
                else:
                    self.assertEqual(self.execute(service,job)['phase'],'failed')
                self.assertFalse(gateway.writes)

    def test_old_adapter_queries_both_names_and_does_not_create_duplicate(self):
        service,gateway=self.fixture()
        gateway.sku_package_search=False
        gateway.concurrent_reads=False
        gateway.package(name='100-AUTO')
        job=self.preview(service)
        self.assertEqual(job['items'][0]['action'],'reuse')
        self.assertEqual(sorted(p['name'] for op,p,_ in gateway.calls if op=='find_packages'),['100-AUTO','76-100-AUTO'])

    def test_unlinked_swap_and_partial_recovery(self):
        # 使用合成编号在内存重放。店铺附加由快照提供，改料成功后只补绑定。
        sku='80000'
        service,g=self.fixture((sku,))
        g.platform[0].update(shopId='32',spu='80001')
        parts='80004 80005 80006 80007 80008 80009 80010 80011'.split()
        extras='80012 80013 80014 80015 80016 80017'.split()
        for gid in parts+extras:
            g.products[gid]=dict(goodsId=gid,name=gid,isPackage=False,bom={})
        def rows(ids):
            return [dict(goodsId=gid,qty=2 if gid=='80008' else 1) for gid in ids]
        snap=snapshot(sku,shopId='32',spu=g.platform[0]['spu'],actualParts=rows(parts),extras=rows(extras))
        old={r['goodsId']:r['qty'] for r in rows(parts+extras)}
        old['80018']=old.pop('80014')
        g.package('80002',sku+'-AUTO',old)
        g.products['80002']['code']='AUTO80003'
        job=self.preview(service,[snap])
        row=job['items'][0]
        self.assertEqual((row['action'],row['goodsId'],row['expectedTotal'],sum(row['expected'].values())),('updateBind','80002',14,15))
        self.assertEqual(row['diff'],[dict(goodsId='80014',before=0,after=1),dict(goodsId='80018',before=1,after=0)])
        with self.assertRaises(MatchError):self.execute(service,job)
        g.fail='save_bom'
        self.assertEqual(self.execute(service,job,True)['phase'],'needs_review')
        service.recover({'jobId':job['id']})
        self.wait(service,'partial')
        job=self.preview(service,[snap])
        self.assertEqual(job['actionCounts'],{'reuse':1})
        self.assertEqual(self.execute(service,job)['phase'],'done')
        self.assertEqual([op for op,_,_ in g.writes],['save_bom','link_sku'])
        self.assertEqual(g.platform[0]['goodsId'],'80002')

    def test_reverse_fails_closed_and_limit_stops(self):
        for patch in [dict(allStatuses=False),dict(complete=False),dict(total=1),dict(goodsId='91')]:
            service,g=self.fixture()
            g.package(parts={'1':2})
            original=g.read
            def read(op,payload,timeout):
                result=original(op,payload,timeout)
                return {**result,**patch} if op=='shop_package_links' else result
            g.read=read
            self.assertEqual(self.preview(service)['actionCounts'],{'conflict':1})
            self.assertFalse(g.writes)
        for status in (405,429):
            service,g=self.fixture()
            def limited(op,payload,timeout):
                g.calls.append(op)
                error=ConnectionError()
                error.status=status
                raise error
            g.read=limited
            service.preview({'items':[snapshot(),snapshot('101',spu='902')]})
            self.assertIn('停发',self.wait(service,'failed')['message'])
            self.assertEqual(g.calls,['refresh_product'])

    def test_mixed_bind_and_exact_candidates(self):
        service,g=self.fixture(('100','101'))
        g.package(parts={'1':2})
        g.package('92','101-AUTO',{'1':2})
        g.platform[0]['goodsId']='90'
        job=self.preview(service,[snapshot(),snapshot('101')],'rematch')
        self.assertEqual(job['actionCounts'],dict(update=1,updateBind=1))
        self.assertEqual(self.execute(service,job,True)['phase'],'done')
        self.assertEqual([r[0] for r in g.writes],['save_bom','save_bom','link_sku'])
        service,g=self.fixture()
        g.package()
        g.package('92','100-AUTO')
        self.assertEqual(self.preview(service)['actionCounts'],{'conflict':1})
        del g.products['92']
        g.products['90']['isPackage']=False
        self.assertEqual(self.preview(service)['actionCounts'],{'conflict':1})

    def test_session_requires_new_desktop_and_adapter(self):
        # 通过真实会话入口确认旧组合不会发出任何读写。
        from types import SimpleNamespace
        service,g=self.fixture()
        session=Session(config={})
        session._matching=service
        session._erp=SimpleNamespace(user='offline')
        with patch.dict(os.environ,{'DIYTOOLS_ERP_OPERATIONS':str(service.root)}):
            for version,adapter,shop_capability in [(None,2,True),(2,None,True),(2,2,False)]:
                g.matching_protocol=adapter
                g.supports_shop_matching=shop_capability
                for action in ('match_preview','match_execute'):
                    with self.assertRaises(WorkerError) as caught:
                        session.handle(dict(id='legacy',action=action,payload=dict(items=[snapshot()],matchingProtocol=version)))
                    self.assertEqual(caught.exception.code,'PACKAGE_UNAVAILABLE')
            self.assertFalse(g.calls or g.writes)
            g.supports_shop_matching=True
            job=session.handle(dict(id='v2',action='match_preview',payload=dict(items=[snapshot()],matchingProtocol=2)))['job']
            self.assertTrue(job['supportsShopMatching'])
            self.wait(service,'preview')

    def test_preflight_detects_target_candidate_binding_or_bom_change(self):
        for drift in ('target','candidate','binding','bom','code'):
            service,g=self.fixture()
            g.package(parts={'1':2})
            job=self.preview(service)
            if drift=='candidate':g.package('92','100-AUTO')
            if drift=='binding':g.platform[0]['goodsId']='90'
            if drift=='target':g.products['1']['name']='【写配置用/不会出货】占位'
            if drift=='bom':g.products['90']['bom']['1']=3
            if drift=='code':g.products['90']['code']='changed'
            self.assertEqual(self.execute(service,job,True)['phase'],'failed')
            self.assertFalse(g.writes)

    def test_same_shop_sharing_blocks_all_owners_and_reuses_preview_reads(self):
        service,g=self.fixture(('100','101'))
        g.package(parts={'1':2})
        for r in g.platform:r['goodsId']='90'
        job=self.preview(service,[snapshot(),snapshot('101')],'rematch')
        self.assertEqual(job['actionCounts'],{'conflict':2})
        for op in ('shop_package_links','bom'):
            self.assertEqual(sum(call[0]==op for call in g.calls),1)
        with self.assertRaises(MatchError):self.execute(service,job,True)
        self.assertEqual(g.writes, [])

    def test_unknown_link_only_verifies_and_never_replays(self):
        service,g=self.fixture()
        g.package(parts={'1':2})
        job=self.preview(service)
        g.fail='link_sku'
        self.assertEqual(self.execute(service,job,True)['phase'],'needs_review')
        service.recover(dict(jobId=job['id']))
        self.wait(service,'done')
        self.assertEqual([r[0] for r in g.writes],['save_bom','link_sku'])

    def test_cost_reader_process_shares_operation_lock(self):
        import os,subprocess,sys
        service,_=self.fixture();root=Path(__file__).resolve().parents[1]
        env={**os.environ,'DIYTOOLS_ERP_OPERATIONS':str(service.root),'PYTHONPATH':str(root/'erp-worker')}
        with OperationLock(service.root):
            process=subprocess.run([sys.executable,str(root/'cost-reader/main.py')],input=b'{"id":"blocked","action":"sql_cost_file","settings":{}}\n',capture_output=True,env=env,timeout=10)
        self.assertEqual(json.loads(process.stdout)['error']['code'],'ERP_OPERATION_BUSY')

if __name__=='__main__':unittest.main()
