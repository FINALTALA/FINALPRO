"""Evaluator: joins engine predictions with the HIDDEN truth after the run. Never used by the engine.
Usage: python evaluate.py <runDir> <split> [<split> ...]
Reports per offer AND per independent source record (one offer sampled per record, seeded).
"""
import json, os, random, sys
from collections import defaultdict
from scipy.stats import beta

LAB = r"C:\fpwt\VIA-data\lab"

def wilson(k, n, z=1.96):
    if n == 0: return (None, None)
    p = k / n; d = 1 + z * z / n; c = p + z * z / (2 * n); r = z * ((p * (1 - p) / n + z * z / (4 * n * n)) ** .5)
    return (round(100 * (c - r) / d, 1), round(100 * (c + r) / d, 1))

def cp_lower(k_ok, n, a=0.05):  # one-sided 95% Clopper-Pearson lower bound for a proportion of successes
    return None if n == 0 else round(100 * (beta.ppf(a, k_ok, n - k_ok + 1) if k_ok > 0 else 0.0), 2)

def pct(k, n): return None if n == 0 else round(100 * k / n, 1)

def evaluate(run, split):
    data, truth = os.path.join(LAB, "data", split), os.path.join(LAB, "truth", split)
    cat = json.load(open(os.path.join(data, "catalog.json"), encoding="utf-8"))
    cv2cp = {v["canonical_variant_id"]: v["canonical_product_id"] for v in cat["canonical_variants"]}
    T = {t["offer_id"]: t for t in map(json.loads, open(os.path.join(truth, "offers-truth.jsonl"), encoding="utf-8"))}
    P = {p["offer_id"]: p for p in map(json.loads, open(os.path.join(run, f"predictions-{split}.jsonl"), encoding="utf-8"))}
    assert set(T) == set(P), "prediction/truth offer sets differ"
    rows = []
    for oid, t in T.items():
        p = P[oid]; exp = t["expected_canonical_variant"]; ranked = [c["cv"] for c in p["candidates"]]
        exp_cp = cv2cp.get(exp)
        rows.append(dict(t=t, p=p, exp=exp, ranked=ranked,
            rank=(ranked.index(exp) + 1) if exp in ranked else None,
            model_rank=next((i + 1 for i, cv in enumerate(ranked) if exp_cp and cv2cp.get(cv) == exp_cp), None),
            top1_sibling=bool(ranked and exp and ranked[0] != exp and cv2cp.get(ranked[0]) == exp_cp)))
    rng = random.Random(7); per_rec = {}
    for r in sorted(rows, key=lambda r: r["t"]["offer_id"]):
        per_rec.setdefault(r["t"]["record_id"], []).append(r)
    indep = [rng.choice(v) for v in per_rec.values()]

    def block(rs):
        inc = [r for r in rs if r["t"]["in_catalog"]]; new = [r for r in rs if not r["t"]["in_catalog"]]
        ex = [r for r in rs if r["p"]["exact_variant"]]
        ex_ok = sum(r["p"]["exact_variant"] == r["exp"] for r in ex)
        out = dict(offers=len(rs), in_catalog=len(inc), not_in_catalog=len(new),
            exact_proposals=len(ex), exact_coverage_pct=pct(len(ex), len(rs)), exact_correct=ex_ok,
            exact_precision_pct=pct(ex_ok, len(ex)), exact_precision_lower95=cp_lower(ex_ok, len(ex)),
            exact_wrong=len(ex) - ex_ok)
        for k in (1, 3, 5, 10):
            hit = sum(1 for r in inc if r["rank"] and r["rank"] <= k)
            out[f"recall@{k}_pct"] = pct(hit, len(inc)); out[f"recall@{k}_ci95"] = wilson(hit, len(inc))
        out["model_recall@3_pct"] = pct(sum(1 for r in inc if r["model_rank"] and r["model_rank"] <= 3), len(inc))
        out["top1_wrong_sibling_variant_pct"] = pct(sum(r["top1_sibling"] for r in inc), len(inc))
        out["no_candidates_pct_in_catalog"] = pct(sum(not r["ranked"] for r in inc), len(inc))
        out["new_products_with_any_candidate_pct"] = pct(sum(bool(r["ranked"]) for r in new), len(new))
        out["new_products_with_exact_proposal"] = sum(bool(r["p"]["exact_variant"]) for r in new)
        return out

    rep = dict(split=split, all_offers=block(rows), independent_one_offer_per_record=block(indep))
    groups = defaultdict(list)
    for r in rows:
        groups["source=" + r["t"]["source"]].append(r)
        groups["identifier=" + str(r["p"]["identifier_type"])].append(r)
        groups["barcode_kind=" + r["t"]["barcode_kind"]].append(r)
        for n in r["t"]["noise"] or ["clean"]: groups["noise=" + n].append(r)
    rep["slices"] = {k: block(v) for k, v in sorted(groups.items())}
    rep["duplicates_in_data"] = sum(1 for r in rows if r["t"]["duplicate_of"])
    rep["duplicate_detection"] = "not implemented in M0 (no duplicate signal) - recall 0 by construction"
    rep["wrong_link_detection"] = "not implemented in M0 - existing wrong links are never re-checked"
    return rep

if __name__ == "__main__":
    run = sys.argv[1]; res = [evaluate(run, s) for s in sys.argv[2:]]
    json.dump(res, open(os.path.join(run, "evaluation.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    for r in res:
        a, i = r["all_offers"], r["independent_one_offer_per_record"]
        print(f"== {r['split']}: offers {a['offers']} (in catalog {a['in_catalog']}, new {a['not_in_catalog']}); independent records {i['offers']}")
        for k in ("exact_coverage_pct", "exact_precision_pct", "exact_precision_lower95", "exact_wrong", "recall@1_pct", "recall@3_pct",
                  "recall@5_pct", "recall@10_pct", "model_recall@3_pct", "top1_wrong_sibling_variant_pct", "no_candidates_pct_in_catalog",
                  "new_products_with_any_candidate_pct", "new_products_with_exact_proposal"):
            print(f"   {k:40s} all={a[k]!s:8s} independent={i[k]}")
