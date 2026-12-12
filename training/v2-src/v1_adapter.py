"""E0 — frozen v1 engine (M1 + M6) run unchanged on a Phase 6 split. Only the data/cache paths change (a subclass whose
__init__ loads the same files from the Phase 6 layout); candidates, features, M1 rules, model and thresholds are the frozen ones.
Verifies: frozen engine artifacts (SHA256SUMS) and engine source == frozen hashes. ENGINE-SIDE: never opens truth.
Usage: python -I -X utf8 v1_adapter.py <split> <out_dir>      (split: validation | train/batch-NNNN | test-locked)
"""
import sys
def _no_truth(event, args):
    if event == "open" and args and isinstance(args[0], (str, bytes)) and "\\truth\\" in str(args[0]).replace("/", "\\"):
        raise PermissionError(f"engine side may not read truth: {args[0]}")
sys.addaudithook(_no_truth)
import hashlib, json, os, time
import numpy as np, joblib
EXP = r"C:\fpwt\VIA-data\tools\via-lab-py\exp"; FZ = r"C:\fpwt\VIA-data\lab\frozen\engine-m1m6-v1"
DATA = r"C:\fpwt\VIA-data\lab-v2\data"; CACHE = r"C:\fpwt\VIA-data\lab-v2\ai\cache"
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
for line in open(os.path.join(FZ, "SHA256SUMS")):
    h, n = line.split(); assert sha(os.path.join(FZ, n)) == h, f"frozen engine file changed: {n}"
cfg = json.load(open(os.path.join(FZ, "config.json")))
for f, h in cfg["source_sha256"].items(): assert sha(os.path.join(EXP, f)) == h, f"engine source changed since freeze: {f}"
sys.path.insert(0, EXP)
import engine_v1 as E, features as F

class V1Split(E.Split):
    """Same fields as E.Split.__init__, loaded from the Phase 6 layout. Everything after loading is the frozen code."""
    def __init__(self, split):
        self.split = split
        D = os.path.join(DATA, split); C = os.path.join(CACHE, split.replace("/", os.sep))
        self.offers = [json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")]
        cat = json.load(open(os.path.join(D, "catalog.json"), encoding="utf-8"))
        self.cps = {p["canonical_product_id"]: p for p in cat["canonical_products"]}
        self.cvs = cat["canonical_variants"]
        self.CV = [v["canonical_variant_id"] for v in self.cvs]
        self.cv_cp = [v["canonical_product_id"] for v in self.cvs]
        self.cat_imgs = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
        h = np.load(os.path.join(C, "hashes.npz")); self.hidx = {n: i for i, n in enumerate(h["names"])}
        self.ph, self.dh = h["phash"], h["dhash"]
        self.emb = {}
        for k in ("fashion_siglip", "clip_b32_laion"):
            z = np.load(os.path.join(C, f"emb_{k}.npz")); self.emb[k] = (z["emb"], {n: i for i, n in enumerate(z["names"])})
        # v1 text fields expect strings where Phase 6 has null; the frozen _prep joins only truthy values, and
        # p["model_name"] / structural attributes are joined directly, so None -> "" (same meaning, no new information).
        for p in self.cps.values():
            for k in ("brand", "model_name"): p[k] = p[k] or ""
        for v in self.cvs:
            v["structural_attributes"] = {k: (x or "") for k, x in v["structural_attributes"].items()}
        self._prep()

if __name__ == "__main__":
    split, out = sys.argv[1], sys.argv[2]; os.makedirs(out, exist_ok=True)
    model = joblib.load(os.path.join(FZ, "model.joblib")); cols = E.feat_index(cfg["features"])
    ta, ts = cfg["thresholds"]["tau_auto"], cfg["thresholds"]["tau_suggest"]
    t0 = time.time(); S = V1Split(split); prep_s = time.time() - t0
    lat = []; tag = split.replace("/", "_")
    with open(os.path.join(out, f"predictions-{tag}.jsonl"), "w", encoding="utf-8") as f:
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
                                    p_top=ptop, ranked=ranked)) + "\n")
    lat.sort()
    meta = dict(engine=cfg["engine"], engine_version="v1-frozen-2026-12-02", split=split, offers=len(S.offers),
                catalog_variants=len(S.CV), prep_s=round(prep_s, 1), p50_ms=round(lat[len(lat) // 2], 2),
                p95_ms=round(lat[int(.95 * len(lat))], 2), thresholds=dict(tau_auto=ta, tau_suggest=ts),
                note="v1 reads title_ar/title_en only (not title_src); per-offer latency excludes precomputed image embeddings")
    json.dump(meta, open(os.path.join(out, f"meta-{tag}.json"), "w"), indent=1); print(json.dumps(meta))
