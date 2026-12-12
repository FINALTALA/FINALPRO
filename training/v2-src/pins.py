"""Pinned offline dependencies (Phase 7 R1, CX-7-7 / CX-7-3). Verified BEFORE v2_core (and thus features.py) is imported.
features.py (v1 copy, imported by v2_core) reads the two taxonomy files at import time, so they are pinned here too.
via-types.json is also pinned in lab/frozen/frozen-dev-v1.sha256; via-colors.json was never pinned before r3 — its hash is
pinned from 2026-12-12 (the same bytes bundled in release r3)."""
import hashlib, json, os
OFFLINE = {
    r"C:\fpwt\VIA-data\tools\via-lab-py\exp\features.py": "416ebee80f11f91d46d1f1e06f627bd299b2f7ffdb88285a3949d5ab3c2b8363",
    r"C:\fpwt\VIA-data\lab\catalog\via-types.json": "dee6f94db0599682e4c24b6786468c72b4a1ca740097825769446d929596ba4e",
    r"C:\fpwt\VIA-data\lab\catalog\via-colors.json": "bb3189aaeaf1a84e5ef096658c86ac3d9af8d0182d6e5a1be42a2ae90a2cd3ee",
}
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
def verify_offline():
    for p, h in OFFLINE.items():
        if sha(p) != h: raise SystemExit(f"REFUSED: pinned offline dependency changed: {p}")
    return dict(OFFLINE)
def verify_model_against_release(model_dir, release_dir):
    """CX-7-3 / CX-7-11: the reference release is verified FIRST (its config.json and model.joblib against the sha256 recorded in
    release.json); then the offline model must be byte-identical to the release model and its thresholds equal to the VERIFIED
    release config. The training config.json itself may differ (the release config carries extra fields)."""
    rel = json.load(open(os.path.join(release_dir, "release.json"), encoding="utf-8"))
    for f in ("config.json", "model.joblib"):
        got = sha(os.path.join(release_dir, f))
        if got != rel["files"][f]: raise SystemExit(f"REFUSED: release {f} changed after freezing ({got} != {rel['files'][f]})")
    got = sha(os.path.join(model_dir, "model.joblib"))
    if got != rel["files"]["model.joblib"]: raise SystemExit(f"REFUSED: {model_dir}/model.joblib {got} != release {rel['files']['model.joblib']}")
    a = json.load(open(os.path.join(model_dir, "config.json")))["thresholds"]; b = json.load(open(os.path.join(release_dir, "config.json")))["thresholds"]
    if (a["tau_auto"], a["tau_suggest"]) != (b["tau_auto"], b["tau_suggest"]): raise SystemExit("REFUSED: thresholds differ from the release")
    return dict(model_sha256=got, release=rel["version"], release_config_sha256=rel["files"]["config.json"],
                release_json_sha256=sha(os.path.join(release_dir, "release.json")),
                thresholds=dict(tau_auto=a["tau_auto"], tau_suggest=a["tau_suggest"]))
