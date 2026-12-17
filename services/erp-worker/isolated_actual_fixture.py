"""隔离联调仅向内存网关构造订单平台快照，不加载本机适配器或连接配置。"""
from main import serve
import os
import sys
from types import SimpleNamespace
from test_matching import FakeGateway
from session import Session
from matching import build_bom

os.environ['DIYTOOLS_ERP_OPERATIONS'] = sys.argv[1]
gateway = FakeGateway(sys.argv[1], ())
session = Session(config={'domain':'mock.invalid'}, matching_factory=lambda *args, **kwargs: gateway)
session._erp = SimpleNamespace(user='offline')

def handle(request):
    if request['action'] in ('match_preview','match_direct') and not gateway.platform:
        for i,item in enumerate(request['payload']['items']):
            package=str(900000000+i)
            gateway.platform.append(dict(shopId=item['shopId'],spu=item['spu'],sku=item['sku'],
                                         goodsId=package,onSale=True,name=item['name']))
            for part in item['actualParts']+item['extras']:
                gid=part['goodsId']
                gateway.products[gid]=dict(goodsId=gid,name=part['name'],isPackage=False,bom={})
            original=build_bom(item['actualParts'],item['extras'])
            if request['action']=='match_direct':
                # 首套未绑定、第二套一致，其他套餐缺线，模拟直接更新回读。
                if i==0:
                    gateway.platform[-1]['goodsId']=None
                    continue
                if i>1:
                    del original[next(g for g in ('89675','89676') if g in original)]
            else:
                del original[request['payload']['actualAppend']['goodsId']]
            gateway.package(package,item['sku']+'-AUTO',original)
    if request['action']=='audit':
        response={'writes':gateway.writes,'platform':gateway.platform,
                  'bom':{r['goodsId']:gateway.products[r['goodsId']]['bom'] for r in gateway.platform if r['goodsId']}}
    else:
        response=session.handle(request)
    return response


# 和正式 worker 共用 JSONL 边界及独立输出描述符，避免模拟 SDK 的静默区吞掉并发回执。
with os.fdopen(os.dup(sys.stdout.fileno()), 'w', encoding='utf-8', buffering=1) as protocol:
    serve(output_stream=protocol, session=SimpleNamespace(handle=handle,shutdown=session.shutdown))
