"""CX-7-6: rank when the index holds NO image signature, with a query photo and candidates that have a photo
(a) a candidate not in the index (new), (b) an indexed candidate whose image was added after indexing (changed).
Engine side only (no truth). Usage: python -I -X utf8 test_engine_rank_noimg.py <release_dir> <cache_dir>
Exit 0 = rank answered ok with finite scores for both cases."""
import json, math, os, subprocess, sys
rd, cache = sys.argv[1], sys.argv[2]
D = r"C:\fpwt\VIA-data\lab-v2\data\validation"
o = json.loads(open(os.path.join(D, "offers.jsonl"), encoding="utf-8").readline())
cat = json.load(open(os.path.join(D, "catalog.json"), encoding="utf-8")); ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
v = cat["canonical_variants"][0]; p = {c["canonical_product_id"]: c for c in cat["canonical_products"]}[v["canonical_product_id"]]
img = os.path.join(D, "catalog-images", ci[v["canonical_variant_id"]][0])
base = dict(brand=p["brand"], is_no_brand=p["is_no_brand"], model_name=p["model_name"] or "", via_type=p["via_type"], audience=p["audience"],
            gtin=v["gtin"], mpn=v["mpn"])
indexed_noimg = dict(base, key="k-indexed", images=[])
proc = subprocess.Popen([sys.executable, "-I", "-X", "utf8", "-u", os.path.join(rd, "engine.py"), "--release", rd, "--cache", cache],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8")
n = 0
def call(op, **kw):
    global n; n += 1; proc.stdin.write(json.dumps(dict(id=n, op=op, **kw)) + "\n"); proc.stdin.flush(); return json.loads(proc.stdout.readline())
q = dict(title_ar=o["title_src"], brand=o["brand"], via_type=o["via_type"], audience=o["audience"], barcode=o["barcode"], mpn=o["mpn"],
         images=[os.path.join(D, "images", o["images"][0])])
print("hello", call("hello")["result"]["version"])
r = call("index", entries=[indexed_noimg], corpus=[q], generation="t-noimg"); print("index", r["result"])
ok = True
for name, cand in (("new_candidate_with_photo", dict(base, key="k-new", images=[img])),
                   ("indexed_candidate_photo_added", dict(base, key="k-indexed", images=[img]))):
    r = call("rank", query=q, candidates=[cand])
    good = r["ok"] and all(math.isfinite(s["score"]) for s in r["result"]["scores"])
    print(name, "OK" if good else "FAIL", r.get("error") or {k: r["result"]["scores"][0]["features"][k] for k in ("sig", "sig_rank", "sig_gap", "sig_n90")})
    ok &= good
proc.stdin.close(); proc.wait(timeout=60); print("RESULT", "PASS" if ok else "FAIL"); sys.exit(0 if ok else 1)
