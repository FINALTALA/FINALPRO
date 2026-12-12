"""VIA Phase 6 - evaluator of the ONLINE pipeline (match_index retrieval + frozen M1+M6 ranking + zones)
from the harness answers (apps/api/test/phase6-measure.e2e-spec.ts). Reads the truth; the harness never does.
Plan declared before measuring: lab/runs/phase6-online/reporting-plan.json.
Usage: python evaluate_phase6.py <split> <run_dir>   -> <run_dir>/eval-<split>.json
"""
import csv, json, os, sys
from collections import defaultdict
import numpy as np
from scipy.stats import beta

split, run_dir = sys.argv[1:3]
assert split in ("dev", "validation")
LAB = r"C:\fpwt\VIA-data\lab"
T = {t["offer_id"]: t for t in map(json.loads, open(fr"{LAB}\truth\{split}\offers-truth.jsonl", encoding="utf-8"))}
cat = json.load(open(fr"{LAB}\data\{split}\catalog.json", encoding="utf-8"))
cv2cp = {v["canonical_variant_id"]: v["canonical_product_id"] for v in cat["canonical_variants"]}
offers = {o["offer_id"]: o for o in map(json.loads, open(fr"{LAB}\data\{split}\offers.jsonl", encoding="utf-8"))}
P = {p["offer_id"]: p for p in map(json.loads, open(os.path.join(run_dir, f"predictions-{split}.jsonl"), encoding="utf-8"))}
meta = json.load(open(os.path.join(run_dir, f"meta-{split}.json"), encoding="utf-8"))
assert set(P) == set(T) == set(offers), "predictions must cover exactly the split's offers"
AR_ONLY = {"S02", "S05", "S06"}
# model identity = the source identity group (a model proposal is right when the offer is of the same group,
# even when its colour/size variant is not in the catalogue yet - 6.5)
_rec2grp = {r["record_id"]: r["group"] for r in json.load(open(os.path.join(LAB, "truth", split, "source-records.json"), encoding="utf-8"))}
_cv2rec = json.load(open(os.path.join(LAB, "truth", split, "canonical-variant-truth.json"), encoding="utf-8"))
CP_GROUPS = defaultdict(set)
for _cv, _rec in _cv2rec.items():
    if _cv in cv2cp and _rec in _rec2grp: CP_GROUPS[cv2cp[_cv]].add(_rec2grp[_rec])
def same_model(k, cp): return cp is not None and T[k]["group"] in CP_GROUPS.get(cp, set())

# Deterministic identity-group ids (fix package 7: Python hash() of a str is salted per process - never
# reproducible). An offer's group is its SOURCE identity group; ids are the rank of the group name.
GID = {g: i for i, g in enumerate(sorted({t["group"] for t in T.values()}))}
# Leakage: every group evaluated here must belong to this split in the frozen split manifest.
_MAN = {r["identity_group"]: r["split"] for r in csv.DictReader(open(os.path.join(LAB, "splits", "split-manifest.csv"), encoding="utf-8"))}
LEAK = dict(groups=len(GID), groups_in_manifest=sum(1 for g in GID if g in _MAN),
            groups_of_other_splits=sorted(g for g in GID if _MAN.get(g) not in (None, split)),
            groups_missing_from_manifest=sum(1 for g in GID if g not in _MAN))


def pct(k, n): return None if n == 0 else round(100 * k / n, 2)
def lower95(k, n): return None if n == 0 else round(100 * (beta.ppf(.05, k, n - k + 1) if k else 0.0), 2)
def upper95(k, n): return None if n == 0 else round(100 * (beta.ppf(.95, k + 1, n - k) if k < n else 1.0), 2)


def exp_cv(k): return T[k]["expected_canonical_variant"] if T[k]["in_catalog"] else None
def exp_cp(k): return cv2cp.get(exp_cv(k)) if exp_cv(k) else None


def prank(k):  # product-level rank of the expected model
    return next((i + 1 for i, p in enumerate(P[k]["products"]) if p["cp"] == exp_cp(k)), None)


