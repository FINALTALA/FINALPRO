"""CX-7-3 / CX-7-11 negative tests on SYNTHETIC release copies (no real model, no locked data).
R3 (CX-7-12): the test takes NO path argument; it creates its own unique folder under a fixed root and removes only that folder.
Usage: python -I -X utf8 test_pins_release.py"""
import hashlib, json, os, shutil, subprocess, sys, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src")); import pins
ROOT = r"C:\fpwt\VIA-data\lab-v2\ai\runs\test-work"; os.makedirs(ROOT, exist_ok=True)
W = tempfile.mkdtemp(prefix="pins-", dir=ROOT)            # owned by this run; nothing that existed before is ever deleted
sha = lambda b: hashlib.sha256(b).hexdigest(); fails = 0
TH = {"tau_auto": 0.9, "tau_suggest": 0.6}
def make(name, model=b"MODEL-A", rcfg=None, mcfg=None, tamper_rcfg=None):
    rd, md = os.path.join(W, name, "release"), os.path.join(W, name, "model"); os.makedirs(rd); os.makedirs(md)
    rc = json.dumps(rcfg or {"version": "syn", "thresholds": TH, "extra": "release-only field"}).encode()
    open(os.path.join(rd, "config.json"), "wb").write(rc); open(os.path.join(rd, "model.joblib"), "wb").write(b"MODEL-A")
    json.dump({"version": "syn", "files": {"config.json": sha(rc), "model.joblib": sha(b"MODEL-A")}}, open(os.path.join(rd, "release.json"), "w"))
    if tamper_rcfg is not None: open(os.path.join(rd, "config.json"), "wb").write(json.dumps(tamper_rcfg).encode())
    open(os.path.join(md, "model.joblib"), "wb").write(model); json.dump({"thresholds": mcfg or TH}, open(os.path.join(md, "config.json"), "w"))
    return md, rd
def expect(name, refused, needle, **kw):
    global fails
    md, rd = make(name, **kw)
    try: r = pins.verify_model_against_release(md, rd); got, msg = False, json.dumps(r)
    except SystemExit as e: got, msg = True, str(e)
    ok = got == refused and (needle in msg)
    print(("PASS " if ok else "FAIL ") + f"{name}: refused={got} :: {msg[:120]}"); fails += not ok
expect("ok_identical", False, "release_config_sha256")
# CX-7-11: reference config changed after freezing, thresholds still EQUAL in both files -> must refuse
expect("release_config_changed_same_thresholds", True, "release config.json changed",
       tamper_rcfg={"version": "syn", "thresholds": TH, "extra": "EDITED"})
expect("release_config_changed_thresholds_matching_model", True, "release config.json changed",
       tamper_rcfg={"version": "syn", "thresholds": {"tau_auto": 0.5, "tau_suggest": 0.4}}, mcfg={"tau_auto": 0.5, "tau_suggest": 0.4})
expect("model_mismatch", True, "model.joblib", model=b"MODEL-B")
expect("threshold_mismatch", True, "thresholds differ", mcfg={"tau_auto": 0.91, "tau_suggest": 0.6})
# CX-7-3: locked inference without a release is refused before anything is read or written
INFER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "infer_v2.py")
for i, sp in enumerate(["test-locked", "./test-locked", "test-locked/", "TEST-LOCKED", "validation/../test-locked", "..\\data\\test-locked",
                        "test-locked\\", "train/../test-locked"]):
    out = os.path.join(W, f"locked-out-{i}")
    p = subprocess.run([sys.executable, "-I", "-X", "utf8", INFER, sp, os.path.join(W, "ok_identical", "model"), out], capture_output=True, text=True)
    msg = (p.stderr + p.stdout)
    # R4 (CX-7-13): the EXACT expected reason per case, so an unrelated refusal (e.g. a pinned dependency) cannot pass
    expected = ("REFUSED: locked inference requires a frozen release" if sp == "test-locked" else f"REFUSED: unknown split name {sp!r}")
    ok = p.returncode != 0 and expected in msg and not os.path.exists(out)
    print(("PASS " if ok else "FAIL ") + f"locked_without_release split={sp!r}: rc={p.returncode} out_dir_created={os.path.exists(out)} :: {msg.strip()[-90:]}"); fails += not ok
shutil.rmtree(W)                                           # only the folder this run created
print(f"cleanup: removed own folder {W}: {not os.path.exists(W)}")
print("RESULT", "PASS" if not fails else f"FAIL ({fails})"); sys.exit(1 if fails else 0)
