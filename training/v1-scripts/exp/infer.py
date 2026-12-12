"""Frozen engine inference (M1 + M6). ENGINE-ONLY: any attempt to open a truth file raises (audit hook).
Verifies: frozen engine artifact, engine source code == frozen hashes, the split's frozen data manifest.
Usage: python infer.py <split> <out_dir>
"""
import sys
def _no_truth(event, args):
    if event == "open" and args and isinstance(args[0], (str, bytes)) and ("\\truth\\" in str(args[0]).replace("/", "\\")):
        raise PermissionError(f"engine may not read truth: {args[0]}")
sys.addaudithook(_no_truth)

import hashlib, json, os, time
import numpy as np, joblib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
LAB = r"C:\fpwt\VIA-data\lab"; FZ = LAB + r"\frozen\engine-m1m6-v1"
split, out = sys.argv[1], sys.argv[2]; os.makedirs(out, exist_ok=True)
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
for line in open(FZ + r"\SHA256SUMS"):
    h, n = line.split(); assert sha(os.path.join(FZ, n)) == h, f"frozen engine file changed: {n}"
cfg = json.load(open(FZ + r"\config.json"))
for f, h in cfg["source_sha256"].items():
    assert sha(os.path.join(os.path.dirname(os.path.abspath(__file__)), f)) == h, f"engine source changed since freeze: {f}"
man = {"dev": ["frozen-dev-v1.sha256", "frozen-dev-v1-addon-catalog-images.sha256"], "validation": ["frozen-validation-v1.sha256"]}[split]
for m in man:
    for line in open(os.path.join(LAB, "frozen", m), encoding="utf-8"):
        h, p = line.strip().split(None, 1); p = p.lstrip("*")
        if p.replace("/", "\\").startswith("truth\\"): continue      # truth files are verified by the evaluator, never opened here
        assert sha(os.path.join(LAB, p)) == h, f"frozen {split} data changed: {p}"
import engine_v1 as E
model = joblib.load(FZ + r"\model.joblib"); cols = E.feat_index(cfg["features"])
ta, ts = cfg["thresholds"]["tau_auto"], cfg["thresholds"]["tau_suggest"]
t0 = time.time(); S = E.Split(split); prep_s = time.time() - t0
lat = []
with open(os.path.join(out, f"predictions-{split}.jsonl"), "w", encoding="utf-8") as f:
    for i, o in enumerate(S.offers):
        t = time.time()
        ex_cv, ex_kind, disputed, ex_ref = S.m1_exact(i)
        js = S.candidates(i, cfg["candidate_mode"], cfg["candidate_k"])
        p = model.predict_proba(S.feats(i, js)[:, cols])[:, 1]
        order = np.argsort(-p)[:10]; ranked = [(S.CV[js[k]], round(float(p[k]), 5)) for k in order]
        ptop = ranked[0][1] if ranked else 0.0
        zone = "EXACT_PROPOSAL" if ex_cv else ("DISPUTED" if disputed else E.decide(ptop, ta, ts))
        lat.append((time.time() - t) * 1000)
        f.write(json.dumps(dict(offer_id=o["offer_id"], zone=zone, exact_variant=ex_cv, exact_kind=ex_kind, disputed=disputed,
                                model_proposal_product=ex_ref if ex_kind == "brand_mpn_model_only" else None,
                                p_top=ptop, ranked=ranked)) + "\n")
lat.sort()
meta = dict(engine=cfg["engine"], split=split, offers=len(S.offers), catalog_variants=len(S.CV), prep_s=round(prep_s, 1),
            p50_ms=round(lat[len(lat) // 2], 2), p95_ms=round(lat[int(.95 * len(lat))], 2), thresholds=dict(tau_auto=ta, tau_suggest=ts),
            note="per-offer latency excludes image embedding (precomputed, ~21 ms/img GPU, ~170 ms/img CPU)")
json.dump(meta, open(os.path.join(out, f"meta-{split}.json"), "w"), indent=1); print(json.dumps(meta))