def vrank(k):  # variant-level rank of the expected variant
    return next((i + 1 for i, p in enumerate(P[k]["products"]) if p["cv"] == exp_cv(k)), None)


def proposal(k):
    """The proposed target of an EXACT / MODEL proposal: the first identifier product of that kind."""
    z = P[k]["zone"]
    if z == "EXACT_PROPOSAL":
        p = next((p for p in P[k]["products"] if p["identifier"] in ("DECLARED_GLOBAL", "BRAND_MPN") and not p["conflicts"]), None)
        return ("variant", p["cv"], p["cp"]) if p else None
    if z == "MODEL_PROPOSAL":
        p = next((p for p in P[k]["products"] if p["identifier"] == "BRAND_MPN" and not p["conflicts"]), None)
        return ("model", None, p["cp"]) if p else None
    return None


def block(ids):
    inc = [k for k in ids if T[k]["in_catalog"]]
    new = [k for k in ids if not T[k]["in_catalog"]]
    r = {"n": len(ids), "in_catalog": len(inc), "new_products": len(new)}
    cov = sum(1 for k in inc if any(x["cp"] == exp_cp(k) for x in P[k]["retrieved"]))
    r["retrieval_coverage_pct"] = pct(cov, len(inc))
    r["product"] = {f"R@{n}": pct(sum(1 for k in inc if prank(k) and prank(k) <= n), len(inc)) for n in (1, 3, 5, 10)}
    r["variant"] = {f"R@{n}": pct(sum(1 for k in inc if vrank(k) and vrank(k) <= n), len(inc)) for n in (1, 3, 5, 10)}
    # proposals (the only "merge"-like answers; still only shown to a human, never applied)
    props = [(k, proposal(k)) for k in ids if proposal(k)]
    wrong = 0
    for k, (kind, cv, cp) in props:
        if kind == "variant" and cv != exp_cv(k): wrong += 1
        if kind == "model" and not same_model(k, cp): wrong += 1
    r["proposals"] = dict(n=len(props), wrong=wrong, FMR_of_proposals_pct=pct(wrong, len(props)),
                          FMR_upper95=upper95(wrong, len(props)), FMR_of_all_offers_pct=pct(wrong, len(ids)),
                          precision_pct=pct(len(props) - wrong, len(props)), lower95=lower95(len(props) - wrong, len(props)),
                          coverage_pct=pct(len(props), len(ids)))
    zones = defaultdict(list)
    for k in ids: zones[P[k]["zone"]].append(k)
    zs = {}
    for z, ks in sorted(zones.items()):
        ok = sum(1 for k in ks if P[k]["products"] and P[k]["products"][0]["cp"] == exp_cp(k))
        zs[z] = dict(n=len(ks), share_pct=pct(len(ks), len(ids)), top1_right_product=ok, precision_pct=pct(ok, len(ks)),
                     new_products=sum(1 for k in ks if not T[k]["in_catalog"]))
    r["zones"] = zs
    answered = [k for k in ids if P[k]["zone"] != "ABSTAIN" and P[k]["products"]]
    ok = sum(1 for k in answered if P[k]["products"][0]["cp"] == exp_cp(k))
    r["non_abstained_top1_precision_pct"] = pct(ok, len(answered))
    r["in_catalog_abstained_pct"] = pct(sum(1 for k in inc if P[k]["zone"] == "ABSTAIN"), len(inc))
    r["new_products_any_suggestion_pct"] = pct(sum(1 for k in new if P[k]["zone"] != "ABSTAIN"), len(new))
    known = [k for k in new if any(T[k]["group"] in g for g in CP_GROUPS.values())]
    r["new_variant_of_known_model"] = dict(n=len(known), top1_same_model_pct=pct(sum(1 for k in known if P[k]["products"] and same_model(k, P[k]["products"][0]["cp"])), len(known)),
                                          model_proposals=sum(1 for k in known if P[k]["zone"] == "MODEL_PROPOSAL"))
    # 6.5: the exact VARIANT is a separate answer from the model. An exact claim = the top product's
    # variant named by an identifier (variant_source IDENTIFIER); it must be right, and never made for an
    # offer whose variant is not in the catalogue.
    claims = [k for k in ids if P[k]["products"] and P[k]["products"][0].get("variant_source") == "IDENTIFIER"]
    r["exact_variant_claims"] = dict(n=len(claims), right=sum(1 for k in claims if P[k]["products"][0]["cv"] == exp_cv(k)),
                                     on_offers_without_catalogue_variant=sum(1 for k in claims if not T[k]["in_catalog"]),
                                     precision_pct=pct(sum(1 for k in claims if P[k]["products"][0]["cv"] == exp_cv(k)), len(claims)))
    r["variant_source_top1"] = dict(sorted(defaultdict(int, {s: sum(1 for k in ids if P[k]["products"] and P[k]["products"][0].get("variant_source") == s)
                                                             for s in {P[k]["products"][0].get("variant_source") for k in ids if P[k]["products"]}}).items(), key=str))
    r["variant_match_of_right_product"] = dict(sorted(defaultdict(int, {
        vm: sum(1 for k in inc for p in P[k]["products"][:1] if p["cp"] == exp_cp(k) and p["variant_match"] == vm)
        for vm in {p["variant_match"] for k in inc for p in P[k]["products"][:1]}}).items()))
    return r


