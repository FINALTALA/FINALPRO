"""Parity: the release engine (engine.py over the JSON-lines protocol) vs offline v2 predictions on one split.
Indexes the split catalogue as EngineIndexEntry rows, sends every offer as an EngineQuery (title_ar = the offer's source title,
as the merchant's own title), ranks it against the offline top-10 candidates and compares scores, top-1 and zone.
Engine side only (never opens truth).
SCOPE (CX-7-10): re-ranking of the offline top-10 list only — it does not test that API retrieval builds the same list. It also sends
supplier_* fields and corpus MPN that the current EngineQuery / EngineIndexEntry / EngineCorpusText interfaces do not carry.
R1: each offer is ranked twice, in offline order and in REVERSED candidate order; per-candidate scores must not depend on the order.
Usage: python -I -X utf8 parity_v2.py <split> <release_dir> <offline_predictions.jsonl> <out.json>
"""
import sys
def _no_truth(event, args):
    if event == "open" and args and isinstance(args[0], (str, bytes)) and "\\truth\\" in str(args[0]).replace("/", "\\"):
        raise PermissionError(f"may not read truth: {args[0]}")
sys.addaudithook(_no_truth)
import json, os, subprocess, time
split, rd, pred, out = sys.argv[1:5]
D = os.path.join(r"C:\fpwt\VIA-data\lab-v2\data", split)
offers = [json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")]
cat = json.load(open(os.path.join(D, "catalog.json"), encoding="utf-8")); ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
cps = {p["canonical_product_id"]: p for p in cat["canonical_products"]}
cfg = json.load(open(os.path.join(rd, "config.json"))); ta, ts = cfg["thresholds"]["tau_auto"], cfg["thresholds"]["tau_suggest"]
def entry(v):
    p = cps[v["canonical_product_id"]]; a = v["structural_attributes"]
    return dict(key=v["canonical_variant_id"], brand=p["brand"], is_no_brand=p["is_no_brand"], model_name=p["model_name"] or "",
                via_type=p["via_type"], audience=p["audience"], color=a.get("color"), size=a.get("size"), gtin=v["gtin"], mpn=v["mpn"],
                images=[os.path.join(D, "catalog-images", n) for n in ci[v["canonical_variant_id"]]], supplier_codes=v["supplier_codes"])
def query(o):
    return dict(title_ar=o["title_src"], title_en=None, brand=o["brand"], colour=o["colour"], size=o["size"], via_type=o["via_type"],
                audience=o["audience"], barcode=o["barcode"], mpn=o["mpn"], images=[os.path.join(D, "images", n) for n in o["images"]],
                supplier_id=o["supplier_id"], supplier_code=o["supplier_code"])
entries = {v["canonical_variant_id"]: entry(v) for v in cat["canonical_variants"]}
py = sys.executable; cache = os.path.join(r"C:\fpwt\VIA-data\lab-v2\ai\runs", os.environ.get("PARITY_CACHE", "engine-cache-parity"))
proc = subprocess.Popen([py, "-I", "-X", "utf8", "-u", os.path.join(rd, "engine.py"), "--release", rd, "--cache", cache],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(out + ".stderr.log", "w"), text=True, encoding="utf-8")
n = 0
def call(op, **kw):
    global n; n += 1; proc.stdin.write(json.dumps(dict(id=n, op=op, **kw)) + "\n"); proc.stdin.flush()
    r = json.loads(proc.stdout.readline()); assert r["id"] == n
    if not r["ok"]: raise RuntimeError(r["error"])
    return r["result"]
t0 = time.time(); hello = call("hello")
idx = call("index", entries=list(entries.values()), corpus=[query(o) for o in offers], generation="parity-1"); t_index = time.time() - t0
offline = {p["offer_id"]: p for p in (json.loads(l) for l in open(pred, encoding="utf-8"))}
maxd, top_same, zone_same, lat, diffs = 0.0, 0, 0, [], []
zone = lambda p: "AUTO" if p >= ta else ("SUGGEST" if p >= ts else "ABSTAIN")
max_order_d = 0.0
for o in offers:
    off = offline[o["offer_id"]]; keys = [k for k, _ in off["ranked"]]
    t = time.time(); r = call("rank", query=query(o), candidates=[entries[k] for k in keys]); lat.append((time.time() - t) * 1000)
    on = {s["key"]: s["score"] for s in r["scores"]}
    rr = call("rank", query=query(o), candidates=[entries[k] for k in reversed(keys)])
    max_order_d = max(max_order_d, max(abs(on[s["key"]] - s["score"]) for s in rr["scores"]))
    d = max(abs(on[k] - s) for k, s in off["ranked"]); maxd = max(maxd, d); diffs.append(d)
    on_top = max(on, key=on.get); top_same += on_top == keys[0]; zone_same += zone(on[on_top]) == zone(off["p_top"])
proc.stdin.close(); proc.wait(timeout=60); lat.sort(); diffs.sort()
res = dict(split=split, release=rd, version=hello["version"], verified=len(hello["verified"]), offers=len(offers), index=idx,
           index_s=round(t_index, 1), max_abs_score_diff=round(maxd, 6), max_abs_score_diff_raw=repr(maxd),
           score_diff_display_note="max_abs_score_diff and p99 are rounded to 6 decimals; max_abs_score_diff_raw is the exact float", p99_abs_score_diff=round(diffs[int(.99 * len(diffs))], 6),
           top1_agreement_pct=round(100 * top_same / len(offers), 2), zone_agreement_pct=round(100 * zone_same / len(offers), 2),
           rank_p50_ms=round(lat[len(lat) // 2], 1), rank_p95_ms=round(lat[int(.95 * len(lat))], 1), hello_auto_link=hello["auto_link"],
           max_abs_score_diff_reversed_candidate_order=max_order_d, hello_snapshot_dir=hello["image_model"].get("snapshot_dir"),
           note="rank latency includes only the first (offline-order) call")
json.dump(res, open(out, "w"), indent=1); print(json.dumps(res, indent=1))
