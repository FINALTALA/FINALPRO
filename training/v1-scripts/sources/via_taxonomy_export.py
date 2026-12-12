"""Export VIA taxonomy (types, categories, groups, audiences) from the LAB DB, read-only."""
import json, psycopg
sec = dict(l.strip().split("=", 1) for l in open(r"C:\fpwt\VIA-data\lab\config\lab-secrets.env") if "=" in l)
with psycopg.connect(host="127.0.0.1", port=55482, dbname="via_lab_main", user="via_lab", password=sec["VIA_LAB_DB_PASSWORD"]) as c:
    c.read_only = True
    cur = c.cursor()
    cur.execute('''select t.code, t."nameEn", t."nameAr", t."categoryCode", c."groupCode", t.aliases, t."kidsGenders"::text[],
                   coalesce((select array_agg(a.audience::text order by a.audience) from product_type_audiences a where a."typeCode"=t.code), '{}')
                   from product_types t join product_categories c on c.code=t."categoryCode" order by c."groupCode", t."sortOrder"''')
    types = [dict(code=r[0], nameEn=r[1], nameAr=r[2], category=r[3], group=r[4], aliases=r[5], kidsGenders=r[6], audiences=r[7]) for r in cur.fetchall()]
json.dump(types, open(r"C:\fpwt\VIA-data\lab\catalog\via-types.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(len(types), "types;", sum(1 for t in types if "KIDS" in t["audiences"]), "allow KIDS;", sum(1 for t in types if "MEN" in t["audiences"]), "allow MEN;", sum(1 for t in types if "WOMEN" in t["audiences"]), "allow WOMEN")