def id_slices(k):
    o, t = offers[k], T[k]
    out = []
    has_gtin = t["barcode_kind"] == "true"
    has_mpn = bool(o["mpn"] and o["brand"])
    has_img = bool(o["images"])
    if has_gtin: out.append("id=valid_gtin")
    if has_mpn: out.append("id=brand_mpn")
    if has_img and not (has_gtin or has_mpn): out.append("id=image_no_identifier")
    if not has_img and not (has_gtin or has_mpn): out.append("id=text_only")
    if has_img and (has_gtin or has_mpn): out.append("id=hybrid_identifier_and_image")
    if not o["brand"]: out.append("brand=unknown")
    if not o["barcode"] and not o["mpn"]: out.append("identifier=none")
    return out


def slices():
    grp = defaultdict(list)
    for k, t in T.items():
        for s in id_slices(k): grp[s].append(k)
        grp["store_lang=" + ("arabic_only" if offers[k]["store_id"] in AR_ONLY else "en_or_both")].append(k)
        for n in (t["noise"] or ["clean"]): grp["noise=" + n].append(k)
        grp["scenario=" + t["scenario"]].append(k)
    return {g: block(ks) for g, ks in sorted(grp.items())}


def duplicates():
    truth = {tuple(sorted((k, t["duplicate_of"]))) for k, t in T.items() if t.get("duplicate_of")}
    pred = {}
    for k, p in P.items():
        for d in p["duplicates"]:
            if d["offer"] in T:
                pred[tuple(sorted((k, d["offer"])))] = d
    hit = truth & set(pred)
    same_record = sum(1 for a, b in set(pred) - truth if T[a]["record_id"] == T[b]["record_id"])
    sig = defaultdict(int)
    for pr, d in pred.items():
        sig[("TP " if pr in truth else "FP ") + "+".join(sorted(d["signals"]))] += 1
    return dict(truth_pairs=len(truth), predicted_pairs=len(pred), true_positive=len(hit),
                false_positive=len(set(pred) - truth), false_negative=len(truth - set(pred)),
                precision_pct=pct(len(hit), len(pred)), recall_pct=pct(len(hit), len(truth)),
                precision_lower95=lower95(len(hit), len(pred)),
                truth_pairs_with_images_both=sum(1 for a, b in truth if offers[a]["images"] and offers[b]["images"]),
                false_positive_same_source_record=same_record, by_signals=dict(sorted(sig.items())))


