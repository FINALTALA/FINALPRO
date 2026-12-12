"""DEV ONLY. (1) candidate-set effect analysis, (2) choose thresholds on Dev OOF, (3) freeze M1+M6 engine.
Writes lab/frozen/engine-m1m6-v1/{model.joblib, config.json, SHA256SUMS} and lab/runs/phase4-final/dev-candidate-analysis.json
"""
import hashlib, json, os, sys, time
from collections import defaultdict
import numpy as np, joblib
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.model_selection import GroupKFold
from scipy.stats import beta
sys.path.insert(0, os.path.dirname(__file__))
import engine_v1 as E

LAB = E.LAB; OUT = LAB + r"\runs\phase4-final"; FZ = LAB + r"\frozen\engine-m1m6-v1"
os.makedirs(OUT, exist_ok=True)
for m in ("frozen-dev-v1.sha256", "frozen-dev-v1-addon-catalog-images.sha256"):
    for line in open(os.path.join(LAB, "frozen", m), encoding="utf-8"):
        h, p = line.strip().split(None, 1)
        assert hashlib.sha256(open(os.path.join(LAB, p.lstrip("*")), "rb").read()).hexdigest() == h, f"frozen dev data changed: {p}"
S = E.Split("dev")
T = {t["offer_id"]: t for t in map(json.loads, open(LAB + r"\truth\dev\offers-truth.jsonl", encoding="utf-8"))}
HP = dict(max_iter=300, learning_rate=0.08, random_state=7)
ENG = {"M2_text": E.TEXT_FEATS, "M3_text_phash": E.TEXT_FEATS + ["phash", "dhash"], "M4_text_clip": E.TEXT_FEATS + ["clip"],
       "M6_text_fsiglip": E.TEXT_FEATS + ["fsiglip"]}

def build(mode):
    X, y, g, oi, cj = [], [], [], [], []
    cand_hit = 0; inc = 0
    for i, o in enumerate(S.offers):
        js = S.candidates(i, mode); t = T[o["offer_id"]]
        X.append(S.feats(i, js)); y += [int(S.CV[j] == t["expected_canonical_variant"]) for j in js]
        g += [t["group"]] * len(js); oi += [i] * len(js); cj += js
        if t["in_catalog"]:
            inc += 1; cand_hit += int(t["expected_canonical_variant"] in {S.CV[j] for j in js})
    return np.vstack(X), np.array(y), np.array(g), np.array(oi), np.array(cj), round(100 * cand_hit / inc, 1)

def oof(X, y, g, cols):
    s = np.zeros(len(y)); Xc = X[:, E.feat_index(cols)]
    for tr, te in GroupKFold(5).split(Xc, y, g):
        s[te] = HistGradientBoostingClassifier(**HP).fit(Xc[tr], y[tr]).predict_proba(Xc[te])[:, 1]
    return s

def top_per_offer(s, oi, cj):
    best = {}
    for k in np.argsort(-s):
        i = oi[k]
        if i not in best: best[i] = (S.CV[cj[k]], float(s[k]))
    return best

def ranks(s, oi, cj):
    per = defaultdict(list)
    for k in range(len(s)): per[oi[k]].append((s[k], S.CV[cj[k]]))
    return {i: [c for _, c in sorted(v, key=lambda x: -x[0])] for i, v in per.items()}

def summarize(s, oi, cj):
    R = ranks(s, oi, cj); inc = [i for i, o in enumerate(S.offers) if T[o["offer_id"]]["in_catalog"]]
    def r_at(n): return round(100 * sum(1 for i in inc if T[S.offers[i]["offer_id"]]["expected_canonical_variant"] in R.get(i, [])[:n]) / len(inc), 1)
    return {"R@1": r_at(1), "R@3": r_at(3)}

# ---------- (1) candidate-set effect ----------
analysis = {}
cache = {}
for mode in ("text", "text+clip", "text+siglip", "full"):
    t0 = time.time(); X, y, g, oi, cj, crec = build(mode); cache[mode] = (X, y, g, oi, cj)
    analysis[mode] = dict(candidate_recall_pct=crec, pairs_per_offer=round(len(y) / len(S.offers), 1), build_s=round(time.time() - t0, 1), engines={})
    for name, cols in ENG.items():
        if mode == "text+clip" and "fsiglip" in cols: continue
        if mode == "text+siglip" and "clip" in cols and name != "M4_text_clip": continue
        analysis[mode]["engines"][name] = summarize(oof(X, y, g, cols), oi, cj)
    # single signals without learning
    for sig in ("tfidf", "fsiglip", "clip", "phash"):
        col = X[:, E.ALL_FEATS.index(sig)]; sc = np.where(np.isnan(col), -1e9, -col if sig == "phash" else col)
        analysis[mode]["engines"]["only_" + sig] = summarize(sc, oi, cj)
    print(mode, json.dumps(analysis[mode]))
