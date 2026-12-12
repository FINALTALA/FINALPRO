"""VIA Phase 6 - PARITY of the online adapter (apps/api/matching-engine/online_v1.py) with the frozen engine
(engine_v1.Split + model.joblib) on a FIXED fixture: every offer of the Dev split, each with the frozen candidate
set (Split.candidates, text+siglip, k=20). Compares, per (offer, candidate): the 12 features, the score, and the
top-10 order. The adapter is driven through its real JSON-lines interface (a child process), as the API drives it.
Never reads truth. Usage: python parity_online_v1.py <adapter.py> <cache_dir> <out.json>
"""
import collections, hashlib, json, os, subprocess, sys, time
import numpy as np, joblib

T = r"C:\fpwt\VIA-data\tools"; LAB = r"C:\fpwt\VIA-data\lab"; FZ = LAB + r"\frozen\engine-m1m6-v1"
adapter, cache, out_path = sys.argv[1:4]
sys.path.insert(0, T + r"\via-lab-py\exp")
import engine_v1 as E  # noqa: E402

cfg = json.load(open(FZ + r"\config.json")); cols = E.feat_index(cfg["features"]); model = joblib.load(FZ + r"\model.joblib")
S = E.Split("dev")
D = LAB + r"\data\dev"
img = lambda f, sub: os.path.join(D, sub, f)
# The frozen Phase-4 embeddings hold DIFFERENT vectors (<=3.5e-7) for some byte-identical files (batch-composition
# float noise of the original embedding run). A content-keyed engine cache can hold only one of them, so pairs that
# touch such a file are reported separately ("ambiguous"); every other pair must match exactly.
_z = np.load(LAB + r"\exp-cache\dev\emb_fashion_siglip.npz"); _by = collections.defaultdict(list)
for _e, _n in zip(_z["emb"], _z["names"]):
    _p = next(q for q in (img(str(_n), s) for s in ("images", "catalog-images")) if os.path.exists(q))
    _by[hashlib.sha256(open(_p, "rb").read()).hexdigest()].append((str(_n), _e))
DBG = []
AMBIG = {n for v in _by.values() if len(v) > 1 and any(np.abs(e - v[0][1]).max() > 0 for _, e in v) for n, _ in v}

