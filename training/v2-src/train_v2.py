"""Train v2 (PREREG-v2 E1) on one TRAIN batch; thresholds by the pre-registered rule on group 5-fold out-of-fold scores.
Reads train truth only (never validation/locked truth).
Usage: python -I -X utf8 train_v2.py <train/batch-NNNN> <out_model_dir>
"""
import json, os, sys, time, hashlib
import numpy as np, joblib
from sklearn.ensemble import HistGradientBoostingClassifier
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from v2_core import V2Split, FEATS, DATA
batch, out = sys.argv[1], sys.argv[2]
assert batch.startswith("train/"), "v2 is trained on train batches only"
os.makedirs(out, exist_ok=True)
Z = 1.6448536269514722
HP = dict(max_iter=400, learning_rate=0.06, max_leaf_nodes=31, l2_regularization=1.0, random_state=7)

t0 = time.time(); S = V2Split(batch); prep = time.time() - t0
truth = {t["offer_id"]: t for t in (json.loads(l) for l in open(os.path.join(DATA, "truth", batch, "offers-truth.jsonl"), encoding="utf-8"))}
Xs, ys, gs, js_all, gold = [], [], [], [], []
t1 = time.time()
for i, o in enumerate(S.offers):
    js, X = S.feats(i); t = truth[o["offer_id"]]
    y = np.array([S.CV[j] == t["expected_canonical_variant"] for j in js], dtype=np.int8)
    Xs.append(X); ys.append(y); gs.append(t["group"]); js_all.append(js); gold.append(t["expected_canonical_variant"])
feat_s = time.time() - t1
groups = sorted(set(gs)); rng = np.random.default_rng(20261212); fold_of = dict(zip(groups, rng.permutation(len(groups)) % 5))
fo = np.array([fold_of[g] for g in gs])
cand_recall = np.mean([y.any() for y, g in zip(ys, gold) if g is not None])

def fit(idx):
    m = HistGradientBoostingClassifier(**HP)
    m.fit(np.concatenate([Xs[i] for i in idx]), np.concatenate([ys[i] for i in idx])); return m
ptop = np.zeros(len(Xs)); top_ok = np.zeros(len(Xs), bool)
for f in range(5):
    m = fit(np.where(fo != f)[0])
    for i in np.where(fo == f)[0]:
        p = m.predict_proba(Xs[i])[:, 1]; k = int(np.argmax(p)); ptop[i] = p[k]
        top_ok[i] = gold[i] is not None and S.CV[js_all[i][k]] == gold[i]

import thresholds as TH                       # Phase 7 R1 (CX-7-5): exact cut points, tau_suggest <= tau_auto, accuracy at final t
inc = np.array([g is not None for g in gold]); _th = TH.choose(ptop, top_ok, inc)
tau_auto = _th["tau_auto"] if _th["tau_auto"] is not None else 1.01; tau_suggest = _th["tau_suggest"]
best = (_th["decision_accuracy_at_tau_suggest"], tau_suggest)
model = fit(np.arange(len(Xs)))
joblib.dump(model, os.path.join(out, "model.joblib"))
auto_mask = ptop >= tau_auto
info = dict(engine="via-engine-v2 (E1: v2_core features + HistGradientBoosting)", trained_on=batch, offers=len(Xs),
            groups=len(groups), pairs=int(sum(len(y) for y in ys)), features=FEATS, hyperparams=HP,
            candidate_recall_in_catalogue_pct=round(100 * float(cand_recall), 2),
            thresholds=dict(tau_auto=tau_auto, tau_suggest=tau_suggest,
                            rule_tau_auto="smallest OOF threshold with Wilson one-sided 95% lower precision >= 99% and n >= 100",
                            rule_tau_suggest="maximises OOF decision accuracy over exact cut points <= tau_auto (thresholds.py)"),
            oof=dict(auto_n=int(auto_mask.sum()), auto_coverage_pct=round(100 * float(auto_mask.mean()), 2),
                     auto_precision_pct=round(100 * float(top_ok[auto_mask].mean()), 3) if auto_mask.any() else None,
                     top1_in_catalogue_pct=round(100 * float(top_ok[inc].mean()), 2), decision_accuracy_pct=round(100 * best[0], 2)),
            timing_s=dict(prep=round(prep, 1), features=round(feat_s, 1), total=round(time.time() - t0, 1)),
            source_sha256={f: hashlib.sha256(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), f), "rb").read()).hexdigest()
                           for f in ("v2_core.py", "train_v2.py")})
json.dump(info, open(os.path.join(out, "config.json"), "w"), indent=1); print(json.dumps(info, indent=1))
if os.environ.get("V2_DUMP_OOF"):           # error analysis on TRAIN out-of-fold scores only
    with open(os.path.join(out, "oof.jsonl"), "w", encoding="utf-8") as h:
        for i, o in enumerate(S.offers):
            h.write(json.dumps(dict(offer_id=o["offer_id"], group=gs[i], in_catalog=gold[i] is not None, p_top=float(ptop[i]),
                                    top_ok=bool(top_ok[i]), auto=bool(ptop[i] >= tau_auto))) + "\n")
