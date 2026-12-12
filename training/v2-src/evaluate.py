"""Evaluator (PREREG-v2 §4-5). The ONLY script that reads truth. Scores a predictions file of one split.
Usage: python -I -X utf8 evaluate.py <split> <predictions.jsonl> <tau_auto> <tau_suggest> <label> [--log]
  --log appends a line to ai/runs/validation-log.csv (required for every validation evaluation).
Refuses split test-locked unless env VIA_LOCKED_RUN=1 (set only by the one pre-registered locked run).
Phase 7 R1: the gate decides on UNROUNDED values (stats_gate.py, CX-7-4); Wilson/CP bounds are printed only for independent
(one-offer-per-group) samples — all_offers is descriptive; MRR is MRR@10 (top-10 lists). --v1-native scores v1's OWN M1+M6
decisions (EXACT_PROPOSAL / DISPUTED / SUGGEST / ABSTAIN) instead of the uniform score policy (CX-7-2); it refuses test-locked.
"""
import collections, csv, datetime, hashlib, json, os, random, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stats_gate import wilson_lower, cp_upper, gate as gate_decision, GATE as GATE_RAW
DATA = r"C:\fpwt\VIA-data\lab-v2\data"; CACHE = r"C:\fpwt\VIA-data\lab-v2\ai\cache"; RUNS = r"C:\fpwt\VIA-data\lab-v2\ai\runs"
split, pred_path, ta, ts, label = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4]), sys.argv[5]
if split == "test-locked" and os.environ.get("VIA_LOCKED_RUN") != "1": sys.exit("locked truth is opened only by the locked run")
NATIVE = "--v1-native" in sys.argv
if NATIVE and split == "test-locked": sys.exit("--v1-native is for validation only (the locked run is closed)")
r4 = lambda x: None if x is None else round(100 * x, 2)