p = subprocess.Popen([sys.executable, "-I", "-X", "utf8", "-u", adapter, "--frozen", FZ, "--sources", T + r"\via-lab-py\exp",
                      "--hub", T + r"\hf-cache\hub", "--models-manifest", LAB + r"\frozen\models-v1.sha256", "--cache", cache],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")
seq = 0
def call(op, **body):
    global seq; seq += 1
    p.stdin.write(json.dumps({"id": seq, "op": op, **body}) + "\n"); p.stdin.flush()
    r = json.loads(p.stdout.readline())
    if not r["ok"]: raise RuntimeError(r["error"])
    return r["result"]

hello = call("hello")
entries = []
for j, v in enumerate(S.cvs):
    pr = S.cps[v["canonical_product_id"]]; a = v["structural_attributes"]
    entries.append(dict(key=v["canonical_variant_id"], brand=pr["brand"], is_no_brand=pr["is_no_brand"], model_name=pr["model_name"],
                        via_type=pr["via_type"], audience=pr["audience"], color=a.get("color", ""), size=a.get("size", ""),
                        gtin=v["gtin"], mpn=v["mpn"],
                        images=[img(S.cat_imgs[v["canonical_variant_id"]][0], "catalog-images")] if v["canonical_variant_id"] in S.cat_imgs else []))
corpus = [dict(title_ar=o["title_ar"], title_en=o["title_en"], brand=o["brand"], colour=o["colour"], size=o["size"]) for o in S.offers]
t0 = time.time(); built = call("index", entries=entries, corpus=corpus, generation=1); build_s = time.time() - t0
by_key = {e["key"]: e for e in entries}

diff = {n: 0.0 for n in cfg["features"]}; nan_mismatch = {n: 0 for n in cfg["features"]}
score_diff, pairs, top1_same, top10_same, rank_corr = 0.0, 0, 0, 0, []
clean = dict(pairs=0, max_score_diff=0.0, max_fsiglip_diff=0.0); amb = dict(pairs=0, max_score_diff=0.0, offers_top10_diff_all_ambiguous=0)
worst = []
for i, o in enumerate(S.offers):
    js = S.candidates(i, cfg["candidate_mode"], cfg["candidate_k"])
    Xf = S.feats(i, js)[:, cols]; pf = model.predict_proba(Xf)[:, 1]
    q = dict(title_ar=o["title_ar"], title_en=o["title_en"], brand=o["brand"], colour=o["colour"], size=o["size"],
             via_type=o["via_type"], audience=o["audience"], barcode=o["barcode"], mpn=o["mpn"], images=[img(f, "images") for f in o["images"]])
    r = call("rank", query=q, candidates=[by_key[S.CV[j]] for j in js])
    Xo = np.array([[np.nan if s["features"][n] is None else s["features"][n] for n in cfg["features"]] for s in r["scores"]])
    po = np.array([s["score"] for s in r["scores"]])
    for k, n in enumerate(cfg["features"]):
        a, b = Xf[:, k], Xo[:, k]
        nan_mismatch[n] += int((np.isnan(a) != np.isnan(b)).sum())
        m = ~np.isnan(a) & ~np.isnan(b)
        if m.any(): diff[n] = max(diff[n], float(np.abs(a[m] - b[m]).max()))
    d = float(np.abs(pf - po).max()); score_diff = max(score_diff, d); pairs += len(js)
    of, oo = list(np.argsort(-pf, kind="stable")[:10]), list(np.argsort(-po, kind="stable")[:10])
    top1_same += int(of[0] == oo[0]); top10_same += int(of == oo)
    o_amb = any(f in AMBIG for f in o["images"])
    for t, j in enumerate(js):
        cv = S.CV[j]; c_amb = cv in S.cat_imgs and S.cat_imgs[cv][0] in AMBIG
        g = amb if (o_amb or c_amb) else clean
        if g is clean and abs(pf[t] - po[t]) > 1e-9 and len(DBG) < 3: DBG.append(dict(offer=o["offer_id"], cv=cv, frozen=[None if np.isnan(x) else float(x) for x in Xf[t]], online=[None if np.isnan(x) else float(x) for x in Xo[t]], pf=float(pf[t]), po=float(po[t]), pf_on_online=float(model.predict_proba(Xo[t:t+1])[0, 1]), pf_on_frozen_row=float(model.predict_proba(Xf[t:t+1])[0, 1])))
        g["pairs"] += 1; g["max_score_diff"] = max(g["max_score_diff"], float(abs(pf[t] - po[t])))
        if g is clean and not (np.isnan(Xf[t, -1]) or np.isnan(Xo[t, -1])): clean["max_fsiglip_diff"] = max(clean["max_fsiglip_diff"], float(abs(Xf[t, -1] - Xo[t, -1])))
    if of != oo and o_amb: amb["offers_top10_diff_all_ambiguous"] += 1
    worst.append((d, o["offer_id"]))
p.stdin.close(); p.wait()
res = dict(fixture="all Dev offers x frozen candidate sets (Split.candidates text+siglip k=20)", offers=len(S.offers), pairs=pairs,
           adapter=adapter, verified_files=len(hello["verified"]), image_model=hello["image_model"], index=built, index_build_s=round(build_s, 1),
           max_abs_feature_diff=diff, nan_pattern_mismatches=nan_mismatch, max_abs_score_diff=score_diff,
           top1_identical_pct=round(100 * top1_same / len(S.offers), 2), top10_order_identical_pct=round(100 * top10_same / len(S.offers), 2),
           worst_offers=sorted(worst, reverse=True)[:5], ambiguous_files=len(AMBIG), clean_pairs=clean, ambiguous_pairs=amb, debug=DBG,
           note="fsiglip: frozen uses the Phase-4 precomputed embeddings, the adapter embeds live from the pinned snapshot "
                "(O-12 parity cosine 0.999998-1.0), so its differences are float-level")
json.dump(res, open(out_path, "w", encoding="utf-8"), indent=1)
print(json.dumps({k: res[k] for k in ("ambiguous_files", "clean_pairs", "ambiguous_pairs", "offers", "pairs", "max_abs_feature_diff", "nan_pattern_mismatches", "max_abs_score_diff", "top1_identical_pct", "top10_order_identical_pct")}))
