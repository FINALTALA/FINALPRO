"""Phase 6 stage C (R1 fixes) — emit splits in the D-from-M-1 layout + hidden truth + tagged synthetic layer.
data/test-locked/, data/validation/, data/train/batch-NNNN/  (offers.jsonl catalog.json catalog-images.json images/
                                                              catalog-images/ suppliers.json stores.json READY)
data/truth/<same path>/  offers-truth.jsonl catalog-truth.json image-manifest.csv
Train batches (500/1,000/2,000/4,000/6,000/8,000) are INDEPENDENT seeded draws of model groups from the 8,000 train groups
(per D-from-M-1 #4); images are hard links to the same bytes. Every per-group / per-label decision is seeded from the group
or label id, so a group looks the same in every batch.
Provenance values are exactly real | derived | synthetic, one key per present field; details in provenance_note.
Synthetic noise always takes a value from ANOTHER label. JSON is written with allow_nan=False.
"""
import csv, hashlib, json, os, random, shutil, sys, collections
import pandas as pd
from PIL import Image, ImageDraw
sys.path.insert(0, r"C:\fpwt\VIA-data\tools\via-lab-py\catalog")
from common import VIA_TYPES

D = sys.argv[1]; SEED = 20261211; SALT = "via-lab-v2-glami"
LANG = {"bg": "bg", "cz": "cs", "sk": "sk", "hr": "hr", "si": "sl", "ro": "ro", "hu": "hu", "gr": "el", "lv": "lv",
        "lt": "lt", "it": "it", "ee": "et", "pl": "pl"}
CUR = {"bg": "BGN", "cz": "CZK", "hu": "HUF", "ro": "RON", "pl": "PLN"}
items = pd.read_parquet(D + "/work/stage-b-items.parquet")
items = items.astype(object).where(items.notna(), None)
labs = pd.read_parquet(D + "/work/stage-a-labels.parquet").set_index("label")
labs = labs.astype(object).where(labs.notna(), None)

def rnd(*k): return random.Random(f"{SEED}|" + "|".join(map(str, k)))
def oid(prefix, x): return prefix + hashlib.sha256(f"{SALT}|{prefix}|{x}".encode()).hexdigest()[:12]
def gtin13(body12):
    s = sum(int(d) * (3 if i % 2 else 1) for i, d in enumerate(body12)); return body12 + str((10 - s % 10) % 10)

SUPPLIERS = [{"supplier_id": f"SUP{i}", "name": n, "verified": i <= 3} for i, n in
             enumerate(["الشرق للتوريد", "Gulf Trading", "مؤسسة النخبة", "Balkan Wholesale", "دار الأزياء", "Adria Supply"], 1)]
VERIFIED = {s["supplier_id"] for s in SUPPLIERS if s["verified"]}

# per-label synthetic facts (decided once, globally unique)
LAB_GTIN, LAB_SUP, used = {}, {}, set()
for L in sorted(items.label.unique()):
    r = rnd("lab", L)
    if r.random() < 0.35:
        while True:
            g = gtin13("15" + "".join(str(r.randint(0, 9)) for _ in range(10)))
            if g not in used: used.add(g); LAB_GTIN[L] = g; break
    if r.random() < 0.25:
        s = r.choice(SUPPLIERS)["supplier_id"]
        LAB_SUP[L] = (s, f"{s}-{hashlib.sha256(f'{SALT}|sup|{L}'.encode()).hexdigest()[:8].upper()}")
assert len(set(c for _, c in LAB_SUP.values())) == len(LAB_SUP), "supplier codes not unique"

CHARTS = []
for k in range(3):
    im = Image.new("RGB", (200, 240), "white"); dr = ImageDraw.Draw(im)
    for row in range(8): dr.line([(10, 30 + row * 25), (190, 30 + row * 25)], fill=(120, 120, 120))
    dr.text((20, 8), f"SIZE CHART {k + 1}", fill="black")
    p = f"{D}/work/size-chart-{k + 1}.png"
    if os.path.exists(p): os.chmod(p, 0o666)          # hard links into the read-only locked split share the attribute
    im.save(p); CHARTS.append(p)