def cross_store():
    """Cross-store possible duplicates (standalone <-> standalone, other stores). Right at MODEL level = the
    same source identity group; a SAME_PRODUCT claim is right at variant level when both offers expect the
    same catalogue variant (offers outside the catalogue: the same source record)."""
    pred = {}
    for k, p in P.items():
        for d in p.get("cross_store", []):
            if d["offer"] in T: pred[tuple(sorted((k, d["offer"])))] = d
    same_model_p = sum(1 for a, b in pred if T[a]["group"] == T[b]["group"])
    def same_var(a, b):
        ea, eb = exp_cv(a), exp_cv(b)
        return (ea is not None and ea == eb) or (ea is None and eb is None and T[a]["record_id"] == T[b]["record_id"])
    sp = [pr for pr, d in pred.items() if d["relation"] == "SAME_PRODUCT"]
    ov = [pr for pr, d in pred.items() if d["relation"] == "SAME_MODEL_OTHER_VARIANT"]
    stores = lambda a, b: offers[a]["store_id"] != offers[b]["store_id"]
    truth = sum(1 for i, a in enumerate(sorted(T)) for b in sorted(T)[i + 1:] if T[a]["group"] == T[b]["group"] and stores(a, b))
    sig = defaultdict(int)
    for pr, d in pred.items(): sig[("TP " if T[pr[0]]["group"] == T[pr[1]]["group"] else "FP ") + d["relation"] + " " + "+".join(sorted(d["signals"]))] += 1
    return dict(predicted_pairs=len(pred), same_model=same_model_p, model_precision_pct=pct(same_model_p, len(pred)),
                model_precision_lower95=lower95(same_model_p, len(pred)),
                same_product_claims=len(sp), same_product_variant_right=sum(1 for a, b in sp if same_var(a, b)),
                same_product_variant_precision_pct=pct(sum(1 for a, b in sp if same_var(a, b)), len(sp)),
                other_variant_claims=len(ov), other_variant_same_model=sum(1 for a, b in ov if T[a]["group"] == T[b]["group"]),
                truth_same_model_cross_store_pairs=truth, recall_of_all_same_model_pairs_pct=pct(same_model_p, truth),
                by_signals=dict(sorted(sig.items())))


def image_reach():
    """Did the offers' images really reach the engine? (fix package 7)"""
    with_img = [k for k in T if offers[k]["images"]]
    return dict(offers_with_lab_images=len(with_img),
                queries_with_images=sum(1 for k in with_img if P[k].get("query_images_declared", 0) > 0),
                engine_used_query_images=sum(1 for k in with_img if ((P[k].get("engine") or {}).get("query_images_used") or 0) > 0),
                image_path_found_expected=sum(1 for k in T if T[k]["in_catalog"] and any(x["cp"] == exp_cp(k) and "IMAGE" in x["paths"] for x in P[k]["retrieved"])),
                engine_catalogue_fresh_answers=sum(1 for k in T if (P[k].get("engine") or {}).get("image_neighbours_fresh")))


