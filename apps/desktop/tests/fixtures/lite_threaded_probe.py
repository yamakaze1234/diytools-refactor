# LTSC 未提供 CommentsThreaded COM 接口，按 OOXML 构造真实线索，不伪造 COM 响应。
from pathlib import Path
import sys,zipfile
from xml.etree import ElementTree as ET
p=Path(sys.argv[1]).resolve()
root=Path(__file__).resolve().parents[4]/'sandbox'
assert p.parents[2]==root and p.parents[1].name.startswith('lite-1b-') and p.parent.name=='workbooks'
assert p.name=='英特尔官方旗舰店--轻量维护表.xlsb'
ns='http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments'
rel='http://schemas.microsoft.com/office/2017/10/relationships/'
pid='{42F54599-DAA2-4144-BCF4-2E6A8C3E076E}'
cid='{39FD4F8D-55CC-4219-B493-2F2B889BFC22}'
with zipfile.ZipFile(p) as z: files={n:z.read(n) for n in z.namelist()}
if sys.argv[2]=='check':
 thread=next(v for k,v in files.items() if k.lower().startswith('xl/threadedcomments/'))
 refs={cell.find('{'+ns+'}text').text:cell.attrib['ref'] for cell in ET.fromstring(thread)}
 assert refs=={'下架线索':'H'+sys.argv[3],'自定义状态线索':sys.argv[4]},refs
 print(refs)
 sys.exit()
def add_xml(name,tag,value):
 data=files.get(name,b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>')
 files[name]=data.replace(('</'+tag+'>').encode(),(value+'</'+tag+'>').encode())
for name,kind in [('threadedComments/threadedComment1','threadedcomments'),('persons/person','person')]:
 add_xml('[Content_Types].xml','Types',f'<Override PartName="/xl/{name}.xml" ContentType="application/vnd.ms-excel.{kind}+xml"/>')
add_xml('xl/_rels/workbook.bin.rels','Relationships',f'<Relationship Id="rIdPersons" Type="{rel}person" Target="persons/person.xml"/>')
add_xml('xl/worksheets/_rels/sheet1.bin.rels','Relationships',f'<Relationship Id="rIdThread" Type="{rel}threadedComment" Target="../threadedComments/threadedComment1.xml"/>')
files['xl/persons/person.xml']=f'<personList xmlns="{ns}"><person displayName="回归测试" id="{pid}" userId="test" providerId="None"/></personList>'.encode()
files['xl/threadedComments/threadedComment1.xml']=f'<ThreadedComments xmlns="{ns}"><ThreadedComment ref="H8" dT="2026-01-02T12:03:04Z" personId="{pid}" id="{cid}"><text>下架线索</text></ThreadedComment><ThreadedComment ref="BY3" dT="2026-01-02T12:03:04Z" personId="{pid}" id="{{A9FD4F8D-55CC-4219-B493-2F2B889BFC22}}"><text>自定义状态线索</text></ThreadedComment></ThreadedComments>'.encode()
with zipfile.ZipFile(p,'w',zipfile.ZIP_DEFLATED) as z:
 for n,content in files.items():z.writestr(n,content)