CHART_SHA = [hashlib.sha256(open(p, "rb").read()).hexdigest() for p in CHARTS]
json.dump(CHART_SHA, open(D + "/work/size-chart-sha256.json", "w"))

# CX-6-8: every offer's synthetic facts (chart, barcode, supplier, noise) are decided ONCE from its whole split (the 8,000
# train groups for every batch), so an offer is identical in every learning-curve batch (checked in b13).
DECIDED = {}
for sp_name in ("test-locked", "validation", "train"):
    sp_items = items[items.split == sp_name]
    sp_labels = sorted(sp_items.label.unique())
    gt_pool = [LAB_GTIN[x] for x in sp_labels if x in LAB_GTIN]
    sc_pool = [LAB_SUP[x] for x in sp_labels if x in LAB_SUP]
    for r in sp_items.itertuples():
        L = r.label; rr = rnd("off", r.itemId); noise = []; chart = None
        if rr.random() < 0.03: chart = rr.randrange(3); noise.append("shared_size_chart")
        barcode = kind = scope = None
        other_gt = [x for x in gt_pool if x != LAB_GTIN.get(L)]
        if L in LAB_GTIN and rr.random() < 0.6:
            barcode, kind, scope = LAB_GTIN[L], "global_ok", "GLOBAL"
            if rr.random() < 0.04:
                barcode = barcode[:-1] + str((int(barcode[-1]) + rr.randint(1, 9)) % 10); kind = "bad_check_digit"; noise.append("barcode_bad_check")
        elif rr.random() < 0.015 and other_gt:
            barcode, kind, scope = rr.choice(other_gt), "conflicting_other_label", "GLOBAL"; noise.append("barcode_conflict")
        elif rr.random() < 0.10:
            barcode, kind, scope = gtin13("2" + "".join(str(rr.randint(0, 9)) for _ in range(11))), "store_internal", "STORE"
        sup = None
        other_sc = [x for x in sc_pool if x != LAB_SUP.get(L)]
        if L in LAB_SUP and rr.random() < 0.7: sup = LAB_SUP[L]
        elif rr.random() < 0.02 and other_sc: sup = rr.choice(other_sc); noise.append("supplier_code_other_label")
        DECIDED[r.itemId] = dict(chart=chart, barcode=barcode, kind=kind, scope=scope, sup=sup, noise=noise)

def link(src, dst):
    try: os.link(src, dst)
    except OSError: shutil.copyfile(src, dst)

