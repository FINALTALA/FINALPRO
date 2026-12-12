"""Evaluator for the frozen engine (zones) vs M0, after the engine run. Reads truth; never imported by the engine.
Usage: python evaluate_v1.py <split> <predictions.jsonl> <m0_predictions.jsonl> <out.json>
Reporting plan (declared before the validation run): lab/frozen/engine-m1m6-v1/reporting-plan.json
"""
import json, sys
from collections import defaultdict
import numpy as np
from scipy.stats import beta

split, pred_path, m0_path, out_path = sys.argv[1:5]
LAB = r"C:\fpwt\VIA-data\lab"
import hashlib, os
_man = {"dev": "frozen-dev-v1.sha256", "validation": "frozen-validation-truth-v1.sha256"}[split]
if _man:  # dev truth files are in the frozen dev manifest; verify them here (evaluator side only)
    for line in open(os.path.join(LAB, "frozen", _man), encoding="utf-8"):
        h, p = line.strip().split(None, 1); p = p.lstrip("*")
        if p.replace("/", "\\").startswith("truth\\"):
            assert hashlib.sha256(open(os.path.join(LAB, p), "rb").read()).hexdigest() == h, f"truth changed: {p}"
T = {t["offer_id"]: t for t in map(json.loads, open(fr"{LAB}\truth\{split}\offers-truth.jsonl", encoding="utf-8"))}
cat = json.load(open(fr"{LAB}\data\{split}\catalog.json", encoding="utf-8"))
cv2cp = {v["canonical_variant_id"]: v["canonical_product_id"] for v in cat["canonical_variants"]}
P = {p["offer_id"]: p for p in map(json.loads, open(pred_path, encoding="utf-8"))}
M0 = {p["offer_id"]: p for p in map(json.loads, open(m0_path, encoding="utf-8"))}
plan = json.load(open(LAB + r"\frozen\engine-m1m6-v1\reporting-plan.json"))
assert set(P) == set(T) == set(M0)

def pct(k, n): return None if n == 0 else round(100 * k / n, 1)
def cpl(k, n): return None if n == 0 else round(100 * (beta.ppf(.05, k, n - k + 1) if k else 0.0), 2)
rng = np.random.default_rng(7); byrec = defaultdict(list)
for k in sorted(T): byrec[T[k]["record_id"]].append(k)
INDEP = {rng.choice(v) for v in byrec.values()}
AR_ONLY = {"S02", "S05", "S06"}
offers = {o["offer_id"]: o for o in map(json.loads, open(fr"{LAB}\data\{split}\offers.jsonl", encoding="utf-8"))}

def engine_block(ids):
    inc = [k for k in ids if T[k]["in_catalog"]]; new = [k for k in ids if not T[k]["in_catalog"]]
    exp = lambda k: T[k]["expected_canonical_variant"]
    rank = lambda k: next((n + 1 for n, (c, _) in enumerate(P[k]["ranked"]) if c == exp(k)), None)
    r = {f"R@{n}": pct(sum(1 for k in inc if rank(k) and rank(k) <= n), len(inc)) for n in (1, 3, 5)}
    r["MRR"] = round(sum(1 / rank(k) for k in inc if rank(k)) / max(1, len(inc)), 3)
    r["top1_wrong_sibling_pct"] = pct(sum(1 for k in inc if P[k]["ranked"] and P[k]["ranked"][0][0] != exp(k) and cv2cp.get(P[k]["ranked"][0][0]) == cv2cp.get(exp(k))), len(inc))
    ex = [k for k in ids if P[k]["exact_variant"]]; exok = sum(1 for k in ex if P[k]["exact_variant"] == exp(k))
    r["exact"] = dict(n=len(ex), correct=exok, wrong=len(ex) - exok, precision_pct=pct(exok, len(ex)), lower95=cpl(exok, len(ex)), coverage_pct=pct(len(ex), len(ids)))
    dis = [k for k in ids if P[k]["disputed"]]
    r["disputed"] = dict(n=len(dis), were_other_product_barcode=sum(1 for k in dis if T[k]["barcode_kind"] == "other_product"))
    mp = [k for k in ids if P[k]["model_proposal_product"]]
    r["model_proposals"] = dict(n=len(mp), right_product=sum(1 for k in mp if P[k]["model_proposal_product"] == cv2cp.get(exp(k))))
    zones = defaultdict(list)
    for k in ids: zones[P[k]["zone"]].append(k)
    zs = {}
    for z, ks in zones.items():
        ok = sum(1 for k in ks if (P[k]["exact_variant"] or (P[k]["ranked"][0][0] if P[k]["ranked"] else None)) == exp(k))
        zs[z] = dict(n=len(ks), share_pct=pct(len(ks), len(ids)), top_correct=ok, precision_pct=pct(ok, len(ks)), lower95=cpl(ok, len(ks)),
                     new_products=sum(1 for k in ks if not T[k]["in_catalog"]))
    r["zones"] = zs
    r["new_products_any_suggestion_pct"] = pct(sum(1 for k in new if P[k]["zone"] != "ABSTAIN"), len(new))
    r["in_catalog_abstained_pct"] = pct(sum(1 for k in inc if P[k]["zone"] == "ABSTAIN"), len(inc))
    for t in plan["secondary_suggest_thresholds_report_only"]:
        r[f"report_only@{t}"] = dict(new_products_suggested_pct=pct(sum(1 for k in new if P[k]["p_top"] >= t), len(new)),
                                     in_catalog_correct_suggested_pct=pct(sum(1 for k in inc if P[k]["p_top"] >= t and P[k]["ranked"][0][0] == exp(k)), len(inc)))
    return r

