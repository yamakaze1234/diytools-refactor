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

    def scan(self, snapshots):
        # 模拟桌面仅提交店铺和平台身份，检查结果不允许作为普通预览执行。
        items = [{k:r[k] for k in ('configId','shopId','spu','sku')} for r in snapshots]
        self.service.preview(dict(bindingOnly=True, matchingProtocol=2, recordId='stock-offline', items=items))
        return self.wait('bindings')

    def test_stock_scan_grouped_and_selected_only(self):
        rows = [snapshot(str(n)) for n in range(100,1159)]
        g = self.gateway
        g.platform.extend([{**g.platform[2],'sku':row['sku']} for row in rows[3:]])
        job = self.scan(rows)
        self.assertEqual(job['actionCounts'], dict(bound=2,unbound=1057))
        self.assertEqual([op for op,*_ in g.calls], ['platform_goods'])
        self.assertFalse(g.writes)
        with self.assertRaises(MatchError):
            self.service.direct(request([snapshot()],recordId='stock-offline'))
        options = dict(recordId='stock-offline',bindingJobId=job['id'])
        for batch in ([snapshot('102')], [snapshot('101',spu='901')], rows[:501], []):
            with self.assertRaises(MatchError):
                self.service.direct(request(batch, **options))
        self.service.direct(request([snapshot('101')], **options))
        self.wait('done')
        self.assertEqual([(op,p['goodsId']) for op,p,_ in g.writes], [('save_bom','91')])

    def test_stock_changed_binding_or_shared_blocks(self):
        g = self.gateway
        job = self.scan([snapshot(),snapshot('101')])
        g.package('92',parts={'1':3})
        g.platform[0]['goodsId']='92'
        g.platform[2].update(goodsId='91',spu='901')
        self.service.direct(request([snapshot(),snapshot('101')],recordId='stock-offline',bindingJobId=job['id']))
        self.assertEqual(self.wait('partial')['actionCounts'],dict(conflict=2))
        self.assertFalse(g.writes)
        g.platform[2]['spu']='900'
        self.assertEqual(self.scan([snapshot('101')])['items'][0]['blockCode'],'BINDING_CONFLICT')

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
        self.assertIn('套餐明细查询',job['items'][0]['firstFailure'])
        g.read = read
        service.direct(request([snapshot()]))
        self.assertEqual(self.wait('partial')['actionCounts'],{'conflict':1})
        entry=service.review({'reviewCommand':'list'})['reviews'][0]
        service.review(dict(entry,reviewCommand='open'))
        service.recover({'jobId':job['id']})
        self.assertEqual(self.wait('partial')['unfinishedIds'], ['c101'])
        self.assertEqual(len(g.writes),1)
        self.assertNotIn('shop_package_links',[op for op,*_ in g.calls])

    def test_resume_441_from_legacy_receipt(self):
        # 复现技嘉旧批次：36 套成功、61 套跳过、1 套回执未知、343 套尚无动作。
        g,s=self.gateway,self.service
        snaps=[snapshot(str(i),shopId='32',localShopId='gigabyte',savedVersion=8,spu=str(i)) for i in range(100,541)]
        g.platform=[dict(shopId='32',spu=i['spu'],sku=i['sku'],goodsId=None,onSale=True,name='模拟') for i in snaps]
        g.platform[97]['goodsId']='90'
        g.products['90']['bom']={'1':1}
        g.platform[98]['goodsId']='91'
        g.platform[99]['goodsId']='92'
        g.package('92',parts={'1':4})
        g.platform[100]['goodsId']='93'
        g.package('93',parts={'1':3})
        g.platform.append(dict(g.platform[100],sku='999',spu='999',onSale=False))
        # 仅生成冻结快照，不执行原批写入。
        from unittest.mock import patch
        with patch.object(s,'_direct_batch',return_value='stopped'):
            s.direct(request(snaps,recordId='stock-old'))
            self.wait('stopped')
        j=s.job
        for n,row in enumerate(j['items'][:98]):
            if n<36:row.update(action='update',state='verified')
            elif n<97:row.update(action='unbound',state='skipped')
            else:row.update(action='update',state='needs_review',goodsId='90',pendingStep={'operation':'save_bom'})
        j['phase']='needs_review'
        s._save()
        def reopen():
            self.service=service=MatchingService(g,g.root,'test')
            entry=service.review(dict(reviewCommand='list'))['reviews'][0]
            return service,service.review(dict(entry,reviewCommand='open'))['job']
        s,view=reopen()
        self.assertEqual((view['finished'],view['remainingCount'],view['reviewCount']),(97,343,1))
        page=s.status(action_filter='remaining',offset=300)['job']
        self.assertEqual((page['filteredTotal'],len(page['items'])),(343,43))
        s.recover(dict(jobId=j['id'],recordId='stock-old'))
        view=self.wait('partial')
        self.assertEqual(view['recoveryProgress'],dict(finished=1,total=1,verified=1,errors=0,unconfirmed=0))
        self.assertEqual((view['finished'],view['remainingCount'],len(g.writes)),(98,343,0))
        s,view=reopen()
        payload=request(snaps[98:],recordId='stock-old',jobId=j['id'],resumeRevision=view['resumeRevision'],confirmed=True)
        for change in [dict(confirmed=False),dict(recordId='other'),dict(updateOnly=False,allowCreate=True),
                       dict(items=snaps[97:]),dict(items=[dict(snaps[98],savedVersion=9),*snaps[99:]])]:
            with self.assertRaises(MatchError):s.direct(payload|change)
        s.owner='wrong'
        with self.assertRaises(MatchError):s.direct(payload)
        s.owner='test'
        g.pause=('save_bom',threading.Event())
        s.direct(payload)
        self.assertTrue(g.at_step.wait(3))
        with self.assertRaises(MatchError):s.direct(payload)
        s.cancel();g.pause[1].set()
        self.assertEqual(self.wait('stopped')['remainingCount'],342)
        s,view=reopen()
        with self.assertRaises(MatchError):s.direct(payload)
        g.pause=None
        s.direct(payload|dict(items=snaps[99:],resumeRevision=view['resumeRevision']))
        result=self.wait('partial')
        self.assertEqual((result['remainingCount'],result['skippedCount'],result['actionCounts']['conflict']),(0,401,1))
        self.assertEqual([p['goodsId'] for _,p,_ in g.writes],['91','92'])
        self.assertEqual(s.review(dict(reviewCommand='list'))['reviews'],[])

    def test_resume_changes_and_unknown(self):
        # 旧批次存在未确认项时，不能再次发送该项；原 SPU 内后来改绑的 SKU 也不能更新。
        g,s=self.gateway,self.service
        g.fail='save_bom'
        g.pause=('save_bom',threading.Event())
        items=[snapshot(sku,savedVersion=1) for sku in ('100','101','102')]
        s.direct(request(items))
        self.assertTrue(g.at_step.wait(3))
        s.cancel();g.pause[1].set()
        job=self.wait('needs_review')
        g.platform[1]['goodsId']='92'
        g.package('92',parts={'1':4})
        g.pause=None
        s.direct(request(items[1:],jobId=job['id'],resumeRevision=job['resumeRevision'],confirmed=True))
        result=self.wait('needs_review')
        self.assertEqual([r['state'] for r in result['items']],['needs_review','conflict','skipped'])
        self.assertEqual(len(g.writes),1)
        self.assertIn('改绑',result['items'][1]['reason'])

    def test_review_queue(self):
        # A 店旧 SKU 已改绑，B 店另一 SKU 仍共用旧套餐；两条路径均不能绕过。
        g,s=self.gateway,self.service
        g.fail='save_bom'
        s.direct(request([snapshot()]))
        first=self.wait('needs_review')
        g.platform[0]['goodsId']='92'
        g.package('92',parts={'1':4})
        g.platform[2].update(shopId='33',goodsId='90')
        s.direct(request([snapshot('102',shopId='33')]))
        self.assertIn('待核验',self.wait('partial')['items'][0]['reason'])
        s.direct(request([snapshot(),snapshot('101')]))
        second=self.wait('needs_review')
        self.assertEqual([r['state'] for r in second['items']],['conflict','needs_review'])
        self.assertEqual([a[1]['goodsId'] for a in g.writes],['90','91'])
        s=self.service=MatchingService(g,g.root,'another')
        self.assertEqual(s.review(dict(reviewCommand='list'))['reviews'],[])
        s.owner='test'
        entries=s.review(dict(reviewCommand='list'))['reviews']
        self.assertEqual(len(entries),2)
        entry=next(e for e in entries if e['jobId']==first['id'])
        s.owner='another'
        with self.assertRaises(MatchError):s.review(dict(entry,reviewCommand='open'))
        s.owner='test'
        s.review(dict(entry,reviewCommand='open'))
        s.recover(dict(jobId=first['id']))
        row=self.wait('needs_review')['items'][0]
        self.assertIn('改绑',row['reviewResult'])
        self.assertIn('超时',row['firstFailure'])
        with self.assertRaises(MatchError):s.review(dict(entry,reviewCommand='close',confirmed=True))
        entry=next(e for e in s.review(dict(reviewCommand='list'))['reviews'] if e['jobId']==first['id'])
        with self.assertRaises(MatchError):s.review(dict(entry,reviewCommand='close'))
        closed=s.review(dict(entry,reviewCommand='close_selected',confirmed=True,filter='all',selectedIds=[row['configId']]))['job']
        self.assertEqual((closed['phase'],closed['verifiedCount']),('manual_closed',0))
        self.assertEqual(len(s.review(dict(reviewCommand='list'))['reviews']),1)
        self.assertEqual(len(g.writes),2)

    def test_partial_unknown_and_stale_window(self):
        # 同批首项回执丢失，第二项正常完成。旧窗口不能复活已人工结束的任务。
        g,s=self.gateway,self.service
        write=g.write
        def lose_first(op,payload,timeout):
            result=write(op,payload,timeout)
            if len(g.writes)==1:raise TimeoutError('private')
            return result
        g.write=lose_first
        s.direct(request([snapshot(),snapshot('101')]))
        j=self.wait('needs_review')
        self.assertEqual([r['state'] for r in j['items']],['needs_review','verified'])
        self.assertEqual(len(g.writes),2)
        other=MatchingService(g,g.root,'test')
        entry=other.review(dict(reviewCommand='list'))['reviews'][0]
        other.review(dict(entry,reviewCommand='open'))
        other.review(dict(entry,reviewCommand='close_selected',confirmed=True,filter='all',selectedIds=['c100']))
        with self.assertRaises(MatchError):s.recover(dict(jobId=j['id']))
        s.direct(request([snapshot()]))
        self.assertEqual(self.wait('done')['actionCounts'],{'already':1})
        self.assertEqual(len(g.writes),2)

    def test_selected_review_scope(self):
        # 两个未知写入共享同一套餐，人工结束其中一项仍须保护另一项。
        g,s=self.gateway,self.service
        def lost(*args,**kwargs):
            raise TimeoutError()
        g.write=lost
        s.direct(request([snapshot(),snapshot('101')]))
        job=self.wait('needs_review')
        import json
        path=s.root/('job-'+job['id']+'.json')
        record=json.loads(path.read_text(encoding='utf-8'))
        record['items'][1]['goodsId']='90'
        record['items'][1]['action']='create'
        s._write_json(path,record)
        entry=s.review(dict(reviewCommand='list'))['reviews'][0]
        opened=s.review(dict(entry,reviewCommand='open'))['job']
        self.assertEqual(len(opened['reviewTargets']),2)
        cmd=dict(entry,reviewCommand='close_selected',confirmed=True,filter='update',selectedIds=['c100'])
        for change in [dict(selectedIds=x) for x in ([],None,['c101'],['bad'],['c100','c100'],[1])]+[
                dict(confirmed=False),dict(revision='old'),dict(reviewCommand='close'),dict(recordId='other')]:
            with self.assertRaises(MatchError):s.review(cmd|change)
        s.owner='other'
        with self.assertRaises(MatchError):s.review(cmd)
        s.owner='test'
        result=s.review(cmd)['job']
        self.assertEqual((result['reviewCount'],result['phase'],result['verifiedCount']),(1,'needs_review',0))
        self.assertEqual(result['items'][0]['state'],'manual_closed')
        self.assertEqual(result['unfinishedIds'],['c101'])
        self.assertEqual(result['manualClosedCount'],1)
        with self.assertRaises(MatchError):s.review(cmd)
        s=MatchingService(g,g.root,'test')
        s._load_reviews()
        self.assertIn('90',s.review_goods)
        self.assertEqual(s.review_skus,{('76','101')})
        entry=s.review(dict(reviewCommand='list'))['reviews'][0]
        s.review(dict(entry,reviewCommand='open'))
        cmd.update(entry)
        cmd.update(filter='all')
        with self.assertRaises(MatchError):s.review(cmd)
        result=s.review(cmd|dict(selectedIds=['c101']))['job']
        self.assertEqual(result['phase'],'manual_closed')
        self.assertEqual(result['verifiedCount'],0)
        self.assertEqual(len(g.writes),0)

    def test_review_old_receipt_and_failure(self):
        import json
        g,s=self.gateway,self.service
        g.fail='save_bom'
        s.direct(request([snapshot()]))
        j=self.wait('needs_review')
        path=g.root/('job-'+j['id']+'.json')
        old=json.loads(path.read_text(encoding='utf8'))
        for key in ('firstFailure','firstStep'):old['items'][0].pop(key)
        old['phase']='running'
        old['items'][0]['state']='running'
        path.write_text(json.dumps(old),encoding='utf8')
        s=self.service=MatchingService(g,g.root,'test')
        entry=s.review(dict(reviewCommand='list'))['reviews'][0]
        s.review(dict(entry,reviewCommand='open'))
        read=g.read
        def failed(*args,**kwargs):raise TimeoutError('private-token')
        g.read=failed
        s.recover(dict(jobId=j['id']))
        result=self.wait('needs_review')
        self.assertIn('超时',result['items'][0]['reviewResult'])
        self.assertNotIn('private-token',str(result))
        g.read=read
        g.products['90']['bom']={'1':2}
        s.recover(dict(jobId=j['id']))
        row=self.wait('needs_review')['items'][0]
        self.assertEqual(row['reviewDiff'],[dict(goodsId='1',before=2,after=1)])
        g.products['90']['bom']={'1':1}
        s.recover(dict(jobId=j['id']))
        self.wait('done')
        self.assertFalse(s.review(dict(reviewCommand='list'))['reviews'])
        self.assertEqual(len(g.writes),1)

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
