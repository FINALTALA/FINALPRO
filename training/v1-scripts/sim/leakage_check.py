"""Leakage / separation check (must pass before any engine run on dev/validation).
- no identity group in two splits; no locked-bucket group in the pilot
- no source image (SHA-256 or near-duplicate pHash) shared by records in different splits
- no (brand, model, normalised title) triple in two splits
- engine-visible files contain no source ids (item ids, zip member names, record ids) and images are opaque
Writes lab/splits/split-manifest.csv (+ SHA-256) and lab/splits/leakage-report.json. Exit 1 on failure.
"""
import csv, glob, hashlib, json, os, re, sys
from collections import defaultdict
import imagehash
from PIL import Image
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "catalog"))
from common import norm, bucket, split_of, SPLIT_SALT, LOCKED_MAX, DEV_MAX

LAB = r"C:\fpwt\VIA-data\lab"; os.makedirs(LAB + r"\splits", exist_ok=True)
fails, info = [], {}
recs = []
for sp in ("dev", "validation"):
    for r in json.load(open(fr"{LAB}\truth\{sp}\source-records.json", encoding="utf-8")): r["split"] = sp; recs.append(r)

# 1. groups
g2s = defaultdict(set)
for r in recs: g2s[r["group"]].add(r["split"])
cross = [g for g, s in g2s.items() if len(s) > 1]
if cross: fails.append(f"{len(cross)} groups in two splits")
u2s = defaultdict(set)
for r in recs: u2s[r["split_unit"]].add(r["split"])
cross_u = [u for u, s in u2s.items() if len(s) > 1]
if cross_u: fails.append(f"{len(cross_u)} split units in two splits")
locked_src = [r for r in recs if split_of(r["orig_group"]) == "locked"]
if locked_src: fails.append(f"{len(locked_src)} records whose original group is in the LOCKED bucket")
info["split_units"] = len(u2s)
info["records_moved_by_split_unit_rule"] = sum(1 for r in recs if split_of(r["orig_group"]) != r["split"])
info["groups"] = len(g2s); info["records"] = len(recs)

# 2. source images: exact + near-duplicate across splits
man = list(csv.DictReader(open(LAB + r"\truth\image-manifest.csv", encoding="utf-8")))
rec_split = {r["record_id"]: r["split"] for r in recs}
ph, sha_split = [], defaultdict(set)
for m in man:
    sp = rec_split.get(m["record_id"])
    if not sp: continue
    sha_split[m["sha256"]].add(sp)
    ph.append((imagehash.phash(Image.open(os.path.join(LAB, "sources", "images", m["opaque"]))), sp, m["record_id"], m["opaque"]))
exact_cross = sum(1 for s in sha_split.values() if len(s) > 1)
near_cross, near_same = [], []
for i in range(len(ph)):
    for j in range(i + 1, len(ph)):
        if ph[i][2] != ph[j][2] and ph[i][0] - ph[j][0] <= 4:
            (near_cross if ph[i][1] != ph[j][1] else near_same).append((ph[i][2], ph[j][2], ph[i][0] - ph[j][0]))
if exact_cross: fails.append(f"{exact_cross} identical images across splits")
if near_cross: fails.append(f"{len(near_cross)} near-duplicate image pairs across splits")
info.update(source_images=len(ph), near_duplicate_pairs_same_split=len(near_same), near_duplicate_examples=near_same[:5],
            near_duplicate_pairs_cross_split=len(near_cross))

# 3. (brand, model, title) triples
tri = defaultdict(set)
for sp in ("dev", "validation"):
    cat = json.load(open(fr"{LAB}\data\{sp}\catalog.json", encoding="utf-8"))
    for p in cat["canonical_products"]: tri[(norm(p["brand"]), norm(p["model_name"]))].add(sp)
tri_cross = [k for k, s in tri.items() if len(s) > 1]
if tri_cross: fails.append(f"{len(tri_cross)} (brand, model) pairs in both splits")
info["brand_model_cross_split"] = [list(k) for k in tri_cross[:5]]

# 4. engine-visible files carry no source identifiers; image names opaque
pat = re.compile(r"abo:|shf:|station[0-9]/|labels_20|front_20|back_20|brand_20|B0[0-9A-Z]{8}")
for sp in ("dev", "validation"):
    for f in glob.glob(fr"{LAB}\data\{sp}\*.json*") + glob.glob(fr"{LAB}\data\{sp}\scenarios\*.json"):
        hits = pat.findall(open(f, encoding="utf-8").read())
        if hits: fails.append(f"source identifiers in {os.path.basename(f)} ({sp}): {sorted(set(hits))[:3]}")
    names = os.listdir(fr"{LAB}\data\{sp}\images")
    if any(not re.fullmatch(r"[0-9a-f]{16}\.jpg", n) for n in names): fails.append(f"non-opaque image names in {sp}")
    exif = sum(1 for n in names[:200] if Image.open(fr"{LAB}\data\{sp}\images\{n}").getexif())
    if exif: fails.append(f"{exif} images with EXIF in {sp}")

# split manifest (+ hash) — recorded in the plan before any engine run
rows = sorted({(r["split_unit"], r["group"], r["orig_group"], r["split"], bucket(r["orig_group"])) for r in recs})
with open(LAB + r"\splits\split-manifest.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f); w.writerow(["split_unit", "identity_group", "orig_group", "split", "orig_bucket"]); w.writerows(rows)
sha = hashlib.sha256(open(LAB + r"\splits\split-manifest.csv", "rb").read()).hexdigest()
rep = dict(ok=not fails, failures=fails, rule=dict(salt=SPLIT_SALT, locked_buckets=f"0-{LOCKED_MAX-1}", dev=f"{LOCKED_MAX}-{DEV_MAX-1}",
           validation=f"{DEV_MAX}-99"), split_manifest_sha256=sha, **info)
json.dump(rep, open(LAB + r"\splits\leakage-report.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1, default=str)
print(json.dumps({k: v for k, v in rep.items() if k != "near_duplicate_examples"}, ensure_ascii=False, default=str))
sys.exit(0 if not fails else 1)