D = os.path.join(DATA, split); T = os.path.join(DATA, "truth", split)
offers = {json.loads(l)["offer_id"]: json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")}
truth = {t["offer_id"]: t for t in (json.loads(l) for l in open(os.path.join(T, "offers-truth.jsonl"), encoding="utf-8"))}
cat = json.load(open(os.path.join(D, "catalog.json"), encoding="utf-8")); ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
cvs = {v["canonical_variant_id"]: v for v in cat["canonical_variants"]}; cps = {c["canonical_product_id"]: c for c in cat["canonical_products"]}
fsha = json.load(open(os.path.join(CACHE, split.replace("/", os.sep), "file-sha256.json")))["names_to_sha256"]
preds = {p["offer_id"]: p for p in (json.loads(l) for l in open(pred_path, encoding="utf-8"))}
assert set(preds) == set(offers) == set(truth), "predictions, offers and truth must cover the same offers"

def classes(o, t):
    if not t["in_catalog"]: return {"out_of_catalogue"}
    v = cvs[t["expected_canonical_variant"]]; c = {"visual+text"}
    c.add("shared_photo" if fsha[o["images"][0]] == fsha[ci[v["canonical_variant_id"]][0]] else "no_shared_photo")
    if o["barcode"] and o["barcode"] == v["gtin"] and t["barcode_kind"] == "global_ok": c.add("(a) GTIN synthetic")
    cpb = cps[v["canonical_product_id"]]["brand"]
    if o["mpn"] and v["mpn"] and o["brand"] and cpb and o["brand"].lower() == cpb.lower() and o["mpn"].replace("-", "") == v["mpn"].replace("-", ""):
        c.add("(b-partial) brand+MPN derived")
    if o["supplier_code"] and any(s["code"] == o["supplier_code"] and s["supplier_id"] == o["supplier_id"] and s["verified"] for s in v["supplier_codes"]):
        c.add("(c) supplier code synthetic")
    return c

rows = []
for oid, o in offers.items():
    t, p = truth[oid], preds[oid]
    ranked = [cv for cv, _ in p["ranked"]]; gold = t["expected_canonical_variant"]
    rank = ranked.index(gold) + 1 if gold in ranked else None
    if NATIVE:   # v1's own decision: EXACT_PROPOSAL proposes exact_variant (the auto-equivalent), DISPUTED goes to a human
        zone = {"EXACT_PROPOSAL": "AUTO", "DISPUTED": "REVIEW", "SUGGEST": "SUGGEST", "ABSTAIN": "ABSTAIN"}[p["zone"]]
        pick = p["exact_variant"] if p["zone"] == "EXACT_PROPOSAL" else (ranked[0] if ranked else None)
        top_ok = gold is not None and pick == gold
    else:
        zone = "AUTO" if p["p_top"] >= ta else ("SUGGEST" if p["p_top"] >= ts else "ABSTAIN")
        top_ok = bool(ranked) and gold is not None and ranked[0] == gold
    rows.append(dict(oid=oid, group=t["group"], inc=t["in_catalog"], rank=rank, zone=zone, top_ok=top_ok, cls=classes(o, t)))

def summary(rs, bounds=True):
    inc = [r for r in rs if r["inc"]]; n = len(rs)
    auto = [r for r in rs if r["zone"] == "AUTO"]; ok = sum(r["top_ok"] for r in auto); fm = len(auto) - ok
    dec_ok = sum((r["zone"] in ("AUTO", "SUGGEST") and r["top_ok"]) or (not r["inc"] and r["zone"] == "ABSTAIN") for r in rs)
    oc = [r for r in rs if not r["inc"]]
    s = dict(offers=n, in_catalogue=len(inc))
    if inc:
        for k in (1, 3, 5, 10): s[f"R@{k}"] = r4(sum(r["rank"] is not None and r["rank"] <= k for r in inc) / len(inc))
        s["MRR@10"] = round(sum(1 / r["rank"] for r in inc if r["rank"]) / len(inc), 4)
    s.update(auto_n=len(auto), auto_coverage_pct=r4(len(auto) / n) if n else None, auto_precision_pct=r4(ok / len(auto)) if auto else None,
             false_matches=fm, out_of_catalogue_auto=sum(r["zone"] == "AUTO" for r in oc),
             review_n=sum(r["zone"] == "REVIEW" for r in rs),
             decision_accuracy_pct=r4(dec_ok / n) if n else None,
             out_of_catalogue_abstain_pct=r4(sum(r["zone"] == "ABSTAIN" for r in oc) / len(oc)) if oc else None)
    if bounds:
        met, raw = gate_decision(ok, len(auto))
        s.update(auto_precision_wilson_lower95_pct=r4(raw["wilson_lower"]), fmr_cp_upper95_pct=r4(raw["fmr_cp_upper"]),
                 raw=dict(auto_ok=ok, auto_n=len(auto), **raw), gate_met_raw=met)
    else:
        s["note"] = "descriptive only: offers are not independent (several per group); no inferential bounds"
    return s

rng = random.Random(20261212)
by_group = collections.defaultdict(list)
for r in sorted(rows, key=lambda r: r["oid"]): by_group[r["group"]].append(r)
indep = [rng.choice(v) for _, v in sorted(by_group.items())]
res = dict(label=label, split=split, predictions=pred_path, pred_sha256=hashlib.sha256(open(pred_path, "rb").read()).hexdigest(),
           thresholds=dict(tau_auto=ta, tau_suggest=ts), policy="v1 native M1+M6 decisions" if NATIVE else "uniform score policy (tau_auto/tau_suggest on p_top)",
           all_offers=summary(rows, bounds=False), independent_one_per_group=summary(indep), strata={})
for c in ("shared_photo", "no_shared_photo", "out_of_catalogue"):
    res["strata"][c] = summary([r for r in indep if c in r["cls"]])
res["evidence_classes_lab_only"] = {}
for c in ("visual+text", "(a) GTIN synthetic", "(b-partial) brand+MPN derived", "(c) supplier code synthetic"):
    g = collections.defaultdict(list)
    for r in sorted(rows, key=lambda r: r["oid"]):
        if c in r["cls"]: g[r["group"]].append(r)
    rs = [random.Random(f"20261212|{c}|{k}").choice(v) for k, v in sorted(g.items())]
    s = summary(rs); s["eligible_independent_models"] = len(rs)
    s["gate_size_met"] = len(rs) >= GATE_RAW["min_n"]
    s["gate_metrics_met_lab"] = bool(s["gate_met_raw"])     # decided on unrounded values (stats_gate.gate)
    s["note"] = ("lab evidence only; 14-day shadow not run" + ("; synthetic class" if "synthetic" in c else "")
                 + ("; label = every in-catalogue offer, identifier signals NOT excluded (not image+text-only evidence)" if c == "visual+text" else ""))
    res["evidence_classes_lab_only"][c] = s
print(json.dumps(res, indent=1, ensure_ascii=False))
if "--log" in sys.argv:
    f = os.path.join(RUNS, "validation-log.csv"); new = not os.path.exists(f)
    with open(f, "a", newline="", encoding="utf-8") as h:
        w = csv.writer(h)
        if new: w.writerow(["time", "label", "split", "pred_sha256", "tau_auto", "tau_suggest", "R@1", "MRR", "auto_coverage_pct",
                            "auto_precision_pct", "false_matches", "indep_R@1", "indep_auto_coverage_pct", "indep_false_matches"])
        a, i = res["all_offers"], res["independent_one_per_group"]
        w.writerow([datetime.datetime.now().isoformat(timespec="seconds"), label, split, res["pred_sha256"], ta, ts, a.get("R@1"), a.get("MRR@10"),
                    a["auto_coverage_pct"], a["auto_precision_pct"], a["false_matches"], i.get("R@1"), i["auto_coverage_pct"], i["false_matches"]])
