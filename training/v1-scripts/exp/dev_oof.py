"""DEV ONLY: out-of-fold predictions of the FROZEN configuration (same features/mode/thresholds/hyperparams),
in the same format as infer.py, so Dev and Validation are evaluated by the same evaluator."""
import json, os, sys
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.model_selection import GroupKFold
sys.path.insert(0, os.path.dirname(__file__))
import engine_v1 as E
LAB = E.LAB; cfg = json.load(open(LAB + r"\frozen\engine-m1m6-v1\config.json")); out = sys.argv[1]; os.makedirs(out, exist_ok=True)
S = E.Split("dev"); T = {t["offer_id"]: t for t in map(json.loads, open(LAB + r"\truth\dev\offers-truth.jsonl", encoding="utf-8"))}
cols = E.feat_index(cfg["features"]); X, y, g, oi, cj = [], [], [], [], []
for i, o in enumerate(S.offers):
    js = S.candidates(i, cfg["candidate_mode"], cfg["candidate_k"]); X.append(S.feats(i, js)[:, cols])
    y += [int(S.CV[j] == T[o["offer_id"]]["expected_canonical_variant"]) for j in js]; g += [T[o["offer_id"]]["group"]] * len(js); oi += [i] * len(js); cj += js
X, y, g, oi, cj = np.vstack(X), np.array(y), np.array(g), np.array(oi), np.array(cj)
p = np.zeros(len(y))
for tr, te in GroupKFold(5).split(X, y, g):
    p[te] = HistGradientBoostingClassifier(**cfg["hyperparams"]).fit(X[tr], y[tr]).predict_proba(X[te])[:, 1]
ta, ts = cfg["thresholds"]["tau_auto"], cfg["thresholds"]["tau_suggest"]
with open(os.path.join(out, "predictions-dev-oof.jsonl"), "w", encoding="utf-8") as f:
    for i, o in enumerate(S.offers):
        ks = np.where(oi == i)[0]; ks = ks[np.argsort(-p[ks])][:10]
        ranked = [(S.CV[cj[k]], round(float(p[k]), 5)) for k in ks]; ptop = ranked[0][1] if ranked else 0.0
        ex_cv, ex_kind, disputed, ex_ref = S.m1_exact(i)
        zone = "EXACT_PROPOSAL" if ex_cv else ("DISPUTED" if disputed else E.decide(ptop, ta, ts))
        f.write(json.dumps(dict(offer_id=o["offer_id"], zone=zone, exact_variant=ex_cv, exact_kind=ex_kind, disputed=disputed,
                                model_proposal_product=ex_ref if ex_kind == "brand_mpn_model_only" else None, p_top=ptop, ranked=ranked)) + "\n")
print("dev OOF predictions written")
