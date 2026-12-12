"""Phase 6 stage D (R3 fixes) — leakage + consistency gate on the PUBLISHED files, manifests, LOCK. Exit 1 on failure.
Per split folder: offers <-> truth one-to-one; image manifest <-> files on disk (folder + name), sha256 recomputed from the
published bytes and equal to the manifest; role matches folder; size-chart role only with the 3 known synthetic hashes and no
real image with those hashes; offers/catalogue reference existing files; in_catalog => expected variant exists AND belongs to
the same record_id (catalog-truth.json); not in_catalog => null and no catalogue variant for that record; references and
visible ids per b13_checks.reference_errors (non-empty images, exactly one main photo per offer and one catalogue image per
variant, each used once; every visible string value compared with the folder's source ids, free-text title fields exempt).
Across splits (test-locked, validation, train = union of all batches): no model group, record or REAL image (recomputed
sha256) in two splits; synthetic size charts shared across splits are reported, not hidden.
Also: shared-image rate on the evaluation pairs, PRELIMINARY per-class coverage counts (model groups with an offer of that kind;
NOT eligible independent models - M defines eligibility in its pre-registered plan), raw-input manifest.
"""
import csv, glob, hashlib, json, os, stat, sys, collections, datetime
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from b13_checks import reference_errors
D = sys.argv[1]
REV = "155003869a7feb0231efc1c1b79a0b2a2fa63fc9"
CHART = set(json.load(open(D + "/work/size-chart-sha256.json")))
folders = ["test-locked", "validation"] + sorted(os.path.relpath(p, D).replace(os.sep, "/") for p in glob.glob(D + "/train/batch-*"))
def split_of(f): return "train" if f.startswith("train/") else f
fails, info, shacache = [], collections.OrderedDict(), {}
def sha(p):
    if p not in shacache:
        h = hashlib.sha256()
        with open(p, "rb") as fh:
            for b in iter(lambda: fh.read(1 << 20), b""): h.update(b)
        shacache[p] = h.hexdigest()
    return shacache[p]