def build(name, groups):
    sub = items[items.model_group.isin(groups)]
    folder, tfolder = f"{D}/{name}", f"{D}/truth/{name}"
    for f in (folder, tfolder):
        if os.path.exists(f):
            for root, _, files in os.walk(f):
                for x in files: os.chmod(os.path.join(root, x), 0o666)
            shutil.rmtree(f)                          # our own earlier output only (deterministic rebuild)
        os.makedirs(f)
    os.makedirs(folder + "/images"); os.makedirs(folder + "/catalog-images")
    labels_here = sorted(sub.label.unique())
    cps, cvs, cat_imgs, cat_truth, offers, truth, man = [], [], {}, {}, [], [], []
    noise_n = collections.Counter()
    for g in sorted(groups):
        gl = sub[sub.model_group == g]
        if gl.empty: continue
        in_cat = rnd("cat", g).random() < 0.7
        first = labs.loc[gl.label.iloc[0]]; cp = oid("cp_", g)
        if in_cat:
            cps.append(dict(canonical_product_id=cp, brand=first.brand, is_no_brand=first.brand is None,
                            model_name=first.model_code, via_type=first.via_type, audience=first.audience))
        for L, ll in gl.groupby("label"):
            lr = labs.loc[L]; cv = oid("cv_", L) if in_cat else None
            ll = ll.sort_values("itemId").sample(frac=1, random_state=rnd("ord", L).randint(0, 2**31))
            if in_cat:
                c = ll.iloc[0]; ll = ll.iloc[1:]
                fn = oid("ci_", c.itemId) + os.path.splitext(c.file)[1]
                link(f"{D}/work/img/{c.file}", f"{folder}/catalog-images/{fn}")
                cat_imgs[cv] = [fn]; cat_truth[cv] = f"glami:{L}"
                sc = LAB_SUP.get(L)
                cvs.append(dict(canonical_variant_id=cv, canonical_product_id=cp,
                                structural_attributes={"color": None, "size": None, "size_system": None},
                                mpn=lr.model_code, gtin=LAB_GTIN.get(L),
                                supplier_codes=[{"supplier_id": sc[0], "code": sc[1], "verified": sc[0] in VERIFIED}] if sc else []))
                man.append(dict(opaque=fn, folder="catalog-images", role="catalog", itemId=c.itemId, label=L, sha256=c.sha256))
            for r in ll.itertuples():
                dd = DECIDED[r.itemId]; o = oid("of_", r.itemId); noise = list(dd["noise"])
                fn = oid("im_", r.itemId) + os.path.splitext(r.file)[1]
                link(f"{D}/work/img/{r.file}", f"{folder}/images/{fn}")
                imgs = [fn]; man.append(dict(opaque=fn, folder="images", role="main", itemId=r.itemId, label=L, sha256=r.sha256))
                if dd["chart"] is not None:
                    k = dd["chart"]; cf = f"{oid('sc_', r.itemId)}.png"
                    link(CHARTS[k], f"{folder}/images/{cf}"); imgs.append(cf)
                    man.append(dict(opaque=cf, folder="images", role="size_chart_synthetic", itemId="", label="", sha256=CHART_SHA[k]))
                barcode, kind, scope, sup = dd["barcode"], dd["kind"], dd["scope"], dd["sup"]
                for n_ in noise: noise_n[n_] += 1
                codes = [c for c in (r.codes or "").split("|") if c]
                brand = lr.brand if (lr.brand and lr.brand.lower() in r.title.lower()) else None
                vt = lr.via_type
                tname = VIA_TYPES[vt]["nameAr"].split(" / ")[0]
                price = float(r.price) if r.price is not None else None
                offers.append(dict(offer_id=o, store_id=f"G-{r.geo.upper()}", supplier_id=sup[0] if sup else None,
                                   supplier_code=sup[1] if sup else None, seller_sku=f"G-{r.geo.upper()}-{o[3:9].upper()}",
                                   barcode=barcode, gtin_scope=scope, mpn=codes[0] if codes else None, brand=brand,
                                   title_ar=" ".join(x for x in (tname, brand) if x), title_en=None,
                                   title_src=r.title, title_lang=LANG.get(r.geo, r.geo), via_type=vt, audience=lr.audience,
                                   colour=None, size=None, size_system=None, condition="NEW", price=price,
                                   currency=CUR.get(r.geo, "EUR"), images=imgs))
                prov = {"title_src": "real", "price": "real", "currency": "derived", "title_lang": "derived", "store_id": "derived",
                        "via_type": "derived", "audience": "derived", "title_ar": "synthetic", "seller_sku": "synthetic",
                        "condition": "synthetic"}
                for i_, nm in enumerate(imgs): prov[f"images[{i_}]"] = "synthetic" if i_ > 0 else "real"
                if brand: prov["brand"] = "derived"
                if codes: prov["mpn"] = "derived"
                if barcode: prov["barcode"] = "synthetic"; prov["gtin_scope"] = "synthetic"
                if sup: prov["supplier_id"] = "synthetic"; prov["supplier_code"] = "synthetic"
                note = {"store_id": "GLAMI country site", "currency": "from the country site (EUR where the site uses the euro)",
                        "title_lang": "language of the country site", "condition": "assumed NEW (GLAMI lists new goods)",
                        "via_type": "label majority of title type words",
                        "audience": "GLAMI department id", "label": "GLAMI label (audited noise, see LABEL-AUDIT.md)"}
                if codes: note["mpn"] = "code extracted from the real title"
                if "shared_size_chart" in noise: note["images[1]"] = "synthetic size chart shared across models"
                truth.append(dict(offer_id=o, record_id=f"glami:{L}", group=g, source="GLAMI-EM", in_catalog=bool(in_cat),
                                  expected_canonical_variant=cv, barcode_kind=kind, noise=noise,
                                  image_shared_in_label=bool(r.image_shared_in_label), provenance=prov, provenance_note=note))
    rnd("shuffle", name).shuffle(offers)
    dump = lambda p, o: json.dump(o, open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=0, allow_nan=False)
    with open(folder + "/offers.jsonl", "w", encoding="utf-8") as f:
        for o in offers: f.write(json.dumps(o, ensure_ascii=False, allow_nan=False) + "\n")
    dump(folder + "/catalog.json", {"canonical_products": cps, "canonical_variants": cvs})
    dump(folder + "/catalog-images.json", cat_imgs)
    dump(folder + "/suppliers.json", SUPPLIERS)
    dump(folder + "/stores.json", [{"store_id": f"G-{s.upper()}", "name": f"GLAMI {s.upper()}", "country": s}
                                   for s in sorted(sub.geo.unique())])
    with open(tfolder + "/offers-truth.jsonl", "w", encoding="utf-8") as f:
        for t in truth: f.write(json.dumps(t, ensure_ascii=False, allow_nan=False) + "\n")
    dump(tfolder + "/catalog-truth.json", cat_truth)
    with open(tfolder + "/image-manifest.csv", "w", newline="", encoding="utf-8") as f:
        cw = csv.DictWriter(f, fieldnames=["opaque", "folder", "role", "itemId", "label", "sha256"]); cw.writeheader(); cw.writerows(man)
    open(folder + "/READY", "w").write("built by b12_stage_c.py seed 20261211\n")
    return dict(model_groups=len(set(sub.model_group)), labels=len(labels_here), offers=len(offers),
                in_catalog_groups=len(cps), canonical_variants=len(cvs),
                offers_global_gtin_ok=sum(t["barcode_kind"] == "global_ok" for t in truth),
                offers_store_barcode=sum(t["barcode_kind"] == "store_internal" for t in truth),
                offers_with_supplier=sum(1 for o in offers if o["supplier_id"]),
                offers_verified_supplier=sum(1 for o in offers if o["supplier_id"] in VERIFIED),
                noise=dict(noise_n), multi_country_labels=int((sub.groupby("label").geo.nunique() >= 2).sum()))

summary = collections.OrderedDict()
for name in ("test-locked", "validation"):
    summary[name] = build(name, sorted(items[items.split == name].model_group.unique()))
train_groups = sorted(items[items.split == "train"].model_group.unique())
for f in ("train/pool", "truth/train/pool"):            # superseded R0 layout (our own output)
    if os.path.exists(f"{D}/{f}"): shutil.rmtree(f"{D}/{f}")
if os.path.exists(f"{D}/train/curve.json"): os.remove(f"{D}/train/curve.json")
for n in (500, 1000, 2000, 4000, 6000, 8000):
    if n > len(train_groups): continue
    draw = sorted(random.Random(f"{SEED}|batch|{n}").sample(train_groups, n))
    summary[f"train/batch-{n:04d}"] = build(f"train/batch-{n:04d}", draw)
json.dump(summary, open(D + "/work/stage-c-report.json", "w"), indent=1)
print(json.dumps(summary, indent=1))
