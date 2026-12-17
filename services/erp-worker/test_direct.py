"""直接匹配隔离验收。只使用合成平台数据和临时回执。"""
from collections import Counter
import tempfile
import time
import unittest
import threading

from matching import MatchingService, MatchError
from test_matching import FakeGateway, snapshot


def request(items, **extra):
    return dict(items=items, matchingProtocol=2, mode='rematch', updateOnly=True) | extra


class DirectTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.gateway = g = FakeGateway(directory.name, ('100','101','102'))
        g.package(parts={'1':2})
        g.platform[0]['goodsId'] = '90'
        g.package('91', parts={'1':3})
        g.platform[1]['goodsId'] = '91'
        self.service = MatchingService(g, directory.name, 'test')
        self.addCleanup(lambda: self.service.thread and self.service.thread.join(6))

    def wait(self, phase):
        self.service.thread.join(6)
        job = self.service.status()['job']
        self.assertEqual(job['phase'], phase, job)
        return job

    def test_direct_scope_and_retry(self):
        g, service = self.gateway, self.service
        items = [snapshot(), snapshot('102'), snapshot('101', actualParts=[{'goodsId':'1','qty':0}])]
        for options in ({'repairOnly':True},{'updateOnly':False},{'matchingProtocol':1}):
            with self.assertRaises(MatchError):
                service.direct(request(items, **options))
        service.direct(request(items, jobId='a'*32, recordId='offline'))
        job = self.wait('partial')
        self.assertEqual(job['actionCounts'], dict(update=1, unbound=1, conflict=1))
        self.assertEqual(job['finished'],3)
        self.assertEqual(job['bindingBlocks'],dict(goodsIds=[],skus=[]))
        self.assertEqual([op for op,*_ in g.writes], ['save_bom'])
        self.assertFalse(any(op in ('shop_package_links','find_packages') for op,*_ in g.calls))
        with self.assertRaises(MatchError):
            service.direct(request(items, retryJobId=job['id']))
        with self.assertRaises(MatchError):
            service.direct(request(items, jobId='a'*32))
        service.direct(request([snapshot()]))
        self.assertEqual(self.wait('done')['actionCounts'], {'already':1})
        self.assertEqual(len(g.writes),1)
        self.assertEqual(sum(op=='product_info' and p['goodsId']=='1' for op,p,_ in g.calls),2)

    def test_cancel_and_retry(self):
        g, service = self.gateway, self.service
        g.pause = ('save_bom',threading.Event())
        service.direct(request([snapshot(),snapshot('101')]))
        self.assertTrue(g.at_step.wait(3))
        service.cancel()
        g.pause[1].set()
        job = self.wait('stopped')
        self.assertEqual(job['unfinishedIds'], ['c101'])
        service.direct(request([snapshot('101')], retryJobId=job['id']))
        self.wait('done')
        self.assertEqual([p['goodsId'] for _,p,_ in g.writes],['90','91'])

    def test_readback_unknown(self):
        g, service = self.gateway, self.service
        read = g.read
        def unavailable(operation, payload, timeout):
            if operation=='bom' and g.writes:
                raise TimeoutError()
            return read(operation,payload,timeout)
        g.read = unavailable
        service.direct(request([snapshot(),snapshot('101')]))
        job = self.wait('needs_review')
        with self.assertRaises(MatchError):
            service.direct(request([snapshot()]))
        g.read = read
        service.recover({'jobId':job['id']})
        self.assertEqual(self.wait('partial')['unfinishedIds'], ['c101'])
        self.assertEqual(len(g.writes),1)
        self.assertNotIn('shop_package_links',[op for op,*_ in g.calls])

    def test_robot_rebind_or_edit(self):
        g, service = self.gateway, self.service
        g.concurrent_reads = False
        read = g.read
        def change(operation,payload,timeout):
            result = read(operation,payload,timeout)
            if operation=='bom':
                if payload['goodsId']=='90':
                    g.platform[0]['goodsId']='99'
                else:
                    g.products['91']['bom']={'1':4}
            return result
        g.read = change
        service.direct(request([snapshot(),snapshot('101')],recordId='test'))
        job = self.wait('partial')
        self.assertEqual(job['actionCounts'],{'conflict':2})
        self.assertEqual(job['items'][0]['blockCode'],'BINDING_CONFLICT')
        self.assertEqual(job['bindingBlocks']['skus'],['100'])
        self.assertFalse(g.writes)

    def create_request(self, **extra):
        return request([snapshot('102')], jobId='a'*32, updateOnly=False, allowCreate=True) | extra

    def test_create_scope(self):
        # 旧重试和记录入口都不能扩大到新建。
        service = self.service
        service.direct(request([snapshot('102')]))
        old = self.wait('partial')
        for options in ({'recordId':'stock'}, {'retryJobId':old['id']}, {'repairOrders':True}):
            with self.assertRaises(MatchError):
                service.direct(self.create_request(**options))
        self.assertFalse(self.gateway.writes)

    def test_replacement_records_never_create(self):
        # 两类换件首次提交和仅重试未绑定项都不查候选、不申请编码、不写入。
        for index, record in enumerate(('inventory','batch')):
            with self.subTest(record=record):
                self.service.direct(request([snapshot('102')],recordId=record,jobId=str(index)*32))
                job=self.wait('partial')
                self.service.direct(request([snapshot('102')],recordId=record,retryJobId=job['id']))
                retry=self.wait('partial')
                for result in (job,retry):
                    self.assertTrue(result['updateOnly'])
                    self.assertEqual(result['actionCounts'],{'unbound':1})
                self.assertFalse(self.gateway.writes)
                self.assertFalse(any(op=='find_packages' for op,*_ in self.gateway.calls))

    def test_create_read_error(self):
        g = self.gateway
        read = g.read
        def unavailable(op,payload,timeout):
            if op=='find_packages':
                raise TimeoutError()
            return read(op,payload,timeout)
        g.read = unavailable
        self.service.direct(self.create_request())
        self.assertEqual(self.wait('partial')['actionCounts'],{'conflict':1})
        self.assertFalse(g.writes)

    def test_create_rebind(self):
        # 取码返回后机器人已经绑定，不再创建。
        g = self.gateway
        write = g.write
        def robot(op,payload,timeout):
            result = write(op,payload,timeout)
            if op=='get_code':
                g.package('92')
                g.platform[2]['goodsId']='92'
            return result
        g.write = robot
        self.service.direct(self.create_request())
        self.wait('needs_review')
        self.assertEqual([op for op,*_ in g.writes],['get_code'])

    def test_create_timeout(self):
        # 远端已执行但创建回执丢失，即使候选暂不可见且重启也不能重发。
        g, service = self.gateway, self.service
        g.fail = 'create_package'
        service.direct(self.create_request())
        job = self.wait('needs_review')
        service.recover({'jobId':job['id']})
        self.wait('needs_review')
        g.products.pop('91')
        self.service = MatchingService(g,g.root,'test')
        self.service.direct(self.create_request(jobId='b'*32))
        self.assertEqual(self.wait('partial')['actionCounts'],{'conflict':1})
        self.assertEqual([op for op,*_ in g.writes],['get_code','create_package'])

    def test_link_timeout_recovery(self):
        g, service = self.gateway, self.service
        # 模拟网关固定返回 91，新建前释放这个合成编号。
        g.platform[1]['goodsId']=None
        g.products.pop('91')
        g.fail = 'link_sku'
        service.direct(self.create_request())
        job = self.wait('needs_review')
        service.recover({'jobId':job['id']})
        self.assertEqual(self.wait('done')['verifiedCount'],1)
        self.assertEqual([op for op,*_ in g.writes],['get_code','create_package','save_bom','set_bom_type','link_sku'])

    def test_rate_limit(self):
        g = self.gateway
        def limited(*args, **kwargs):
            error = ConnectionError()
            error.status = 429
            raise error
        g.read = limited
        self.service.direct(request([snapshot(),snapshot('101')]))
        self.assertIn('限流',self.wait('failed')['message'])
        self.assertFalse(g.writes)