def calibration():
    """Report only: the top-1 engine score vs top-1 being the right variant. No threshold is adopted."""
    rows = [(P[k]["products"][0]["score"], int(P[k]["products"][0]["cv"] == exp_cv(k)), GID[T[k]["group"]])
            for k in T if P[k]["products"] and P[k]["ranking"] == "M1+M6"]
    if len(rows) < 20: return {"note": "engine ranking not used (RETRIEVAL_ONLY) - no score to calibrate", "n": len(rows)}
    s = np.array([r[0] for r in rows], float); y = np.array([r[1] for r in rows], float)
    def ece(p, y, bins=10):
        e = 0.0; out = []
        for b in range(bins):
            m = (p >= b / bins) & (p < (b + 1) / bins if b < bins - 1 else p <= 1.0)
            if m.sum():
                e += m.sum() / len(p) * abs(p[m].mean() - y[m].mean())
                out.append(dict(bin=f"{b/bins:.1f}-{(b+1)/bins:.1f}", n=int(m.sum()), mean_score=round(float(p[m].mean()), 4), right_rate=round(float(y[m].mean()), 4)))
        return round(float(e), 4), out
    e_raw, bins_raw = ece(s, y)
    from sklearn.isotonic import IsotonicRegression
    from sklearn.model_selection import GroupKFold
    groups = np.array([r[2] for r in rows])  # deterministic identity-group ids (GID)
    cal = np.zeros_like(s)
    folds_leak = 0
    for tr, te in GroupKFold(n_splits=5).split(s, y, groups):
        folds_leak += len(set(groups[tr]) & set(groups[te]))
        cal[te] = IsotonicRegression(out_of_bounds="clip", y_min=0, y_max=1).fit(s[tr], y[tr]).predict(s[te])
    e_cal, bins_cal = ece(cal, y)
    return dict(n=len(rows), right_rate=round(float(y.mean()), 4),
                raw=dict(brier=round(float(((s - y) ** 2).mean()), 4), ece=e_raw, bins=bins_raw),
                isotonic_grouped_5fold_report_only=dict(brier=round(float(((cal - y) ** 2).mean()), 4), ece=e_cal, bins=bins_cal,
                                                        groups="source identity group (deterministic ids)", groups_shared_between_folds=folds_leak),
                note="report only - no threshold adopted; auto-link thresholds are Phase 8")


def privacy():
    """6.4: store codes never surface across stores - nothing in an answer is another store's SKU/supplier code."""
    codes = {o["seller_sku"] for o in offers.values()} | {o.get("supplier_code") for o in offers.values() if o.get("supplier_code")}
    leaks = 0
    for k, p in P.items():
        s = json.dumps(p, ensure_ascii=False)
        leaks += sum(1 for c in codes if c and c in s)
    scopes = defaultdict(int)
    for p in P.values():
        for i in p["identifier_scope"]: scopes[f'{i["source"]}:{i["type"]}:{i["scope"]}:searched={i["used_for_search"]}'] += 1
    return dict(store_codes_in_answers=leaks, identifier_scopes=dict(sorted(scopes.items())))


ids = sorted(T)
res = {"split": split, "ranking_used": sorted({p["ranking"] for p in P.values()}),
       "engine_unavailable": sorted({p["engine_unavailable_reason"] or "-" for p in P.values()}),
       "dev_note": "the frozen ranker was trained on dev: dev ranking metrics are in-sample" if split == "dev" else None,
       "overall": block(ids), "slices": slices(), "duplicates": duplicates(), "cross_store": cross_store(),
       "calibration": calibration(), "privacy": privacy(), "leakage": LEAK, "image_reach": image_reach(),
       "retrieval": dict(capped_pct=pct(sum(1 for p in P.values() if p["capped"]), len(P)),
                         mean_products_retrieved=round(float(np.mean([len(p["retrieved"]) for p in P.values()])), 1),
                         max_products_retrieved=max(len(p["retrieved"]) for p in P.values()),
                         expected_found_by_path={path: sum(1 for k in ids if T[k]["in_catalog"] and any(x["cp"] == exp_cp(k) and path in x["paths"] for x in P[k]["retrieved"]))
                                                 for path in ("GLOBAL_BARCODE", "PRINTED_BARCODE", "BRAND_MPN", "TEXT", "BRAND", "PRODUCT_GROUP", "IMAGE")}),
       "meta": {k: meta[k] for k in ("database", "engine", "scale", "timing_ms", "index_sizes", "index_updates", "title_dup_check") if k in meta}}
json.dump(res, open(os.path.join(run_dir, f"eval-{split}.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
o = res["overall"]
print(split, "coverage", o["retrieval_coverage_pct"], "product", o["product"], "variant", o["variant"], "proposals", o["proposals"],
      "abstain(in-cat)", o["in_catalog_abstained_pct"], "dups", {k: res["duplicates"][k] for k in ("precision_pct", "recall_pct", "truth_pairs", "predicted_pairs")},
      "cross", {k: res["cross_store"][k] for k in ("predicted_pairs", "model_precision_pct")}, "leak", len(LEAK["groups_of_other_splits"]), "img", res["image_reach"])
