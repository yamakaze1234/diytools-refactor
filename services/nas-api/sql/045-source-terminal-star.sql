-- 仅替换单店建源的两处名称判断，保留已安装的权限、价格、分类及回执逻辑。
BEGIN;
DO $migration$
DECLARE
 definition text;
 field text;
 original text;
 replacement text;
 -- 与 ECMAScript trimEnd 的空白集合一致，不依赖数据库区域设置。
 spaces text := U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
BEGIN
 IF current_database()<>'diy_workbench' THEN RAISE EXCEPTION '需要三店工作台数据库'; END IF;
 definition:=pg_get_functiondef('workbench_sources.adopt_erp(text,text,text,text,text,jsonb)'::regprocedure);
 FOREACH field IN ARRAY ARRAY['shown_name','observation->>''name'''] LOOP
  original:=field||' ~ ''[*＊]''';
  replacement:=format('right(rtrim(%s,%L),1) IN (''*'',''＊'')',field,spaces);
  IF strpos(definition,replacement)>0 AND strpos(definition,original)=0 THEN CONTINUE; END IF;
  IF cardinality(string_to_array(definition,original))<>2 THEN
   RAISE EXCEPTION '045 无法唯一定位建源名称校验 %',field;
  END IF;
  definition:=replace(definition,original,replacement);
 END LOOP;
 EXECUTE definition;
END $migration$;
COMMIT;