# 单独执行本文件时比较相同网络延迟下的调用量；持久化另由上面的真实临时回执测试覆盖。
class BenchmarkGateway(FakeGateway):
    def __init__(self, root):
        super().__init__(root, (str(10000+i) for i in range(422)))
        self.active = self.peak = 0
        self.lock = threading.Lock()
        self.items = []
        for i, row in enumerate(self.platform):
            gid, part = str(20000+i), str(i%213+1)
            self.products[part] = dict(goodsId=part,name='配件'+part,isPackage=False,bom={})
            row.update(spu=str(900+i%71), onSale=i<418)
            self.items.append(snapshot(row['sku'], spu=row['spu'], actualParts=[dict(goodsId=part,qty=1)]))
            if i < 350:
                row['goodsId'] = gid
                self.package(gid, name='76-'+row['sku']+'-AUTO', parts={part:1 if i==349 else 2})

    def read(self,operation,payload,timeout):
        assert ',' not in str(payload.get('goodsId',''))
        with self.lock:
            self.active += 1
            self.peak = max(self.peak,self.active)
        try:
            time.sleep(.002)
            return super().read(operation,payload,timeout)
        finally:
            with self.lock:
                self.active -= 1

    def write(self,operation,payload,timeout):
        assert not self.active and operation=='save_bom'
        self.writes.append(operation)
        self.products[payload['goodsId']]['bom']={r['goodsId']:r['qty'] for r in payload['items']}
        time.sleep(.002)
        return {'confirmed':True}


def benchmark(direct):
    with tempfile.TemporaryDirectory() as root:
        g = BenchmarkGateway(root)
        service = MatchingService(g,root,'test')
        service._save = lambda: None
        start = time.perf_counter()
        if direct:
            service.direct(request(g.items))
        else:
            service.preview(dict(items=g.items,mode='rematch'))
            service.thread.join()
            service.execute(dict(jobId=service.job['id'], previewDigest=service.job['previewDigest'],
                                 confirmRematch=True, skipConflicts=True, updateOnly=True))
        service.thread.join()
        job = service.status()['job']
        counts = Counter(op for op,*_ in g.calls)
        print('direct' if direct else 'legacy',round(time.perf_counter()-start,3), 's', len(g.calls)+len(g.writes),
              'requests',counts,'writes',len(g.writes),'peak',g.peak,job['actionCounts'])
        assert job['verifiedCount']==350 and len(g.writes)==349
        if direct:
            assert g.peak==3 and not counts['shop_package_links'] and not counts['find_packages']
            assert job['actionCounts']==dict(update=349,unbound=68,already=1,conflict=4)
            assert counts['refresh_product']==71
            assert sum(op=='product_info' and int(p['goodsId'])<=213 for op,p,_ in g.calls)==213


if __name__ == '__main__':
    benchmark(False)
    benchmark(True)