g2s, r2s, real2s, chart2s = (collections.defaultdict(set) for _ in range(4))
rec_group = collections.defaultdict(set)          # record -> groups, over every folder (CX-6-2: one group per record)
ROLES = {"main", "catalog", "size_chart_synthetic"}
seen_offer = {}                                   # offer_id -> (offer json, truth json) for the cross-batch check (CX-6-8)
pairs_info, class_info = {}, {}
for fol in folders:
    sp = split_of(fol); F = f"{D}/{fol}"; T = f"{D}/truth/{fol}"; err = []
    offers = [json.loads(l) for l in open(F + "/offers.jsonl", encoding="utf-8")]
    truth = [json.loads(l) for l in open(T + "/offers-truth.jsonl", encoding="utf-8")]
    oid = [o["offer_id"] for o in offers]; tid = [t["offer_id"] for t in truth]
    if len(set(oid)) != len(oid) or len(set(tid)) != len(tid) or set(oid) != set(tid): err.append("offers and truth are not one-to-one")
    cat = json.load(open(F + "/catalog.json", encoding="utf-8")); ci = json.load(open(F + "/catalog-images.json", encoding="utf-8"))
    ctruth = json.load(open(T + "/catalog-truth.json", encoding="utf-8"))
    cv_ids = [v["canonical_variant_id"] for v in cat["canonical_variants"]]; cp_ids = [c["canonical_product_id"] for c in cat["canonical_products"]]
    if len(set(cv_ids)) != len(cv_ids) or len(set(cp_ids)) != len(cp_ids): err.append("duplicate catalogue ids")
    if {v["canonical_product_id"] for v in cat["canonical_variants"]} - set(cp_ids): err.append("variant points to a missing product")
    cvs = {v["canonical_variant_id"]: v for v in cat["canonical_variants"]}
    if set(cvs) != set(ctruth) or set(cvs) != set(ci): err.append("catalogue variants, catalog-truth and catalog-images differ")
    rec_cv = collections.defaultdict(set)
    for cv, rec in ctruth.items(): rec_cv[rec].add(cv)
    for t in truth:
        cv = t["expected_canonical_variant"]
        if t["in_catalog"]:
            if not cv or cv not in cvs or ctruth.get(cv) != t["record_id"]: err.append(f"in_catalog offer {t['offer_id']} without a matching variant"); break
        elif cv is not None or rec_cv.get(t["record_id"]): err.append(f"out-of-catalogue offer {t['offer_id']} has a variant"); break
    # images: manifest <-> disk, recomputed sha
    man = list(csv.DictReader(open(T + "/image-manifest.csv", encoding="utf-8")))
    keys = [(m["folder"], m["opaque"]) for m in man]
    if len(set(keys)) != len(keys): err.append("duplicate image-manifest rows")
    if {m["role"] for m in man} - ROLES: err.append(f"unknown image roles {sorted({m['role'] for m in man} - ROLES)}")
    mrow = {(m["folder"], m["opaque"]): m for m in man}
    trow = {t["offer_id"]: t for t in truth}
    stores = json.load(open(F + "/stores.json", encoding="utf-8")); suppliers = json.load(open(F + "/suppliers.json", encoding="utf-8"))
    err += reference_errors(offers, truth, ci, ctruth, man, cat, stores, suppliers)   # CX-6-11 + CX-6-5 (shared with b13b)
    recs_with_offer = {t["record_id"] for t in truth}
    if set(ctruth.values()) - recs_with_offer: err.append("catalogue record without any offer")
    for t in truth: rec_group[t["record_id"]].add(t["group"])
    if fol.startswith("train/"):
        olines = {o["offer_id"]: json.dumps(o, sort_keys=True) for o in offers}
        for o_id, line in olines.items():
            tl = json.dumps(trow[o_id], sort_keys=True)
            if o_id in seen_offer and seen_offer[o_id] != (line, tl): err.append(f"offer {o_id} differs between batches"); break
            seen_offer[o_id] = (line, tl)
    disk = {(sub, os.path.basename(p)) for sub in ("images", "catalog-images") for p in glob.glob(f"{F}/{sub}/*")}
    mset = {(m["folder"], m["opaque"]) for m in man}
    if disk != mset: err.append(f"manifest vs disk differ ({len(disk - mset)} unlisted, {len(mset - disk)} missing)")
    ids = {m["itemId"] for m in man if m["itemId"]}
    for m in man:
        p = f"{F}/{m['folder']}/{m['opaque']}"
        if not os.path.exists(p): continue
        h = sha(p)
        if h != m["sha256"]: err.append(f"sha mismatch {m['folder']}/{m['opaque']}"); break
        role_ok = (m["role"] == "catalog") == (m["folder"] == "catalog-images")
        if not role_ok: err.append(f"role/folder mismatch {m['opaque']}"); break
        if m["role"] == "size_chart_synthetic":
            if h not in CHART: err.append(f"size chart with unknown hash {m['opaque']}"); break
            chart2s[h].add(sp)
        else:
            if h in CHART: err.append(f"real image equals a synthetic chart {m['opaque']}"); break
            real2s[h].add(sp)
        if os.path.splitext(m["opaque"])[0] in ids: err.append("image name equals a source itemId"); break
    present_i = {n for s_, n in disk if s_ == "images"}; present_c = {n for s_, n in disk if s_ == "catalog-images"}
    if any(i not in present_i for o in offers for i in o["images"]) or any(i not in present_c for v in ci.values() for i in v):
        err.append("referenced image missing")
    # visible-id scan over EVERY engine-visible file: no "glami" text, and no id-like field equal to a source itemId or label
    vis = "".join(open(f"{F}/{x}", encoding="utf-8").read() for x in ("offers.jsonl", "catalog.json", "catalog-images.json", "stores.json", "suppliers.json"))
    if "glami:" in vis.lower() or "glami-em" in vis.lower(): err.append("source record ids visible to the engine")
    for t in truth: g2s[t["group"]].add(sp); r2s[t["record_id"]].add(sp)
    # evaluation pairs: offer->its catalogue variant, and offer<->offer of the same record; share = identical real image bytes
    img_sha = {m["opaque"]: m["sha256"] for m in man if m["role"] != "size_chart_synthetic"}
    osha = {o["offer_id"]: {img_sha[i] for i in o["images"] if i in img_sha} for o in offers}
    csha = {cv: {img_sha[i] for i in v if i in img_sha} for cv, v in ci.items()}
    oc = [(bool(osha[t["offer_id"]] & csha[t["expected_canonical_variant"]])) for t in truth if t["in_catalog"]]
    byrec = collections.defaultdict(list)
    for t in truth: byrec[t["record_id"]].append(t["offer_id"])
    oo = [bool(osha[a] & osha[b]) for v in byrec.values() for i, a in enumerate(v) for b in v[i + 1:]]
    pairs_info[fol] = dict(offer_catalog_pairs=len(oc), offer_catalog_shared_image=sum(oc),
                           offer_offer_pairs=len(oo), offer_offer_shared_image=sum(oo))
    if fol == "test-locked":
        ot = {t["offer_id"]: t for t in truth}; cl = collections.defaultdict(set)
        cps = {c["canonical_product_id"]: c for c in cat["canonical_products"]}
        for o in offers:
            t = ot[o["offer_id"]]
            if not t["in_catalog"]: cl["out_of_catalogue (FMR negatives)"].add(t["group"]); continue
            v = cvs[t["expected_canonical_variant"]]; cl["visual+text (in catalogue)"].add(t["group"])
            if o["barcode"] and o["barcode"] == v["gtin"] and t["barcode_kind"] == "global_ok": cl["(a) GLOBAL GTIN - synthetic"].add(t["group"])
            cpb = cps[v["canonical_product_id"]]["brand"]
            if o["mpn"] and v["mpn"] and o["brand"] and cpb and o["brand"].lower() == cpb.lower() \
               and o["mpn"].replace("-", "") == v["mpn"].replace("-", ""): cl["(b-partial) brand+MPN, no colour/size - derived"].add(t["group"])
            if o["supplier_code"] and any(s_["code"] == o["supplier_code"] and s_["supplier_id"] == o["supplier_id"] and s_["verified"]
                                          for s_ in v["supplier_codes"]): cl["(c) verified supplier id+code - synthetic"].add(t["group"])
            if not t["image_shared_in_label"]: cl["no shared photo in label"].add(t["group"])
        class_info = {k: len(v) for k, v in sorted(cl.items())}
    info[fol] = dict(offers=len(offers), catalogue_variants=len(cvs), images=len(disk), errors=err[:3])
    fails += [f"{fol}: {e}" for e in err]