json.dump(analysis, open(OUT + r"\dev-candidate-analysis.json", "w"), indent=1)

# ---------- (2) thresholds for the frozen engine (M6, mode text+siglip) on Dev OOF ----------
MODE, COLS = "text+siglip", ENG["M6_text_fsiglip"]
X, y, g, oi, cj = cache[MODE]
s = oof(X, y, g, COLS); top = top_per_offer(s, oi, cj)
ids = list(range(len(S.offers)))
def is_ok(i): return top.get(i, (None, 0))[0] == T[S.offers[i]["offer_id"]]["expected_canonical_variant"]
cand_taus = sorted({round(v[1], 4) for v in top.values()})
tau_auto = next(t for t in cand_taus if (lambda a: len(a) >= 20 and sum(is_ok(i) for i in a) / len(a) >= .995)([i for i in ids if top[i][1] >= t]))
def dec_acc(t):
    c = 0
    for i in ids:
        inc = T[S.offers[i]["offer_id"]]["in_catalog"]; p = top.get(i, (None, 0))[1]
        c += (inc and p >= t and is_ok(i)) or (not inc and p < t)
    return c / len(ids)
grid = [round(x, 2) for x in np.arange(0.05, 0.96, 0.05)]
tau_suggest = max(grid, key=dec_acc)
a = [i for i in ids if top[i][1] >= tau_auto]
thr = dict(tau_auto=tau_auto, tau_suggest=tau_suggest, dev_oof_auto_coverage_pct=round(100 * len(a) / len(ids), 1),
           dev_oof_auto_precision_pct=round(100 * sum(is_ok(i) for i in a) / len(a), 2), dev_oof_auto_n=len(a),
           dev_oof_decision_accuracy_at_tau_suggest=round(100 * dec_acc(tau_suggest), 1),
           rule_tau_auto="smallest Dev-OOF threshold with observed precision >= 99.5% and n >= 20",
           rule_tau_suggest="maximises Dev-OOF decision accuracy (correct suggestion, or abstain on a new product)")
print("thresholds:", thr)

# ---------- (3) freeze ----------
os.makedirs(FZ, exist_ok=True)
if os.path.exists(FZ + r"\config.json"): sys.exit("engine already frozen - not overwriting")
model = HistGradientBoostingClassifier(**HP).fit(X[:, E.feat_index(COLS)], y)
joblib.dump(model, FZ + r"\model.joblib")
src_sha = {f: hashlib.sha256(open(os.path.join(os.path.dirname(__file__), f), "rb").read()).hexdigest() for f in ("engine_v1.py", "features.py")}
cfg = dict(engine="VIA matching engine v1 = M1 identifiers v2 + M6 (text/attributes + FashionSigLIP, learned ranker)",
           frozen_at=time.strftime("%Y-%m-%dT%H:%M:%S"), trained_on="dev only (all dev offers)", candidate_mode=MODE, candidate_k=20,
           features=COLS, learner="sklearn HistGradientBoostingClassifier", hyperparams=HP, thresholds=thr,
           decision_zones={"EXACT_PROPOSAL": "M1 variant match (still requires vendor confirmation)", "DISPUTED": "M1 identifier conflict",
                           "MODEL_PROPOSAL": "brand+MPN resolves model, not variant", "STRONG_SUGGEST": "p_top >= tau_auto (no auto-link)",
                           "SUGGEST": "tau_suggest <= p_top < tau_auto", "ABSTAIN": "p_top < tau_suggest -> provisional reference"},
           auto_link=False, image_model=dict(repo="Marqo/marqo-fashionSigLIP", revision="c56244cc94f92419e8369fa71efdaf403b124ce8",
           files_sha256_manifest="lab/frozen/models-v1.sha256", offline=True), source_sha256=src_sha,
           dev_data_manifest_sha256=hashlib.sha256(open(LAB + r"\frozen\frozen-dev-v1.sha256", "rb").read()).hexdigest())
json.dump(cfg, open(FZ + r"\config.json", "w"), indent=1)
with open(FZ + r"\SHA256SUMS", "w") as f:
    for n in ("model.joblib", "config.json"): f.write(f"{hashlib.sha256(open(os.path.join(FZ, n), 'rb').read()).hexdigest()}  {n}\n")
print("FROZEN:", open(FZ + r"\SHA256SUMS").read())
