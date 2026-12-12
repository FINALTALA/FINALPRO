"""v2 inference on one split (engine side; never opens truth). Output format = v1 predictions (offer_id, zone, p_top, ranked[10]).
Usage: python -I -X utf8 infer_v2.py <split> <model_dir> <out_dir> [<release_dir>]
Phase 7 R1: pinned offline dependencies are verified before v2_core is imported (CX-7-7); with <release_dir> the model and thresholds
must equal the frozen release (CX-7-3); the model sha256 is always logged in meta. R2: split test-locked is REFUSED without
<release_dir>, and a verification record (verify-<split>.json) is written BEFORE any prediction is computed or written. Scores are kept at full precision and the zone is
decided on the full-precision score, as the engine does (CX-7-5). Predictions made before this change rounded p to 5 decimals.
"""
import sys
def _no_truth(event, args):
    if event == "open" and args and isinstance(args[0], (str, bytes)) and "\\truth\\" in str(args[0]).replace("/", "\\"):
        raise PermissionError(f"engine side may not read truth: {args[0]}")
sys.addaudithook(_no_truth)
import json, os, time
import numpy as np, joblib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pins
deps = pins.verify_offline()
from v2_core import V2Split
import datetime
split, mdir, out = sys.argv[1], sys.argv[2], sys.argv[3]
import re
# R3 (CX-7-3): only the approved split names are accepted (no path forms such as ./test-locked, test-locked/, TEST-LOCKED, ../);
# the resolved split directory is also compared with the locked directory, so no equivalent path can skip the release requirement.
if not re.fullmatch(r"validation|test-locked|train/batch-[0-9]+", split): sys.exit(f"REFUSED: unknown split name {split!r}")
_DATA = r"C:\fpwt\VIA-data\lab-v2\data"; _canon = lambda q: os.path.normcase(os.path.realpath(q))
if _canon(os.path.join(_DATA, split)) == _canon(os.path.join(_DATA, "test-locked")) and len(sys.argv) <= 4:
    sys.exit("REFUSED: locked inference requires a frozen release directory (4th argument)")
rel_check = pins.verify_model_against_release(mdir, sys.argv[4]) if len(sys.argv) > 4 else None
model_sha = pins.sha(os.path.join(mdir, "model.joblib"))
os.makedirs(out, exist_ok=True)
json.dump(dict(time=datetime.datetime.now().astimezone().isoformat(timespec="seconds"), stage="verified-before-predicting", split=split,
               model_dir=mdir, model_sha256=model_sha, release_check=rel_check, offline_deps=deps),
          open(os.path.join(out, f"verify-{split.replace('/', '_')}.json"), "w"), indent=1)
cfg = json.load(open(os.path.join(mdir, "config.json"))); model = joblib.load(os.path.join(mdir, "model.joblib"))
ta, ts = cfg["thresholds"]["tau_auto"], cfg["thresholds"]["tau_suggest"]
t0 = time.time(); S = V2Split(split); prep = time.time() - t0; lat = []; tag = split.replace("/", "_")
with open(os.path.join(out, f"predictions-{tag}.jsonl"), "w", encoding="utf-8") as f:
    for i, o in enumerate(S.offers):
        t = time.time(); js, X = S.feats(i); p = model.predict_proba(X)[:, 1]
        order = np.argsort(-p)[:10]; ranked = [(S.CV[js[k]], float(p[k])) for k in order]
        ptop = ranked[0][1] if ranked else 0.0
        zone = "AUTO" if ptop >= ta else ("SUGGEST" if ptop >= ts else "ABSTAIN")
        lat.append((time.time() - t) * 1000)
        f.write(json.dumps(dict(offer_id=o["offer_id"], zone=zone, p_top=ptop, ranked=ranked)) + "\n")
lat.sort()
meta = dict(engine=cfg["engine"], model_dir=mdir, trained_on=cfg["trained_on"], split=split, offers=len(S.offers), catalog_variants=len(S.CV),
            prep_s=round(prep, 1), p50_ms=round(lat[len(lat) // 2], 2), p95_ms=round(lat[int(.95 * len(lat))], 2), thresholds=dict(tau_auto=ta, tau_suggest=ts),
            model_sha256=model_sha, release_check=rel_check, offline_deps=deps, score_precision="full")
json.dump(meta, open(os.path.join(out, f"meta-{tag}.json"), "w"), indent=1); print(json.dumps(meta))