def m0_block(ids):
    inc = [k for k in ids if T[k]["in_catalog"]]; new = [k for k in ids if not T[k]["in_catalog"]]
    exp = lambda k: T[k]["expected_canonical_variant"]
    rank = lambda k: next((n + 1 for n, c in enumerate(M0[k]["candidates"]) if c["cv"] == exp(k)), None)
    ex = [k for k in ids if M0[k]["exact_variant"]]; exok = sum(1 for k in ex if M0[k]["exact_variant"] == exp(k))
    return {"R@1": pct(sum(1 for k in inc if rank(k) == 1), len(inc)), "R@3": pct(sum(1 for k in inc if rank(k) and rank(k) <= 3), len(inc)),
            "exact": dict(n=len(ex), correct=exok, wrong=len(ex) - exok, precision_pct=pct(exok, len(ex)), lower95=cpl(exok, len(ex))),
            "new_products_any_suggestion_pct": pct(sum(1 for k in new if M0[k]["candidates"] or M0[k]["exact_variant"]), len(new))}

def slices():
    grp = defaultdict(list)
    for k, t in T.items():
        if not t["in_catalog"]: continue
        grp["source=" + t["source"]].append(k)
        grp["store_lang=" + ("arabic_only" if offers[k]["store_id"] in AR_ONLY else "en_or_both")].append(k)
        for n in (t["noise"] or ["clean"]): grp["noise=" + n].append(k)
    out = {}
    for g, ks in sorted(grp.items()):
        e = sum(1 for k in ks if P[k]["ranked"] and P[k]["ranked"][0][0] == T[k]["expected_canonical_variant"])
        m = sum(1 for k in ks if M0[k]["candidates"] and M0[k]["candidates"][0]["cv"] == T[k]["expected_canonical_variant"])
        out[g] = dict(n=len(ks), engine_R1=pct(e, len(ks)), m0_R1=pct(m, len(ks)))
    return out

ids = sorted(T); ind = sorted(INDEP)
rep = dict(split=split, offers=len(ids), in_catalog=sum(T[k]["in_catalog"] for k in ids), independent_records=len(ind),
           engine=dict(all=engine_block(ids), independent=engine_block(ind)), m0=dict(all=m0_block(ids), independent=m0_block(ind)),
           slices_R1=slices())
json.dump(rep, open(out_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
a, m = rep["engine"]["all"], rep["m0"]["all"]
print(f"== {split}: offers {rep['offers']} (in catalog {rep['in_catalog']}), independent records {rep['independent_records']}")
print(f"   R@1 engine {a['R@1']} vs M0 {m['R@1']} | R@3 {a['R@3']} vs {m['R@3']} | MRR {a['MRR']}")
print(f"   exact: engine {a['exact']} | M0 {m['exact']}")
print(f"   zones: {json.dumps(a['zones'])}")
print(f"   new products any suggestion: engine {a['new_products_any_suggestion_pct']} vs M0 {m['new_products_any_suggestion_pct']}; in-catalog abstained {a['in_catalog_abstained_pct']}")
print(f"   report-only: " + json.dumps({k: v for k, v in a.items() if k.startswith('report_only')}))