multi = [r_ for r_, g_ in rec_group.items() if len(g_) > 1]
info["records in more than one group"] = len(multi)
if multi: fails.append(f"{len(multi)} records in more than one group")
for name, d in (("model groups", g2s), ("records", r2s), ("real images (recomputed sha256)", real2s)):
    cross = [k for k, v in d.items() if len(v) > 1]
    info[f"{name} in two splits"] = len(cross)
    if cross: fails.append(f"{len(cross)} {name} in two splits")
info["synthetic size charts present in splits (intended, sha256-only evidence test)"] = {h[:12]: sorted(v) for h, v in chart2s.items()}
info["evaluation pairs (shared image = identical real bytes)"] = pairs_info
info["test-locked PRELIMINARY coverage counts per evidence class (model groups; not M's eligible-model counts)"] = class_info
info["result"] = "PASS" if not fails else "FAIL"; info["fails"] = fails[:20]
os.makedirs(D + "/MANIFEST", exist_ok=True)
for p in glob.glob(D + "/MANIFEST/*"): os.chmod(p, 0o666); os.remove(p)
json.dump(info, open(D + "/MANIFEST/leakage-report.json", "w"), indent=1)
print(json.dumps(info, indent=1))
if fails: sys.exit(1)

stamp = datetime.datetime.now().isoformat(timespec="seconds")
def write_manifest(name, roots):
    lines = []
    for root in roots:
        for p in sorted(glob.glob(f"{D}/{root}/**/*", recursive=True)):
            if os.path.isfile(p) and os.path.basename(p) != "LOCK":
                lines.append(f"{sha(p)}  {os.path.relpath(p, D).replace(os.sep, '/')}")
    open(f"{D}/MANIFEST/{name}.sha256", "w").write("\n".join(lines) + "\n"); return len(lines)
for fol in folders:
    info[f"manifest {fol}"] = write_manifest(fol.replace("/", "_"), [fol])
    info[f"manifest truth {fol}"] = write_manifest("truth_" + fol.replace("/", "_"), [f"truth/{fol}"])
raw = [f"raw/glami-em/{x}" for x in ("LICENSE", "README.md", "items_train.csv", "items_test.csv", "groups_5.csv")] + \
      sorted(os.path.relpath(p, D).replace(os.sep, "/") for p in glob.glob(D + "/raw/glami-em/images/*.parquet")) + \
      ["raw/glami-em/images/EXPECTED-sha256.txt", "work/image-index.csv"]
open(D + "/MANIFEST/raw-inputs.sha256", "w").write(f"# GLAMI-EM Hub revision {REV}\n" + "\n".join(f"{sha(D + '/' + p)}  {p}" for p in raw) + "\n")
lock = (f"LOCKED {stamp}\nThe locked test (data/test-locked + data/truth/test-locked) is frozen. Never used for training, thresholds\n"
        f"or tuning. Track M opens truth/test-locked ONLY in its one pre-registered final run.\n"
        f"test-locked.sha256 {sha(D + '/MANIFEST/test-locked.sha256')}\ntruth_test-locked.sha256 {sha(D + '/MANIFEST/truth_test-locked.sha256')}\n")
for p in (f"{D}/test-locked/LOCK", f"{D}/truth/test-locked/LOCK"):
    if os.path.exists(p): os.chmod(p, 0o666)
    open(p, "w").write(lock)
for p in glob.glob(f"{D}/test-locked/**/*", recursive=True) + glob.glob(f"{D}/truth/test-locked/**/*", recursive=True):
    if os.path.isfile(p): os.chmod(p, stat.S_IREAD)
print("manifests + LOCK written", stamp)
