"""VIA lab simulator v1 (pilot): stores, suppliers, branches, offers, catalog state, Excel files,
concurrency scenarios and HIDDEN ground truth, per split (dev / validation). Deterministic (seed).

Inputs : lab/catalog/pilot-abo.json, pilot-shf.json, lab/truth/image-manifest.csv, catalog/via-types.json
Outputs: lab/data/<split>/...  (what the engine/app may see)
         lab/truth/<split>/... (evaluator only — never loaded into any DB, never read by the engine)
Every generated field carries a provenance tag in the truth: real | real-edited | derived | synthetic.
"""
import csv, hashlib, io, json, math, os, random, re, secrets, shutil, sys
from collections import Counter, defaultdict
from PIL import Image, ImageDraw, ImageEnhance, ImageOps
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "catalog"))
from common import norm, VIA_TYPES

LAB = r"C:\fpwt\VIA-data\lab"
SEED = 20261202
rng = random.Random(SEED)

# ------------------------------------------------------------------ vocab
COLOR_AR = {"black": "أسود", "white": "أبيض", "blue": "أزرق", "navy": "كحلي", "red": "أحمر", "green": "أخضر", "grey": "رمادي",
            "gray": "رمادي", "beige": "بيج", "brown": "بني", "pink": "وردي", "purple": "بنفسجي", "yellow": "أصفر", "orange": "برتقالي",
            "gold": "ذهبي", "silver": "فضي", "multicolor": "متعدد الألوان", "multicoloured": "متعدد الألوان", "tan": "جملي",
            "khaki": "كاكي", "cream": "كريمي", "burgundy": "عنابي", "turquoise": "فيروزي", "olive": "زيتي", "camel": "جملي",
            "clear": "شفاف", "platinum": "بلاتيني", "rose": "وردي", "nude": "نيود", "taupe": "رمادي بني"}
COLOR_SYN_EN = {"grey": ["gray", "charcoal"], "black": ["jet black", "noir"], "white": ["off white", "ivory"],
                "blue": ["sky blue", "royal blue"], "navy": ["navy blue", "dark blue"], "beige": ["sand", "stone"],
                "brown": ["chocolate", "cognac"], "red": ["crimson", "wine"], "pink": ["blush", "rose"]}
AUD_AR = {"WOMEN": ["نسائي", "للنساء", "حريمي"], "MEN": ["رجالي", "للرجال"], "KIDS": ["أطفال", "للأطفال", "ولادي"]}
AUD_EN = {"WOMEN": ["Women's", "Ladies"], "MEN": ["Men's", "Mens"], "KIDS": ["Kids", "Children's"]}
FILLERS_AR = ["جديد", "أصلي", "موديل 2026", "بجودة عالية", "عرض خاص", "تشكيلة جديدة"]
FILLERS_EN = ["New", "Original", "2026 collection", "Premium", "Best seller"]
NOBRAND_AR = "بدون علامة تجارية"

def ar_typos(s):
    s = s.replace("ة", "ه") if rng.random() < .5 else s
    s = s.replace("أ", "ا").replace("إ", "ا") if rng.random() < .5 else s
    return s.replace("ي ", "ى ") if rng.random() < .3 else s

def en_typos(s):
    if len(s) < 6: return s
    i = rng.randrange(1, len(s) - 2)
    return s[:i] + s[i + 1] + s[i] + s[i + 2:] if rng.random() < .5 else s[:i] + s[i + 1:]

def misspell_brand(b):
    if not b or len(b) < 4: return b
    return rng.choice([b.lower(), b.upper(), b.replace(" ", ""), en_typos(b), b + " Official"])

def gtin13(prefix_digits: str) -> str:   # GS1 restricted-circulation prefix 2xx: never a real retail product
    body = (prefix_digits + "0" * 12)[:12]
    s = sum(int(d) * (3 if i % 2 else 1) for i, d in enumerate(body))
    return body + str((10 - s % 10) % 10)

def bad_check(g):  # same number, wrong check digit
    return g[:-1] + str((int(g[-1]) + rng.randint(1, 9)) % 10)

SIZE_RX = [r"\b(?:EU|UK|US)\s?\d{1,2}(?:[.,]5)?\b", r"\b\d{1,2}(?:[.,]5)?\s?(?:B|D|M|W)?\s?(?:US|UK|EU)\b"]
def size_from_title(t):
    for rx in SIZE_RX:
        m = re.search(rx, t or "", re.I)
        if m: return m.group(0).strip()
    return ""

def other_size_system(sz):
    m = re.search(r"(\d{1,2}(?:[.,]5)?)", sz or "")
    if not m: return sz
    n = float(m.group(1).replace(",", "."))
    if re.search(r"EU", sz, re.I): return f"UK {max(1, round(n - 33.5))}"
    if re.search(r"UK", sz, re.I): return f"EU {round(n + 33.5)}"
    if re.search(r"US", sz, re.I): return f"EU {round(n + 31)}"
    return sz

# ------------------------------------------------------------------ source records
img_by_rec = defaultdict(list)
for r in csv.DictReader(open(LAB + r"\truth\image-manifest.csv", encoding="utf-8")):
    img_by_rec[r["record_id"]].append(r)
abo = json.load(open(LAB + r"\catalog\pilot-abo.json", encoding="utf-8"))
shf = json.load(open(LAB + r"\catalog\pilot-shf.json", encoding="utf-8"))

def abo_imgs(r):  # shared ABO images were stored once; map back by source image id
    by_ref = {m["source_ref"]: m["opaque"] for recs in img_by_rec.values() for m in recs}
    return [by_ref[f"abo:{i}"] for i in r["images"][:3] if f"abo:{i}" in by_ref]

ABO_REF = {m["source_ref"]: m["opaque"] for recs in img_by_rec.values() for m in recs}
SRC = []
for r in abo:
    color = (r["color_std"] or r["color"] or "").split("/")[0]
    SRC.append(dict(record_id=r["record_id"], source="ABO", group=r["group_key"], split=r["split"], via_type=r["via_type"],
        audience=r["audience"], brand=r["brand"], model_number=r["model_number"], model_name=r["model_name"] or "",
        title_en=r["title"], color=color, size=size_from_title(r["title"]), material=r["material"],
        images=[ABO_REF[f"abo:{i}"] for i in r["images"][:3] if f"abo:{i}" in ABO_REF],
        prov=dict(title_en="real", brand="real", color="real", size="real (from title)", model_number="real", images="real")))
for r in shf:
    color = (r["colors"] or [""])[0]
    tname = VIA_TYPES[r["via_type"]]["nameEn"].split(" / ")[0]
    extra = " ".join(x for x in (r["cut"] or []) if x not in ("Regular", "None"))
    patt = r["pattern"] if r["pattern"] not in ("None", "", "Other") else ""
    title = " ".join(x for x in [r["brand"], AUD_EN[r["audience"]][0], color, patt, extra, tname] if x).strip()
    SRC.append(dict(record_id=r["record_id"], source="SHF", group=r["group_key"], split=r["split"], via_type=r["via_type"],
        audience=r["audience"], brand=r["brand"], model_number="", model_name="", title_en=title, color=color,
        size=r["size"] if r["size"] not in ("None", "") else "", material=r["material"],
        images=[m["opaque"] for m in sorted(img_by_rec[r["record_id"]], key=lambda m: ["front", "back", "brand"].index(m["role"]))],
        prov=dict(title_en="synthetic (from real labels)", brand="real", color="real", size="real", model_number="n/a", images="real")))
SRC = [s for s in SRC if s["images"]]

# ---- image-based grouping (fixes found by the leakage gate, run m0-pilot-v1) ----
# (a) identity: identical image (pHash distance 0) + same brand + same VIA type => same product (merge truth groups)
# (b) split unit: any near-duplicate image (pHash <= 4) => same split (does NOT merge identity)
import imagehash
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "catalog"))
from common import UnionFind, split_of
PH = {}
for s in SRC:
    for im in s["images"]:
        PH[im] = imagehash.phash(Image.open(os.path.join(LAB, "sources", "images", im)))
img_owner = [(im, s) for s in SRC for im in s["images"]]
uf_id, uf_split = UnionFind(), UnionFind()
for s in SRC: uf_id.find(s["group"]); uf_split.find(s["group"])
for i in range(len(img_owner)):
    for j in range(i + 1, len(img_owner)):
        (ia, a), (ib, b) = img_owner[i], img_owner[j]
        if a["group"] == b["group"]: continue
        d = PH[ia] - PH[ib]
        if d <= 4: uf_split.union(a["group"], b["group"])
        if d == 0 and norm(a["brand"]) == norm(b["brand"]) and a["via_type"] == b["via_type"]: uf_id.union(a["group"], b["group"])
MERGED_IDENTITY = sum(1 for s in SRC if uf_id.find(s["group"]) != s["group"])

# SHF canonical model names: synthetic title + real material; style code only on name collisions
_seen = Counter()
for s in SRC:
    if s["source"] != "SHF": continue
    mat = re.sub(r"\s+", " ", s["material"]).strip()
    s["model_name"] = s["title_en"] + (f" ({mat})" if mat and mat.lower() not in ("none", "") else "")
    _seen[norm(s["model_name"])] += 1
_used = Counter()
for s in SRC:
    if s["source"] == "SHF" and _seen[norm(s["model_name"])] > 1:
        _used[norm(s["model_name"])] += 1
        s["model_name"] += " style " + hashlib.sha1(s["record_id"].encode()).hexdigest()[:4].upper()
        s["prov"]["model_name"] = "synthetic style code (name collision)"
for s in SRC:
    s["orig_group"] = s["group"]
    s["group"] = uf_id.find(s["group"])                       # identity group (truth / canonical product)
units = defaultdict(set)
for s in SRC: units[uf_split.find(s["group"])].add(s["split"])
for s in SRC:
    unit = uf_split.find(s["group"])
    s["split_unit"] = unit
    s["split"] = split_of(unit) if split_of(unit) != "locked" else sorted(units[unit])[0]   # pilot never moves into locked
json.dump({im: str(h) for im, h in PH.items()}, open(os.path.join(LAB, "splits", "pilot-image-phash.json"), "w"), indent=0)
print(f"image grouping: identity merges {MERGED_IDENTITY} records; split units {len(units)}; "
      f"units spanning both splits before fix {sum(1 for v in units.values() if len(v) > 1)}")
for s in SRC:
    s["gtin_true"] = gtin13("2" + hashlib.sha256(s["record_id"].encode()).hexdigest()[:11].translate(str.maketrans("abcdef", "012345")))

# ------------------------------------------------------------------ stores / suppliers / branches
STORE_STYLES = [
    ("S01", "متجر الأناقة", dict(lang="both", title_q="good", gtin=.7, img_edit=.3, brand_drop=.02, typo=.02)),
    ("S02", "بيت الموضة", dict(lang="ar", title_q="good", gtin=.4, img_edit=.4, brand_drop=.05, typo=.08)),
    ("S03", "Urban Wear", dict(lang="en", title_q="short", gtin=.5, img_edit=.3, brand_drop=.05, typo=.05)),
    ("S04", "مستودع المورد", dict(lang="both", title_q="supplier", gtin=.8, img_edit=.1, brand_drop=.02, typo=.03, supplier=.9)),
    ("S05", "سوق المدينة", dict(lang="ar", title_q="messy", gtin=.2, img_edit=.5, brand_drop=.15, typo=.35)),
    ("S06", "ستايل بلا ماركة", dict(lang="ar", title_q="good", gtin=.1, img_edit=.5, brand_drop=.9, typo=.05)),
    ("S07", "عالم الأزياء", dict(lang="both", title_q="good", gtin=.4, img_edit=.3, brand_drop=.05, typo=.05, wrong_type=.15)),
    ("S08", "عدسة المتجر", dict(lang="both", title_q="good", gtin=.3, img_edit=.95, brand_drop=.05, typo=.05)),
    ("S09", "متجر التكرار", dict(lang="both", title_q="good", gtin=.5, img_edit=.3, brand_drop=.05, typo=.05, dup=.25)),
    ("S10", "تخفيضات اليوم", dict(lang="both", title_q="short", gtin=.5, img_edit=.4, brand_drop=.05, typo=.05, discount=.8)),
]
STORES = [dict(store_id=sid, name=name, style=st, branches=[f"{sid}-B{k}" for k in range(1, rng.randint(1, 3) + 1)])
          for sid, name, st in STORE_STYLES]
SUPPLIERS = [dict(supplier_id=f"SUP{k}", name=n, code_prefix=p) for k, (n, p) in
             enumerate([("الشرق للتوريد", "EST"), ("Gulf Trading", "GT"), ("مؤسسة النخبة", "NKB"), ("Euro Fashion Import", "EFI"),
                        ("مصنع الحرير", "SLK")], 1)]

# ------------------------------------------------------------------ image edits
def edit_image(src_name, out_dir, store, how):
    im = Image.open(os.path.join(LAB, "sources", "images", src_name)).convert("RGB")
    w, h = im.size
    for op in how:
        if op == "crop":
            f = rng.uniform(.82, .95); cw, ch = int(w * f), int(h * f); x, y = rng.randint(0, w - cw), rng.randint(0, h - ch)
            im = im.crop((x, y, x + cw, y + ch))
        elif op == "rotate": im = im.rotate(rng.choice([-8, -5, 5, 8]), expand=True, fillcolor=(255, 255, 255))
        elif op == "flip": im = ImageOps.mirror(im)
        elif op == "bright": im = ImageEnhance.Brightness(im).enhance(rng.uniform(.75, 1.25))
        elif op == "small": im = im.resize((max(64, im.width // 2), max(64, im.height // 2)))
        elif op == "pad":
            s = max(im.size); bg = Image.new("RGB", (int(s * 1.1), int(s * 1.1)), (255, 255, 255)); bg.paste(im, ((bg.width - im.width) // 2, (bg.height - im.height) // 2)); im = bg
        elif op == "watermark":
            d = ImageDraw.Draw(im); d.text((10, im.height - 24), store["store_id"] + " SHOP", fill=(200, 200, 200))
    q = 45 if "recompress" in how else 88
    name = secrets.token_hex(8) + ".jpg"
    im.save(os.path.join(out_dir, name), "JPEG", quality=q)
    return name

EDIT_OPS = ["crop", "rotate", "flip", "bright", "small", "pad", "watermark", "recompress"]

# ------------------------------------------------------------------ titles
def title_ar(s, store):
    tn = VIA_TYPES[s["via_type"]]["nameAr"].split(" / ")[0]
    col = COLOR_AR.get(norm(s["color"]).split(" ")[0], "") if s["color"] else ""
    parts = [tn, rng.choice(AUD_AR[s["audience"]]) if s["audience"] else "", s["brand_shown"], col]
    if store["style"]["title_q"] == "messy": rng.shuffle(parts); parts.append(rng.choice(FILLERS_AR))
    elif rng.random() < .3: parts.append(rng.choice(FILLERS_AR))
    t = " ".join(p for p in parts if p)
    return ar_typos(t) if rng.random() < store["style"].get("typo", 0) else t

def title_en(s, store):
    base = s["title_en"]
    if s["brand_shown"] != s["brand"] and s["brand"]:
        base = re.sub(re.escape(s["brand"]), s["brand_shown"], base, flags=re.I)
    q = store["style"]["title_q"]
    if q == "short":
        tn = VIA_TYPES[s["via_type"]]["nameEn"].split(" / ")[0]
        base = " ".join(x for x in [s["brand_shown"], s["color"], tn] if x)
    elif q == "supplier":
        base = f"{base} {s.get('supplier_code', '')}".strip()
    if rng.random() < .25: base = f"{base} - {rng.choice(FILLERS_EN)}"
    if rng.random() < .3:  # colour synonym
        c = norm(s["color"]).split(" ")[0] if s["color"] else ""
        if c in COLOR_SYN_EN: base = re.sub(re.escape(s["color"]), rng.choice(COLOR_SYN_EN[c]), base, flags=re.I)
    return en_typos(base) if rng.random() < store["style"].get("typo", 0) else base

# ------------------------------------------------------------------ main per split
def build(split):
    recs = [s for s in SRC if s["split"] == split]
    data, truth = os.path.join(LAB, "data", split), os.path.join(LAB, "truth", split)
    for d in (data, truth):
        if os.path.exists(d): shutil.rmtree(d)
    os.makedirs(data + r"\images"); os.makedirs(data + r"\excel"); os.makedirs(data + r"\scenarios"); os.makedirs(truth)

    # catalog state: 75% of records already have a canonical variant; product = identity group
    in_cat = {s["record_id"]: rng.random() < .75 for s in recs}
    cps, cvs, cv_truth = {}, [], {}
    for s in recs:
        if not in_cat[s["record_id"]]: continue
        if s["group"] not in cps:
            mname = s["model_name"] or s["model_number"] or re.sub(r"\s*,.*$", "", s["title_en"])[:80]
            if s["source"] == "SHF": mname = s["model_name"]
            cps[s["group"]] = dict(canonical_product_id="cp_" + secrets.token_hex(5), brand=s["brand"] or "No brand",
                                   is_no_brand=not s["brand"], model_name=mname, via_type=s["via_type"], audience=s["audience"])
        cv_id = "cv_" + secrets.token_hex(5)
        attrs = {k: v for k, v in (("color", s["color"]), ("size", s["size"])) if v}
        cvs.append(dict(canonical_variant_id=cv_id, canonical_product_id=cps[s["group"]]["canonical_product_id"],
                        structural_attributes=attrs, mpn=s["model_number"] if (s["model_number"] and rng.random() < .8) else None,
                        gtin=s["gtin_true"] if rng.random() < .6 else None))
        cv_truth[cv_id] = s["record_id"]
    rec_to_cv = {v: k for k, v in cv_truth.items()}

    offers, otruth = [], []
    nmap = [1] * 20 + [2] * 25 + [3] * 25 + [4] * 15 + [5] * 10 + [6] * 5
    for s in recs:
        n = rng.choice(nmap)
        for store in rng.sample(STORES, min(n, len(STORES))):
            st, noise = store["style"], []
            sup = rng.choice(SUPPLIERS) if rng.random() < st.get("supplier", .3) else None
            s2 = dict(s)
            s2["supplier_code"] = f"{sup['code_prefix']}-{hashlib.sha1((sup['supplier_id'] + s['record_id']).encode()).hexdigest()[:6].upper()}" if sup else ""
            # brand
            if not s["brand"] or rng.random() < st["brand_drop"]:
                s2["brand_shown"] = ""; noise.append("brand_missing" if s["brand"] else "unbranded_source")
            elif rng.random() < .1: s2["brand_shown"] = misspell_brand(s["brand"]); noise.append("brand_misspelled")
            else: s2["brand_shown"] = s["brand"]
            # colour / size / type
            colour = s["color"]
            if colour and rng.random() < .04:
                colour = rng.choice([c for c in COLOR_AR if c != norm(colour)]).title(); noise.append("colour_wrong")
            size = s["size"]
            if size and rng.random() < .25: size = other_size_system(size); noise.append("size_other_system")
            if size and rng.random() < .1: size = ""; noise.append("size_missing")
            vtype = s["via_type"]
            if rng.random() < st.get("wrong_type", .03):
                sib = [c for c, t in VIA_TYPES.items() if t["group"] == VIA_TYPES[vtype]["group"] and c != vtype]
                if sib: vtype = rng.choice(sib); noise.append("type_wrong")
            # identifiers
            barcode, bc_kind = None, "none"
            if rng.random() < st["gtin"]:
                r = rng.random()
                if r < .85: barcode, bc_kind = s["gtin_true"], "true"
                elif r < .93: barcode, bc_kind = bad_check(s["gtin_true"]), "bad_check_digit"; noise.append("barcode_bad_check")
                else:
                    other = rng.choice(recs); barcode, bc_kind = other["gtin_true"], "other_product"
                    if other["record_id"] != s["record_id"]: noise.append("barcode_other_product")
            mpn = None
            if s["model_number"] and rng.random() < .5:
                mpn = s["model_number"] if rng.random() < .9 else en_typos(s["model_number"])
                if mpn != s["model_number"]: noise.append("mpn_typo")
            # titles
            lang = st["lang"]
            t_ar = title_ar(s2, store) if lang in ("ar", "both") else ""
            t_en = title_en(s2, store) if lang in ("en", "both") else ""
            # images
            imgs, img_ops = [], []
            k = rng.randint(1, len(s["images"]))
            for src in rng.sample(s["images"], k):
                if rng.random() < st["img_edit"]:
                    how = rng.sample(EDIT_OPS, rng.randint(1, 3)); imgs.append(edit_image(src, data + r"\images", store, how)); img_ops.append(how)
                else:
                    imgs.append(edit_image(src, data + r"\images", store, [])); img_ops.append(["copy"])
            if rng.random() < .02:  # supplier image reused from another product
                other = rng.choice(recs)
                if other["record_id"] != s["record_id"]:
                    imgs.append(edit_image(other["images"][0], data + r"\images", store, [])); img_ops.append(["foreign_image"]); noise.append("foreign_image")
            price = round(rng.uniform(40, 600), 0)
            sale = round(price * rng.uniform(.6, .9), 0) if rng.random() < st.get("discount", .15) else None
            oid = "of_" + secrets.token_hex(6)
            offers.append(dict(offer_id=oid, store_id=store["store_id"], supplier_id=sup["supplier_id"] if sup else None,
                supplier_code=s2["supplier_code"] or None, seller_sku=f"{store['store_id']}-{secrets.token_hex(3).upper()}",
                barcode=barcode, mpn=mpn, brand=s2["brand_shown"] or None, title_ar=t_ar or None, title_en=t_en or None,
                via_type=vtype, audience=s["audience"], colour=colour or None, size=size or None, condition="NEW",
                price=price, sale_price=sale, stock={b: rng.randint(0, 25) for b in store["branches"]}, images=imgs))
            otruth.append(dict(offer_id=oid, record_id=s["record_id"], group=s["group"], source=s["source"],
                in_catalog=in_cat[s["record_id"]], expected_canonical_variant=rec_to_cv.get(s["record_id"]),
                barcode_kind=bc_kind, noise=noise, image_ops=img_ops, duplicate_of=None, scenario="base",
                provenance=dict(s["prov"], title_ar="synthetic" if t_ar else "n/a",
                                title_en=("real-edited" if s["source"] == "ABO" else "synthetic") if t_en else "n/a",
                                barcode="synthetic", price="synthetic", stock="synthetic", supplier="synthetic",
                                images="real-edited" if any(o != ["copy"] for o in img_ops) else "real")))
    # duplicates (same store re-lists the same product with small changes)
    base_n = len(offers)
    for i in range(base_n):
        st = next(x for x in STORES if x["store_id"] == offers[i]["store_id"])["style"]
        if rng.random() < st.get("dup", .03):
            o = dict(offers[i]); o["offer_id"] = "of_" + secrets.token_hex(6); o["seller_sku"] = o["seller_sku"] + "-2"
            if o["title_en"]: o["title_en"] = o["title_en"] + " (new)"
            if o["title_ar"]: o["title_ar"] = o["title_ar"] + " جديد"
            o["price"] = o["price"] + rng.choice([-5, 0, 5])
            offers.append(o); t = dict(otruth[i]); t.update(offer_id=o["offer_id"], duplicate_of=offers[i]["offer_id"], scenario="duplicate_same_store")
            otruth.append(t)

    # pre-existing confirmed links, some deliberately wrong (correction / unlink tests)
    linkable = [(o, t) for o, t in zip(offers, otruth) if t["in_catalog"]]
    links, links_truth = [], []
    for o, t in rng.sample(linkable, min(60, len(linkable))):
        wrong = rng.random() < .1
        if wrong:
            sib = [cv for cv in cvs if cv["canonical_variant_id"] != t["expected_canonical_variant"]]
            same_model = [cv for cv in sib if cv_truth[cv["canonical_variant_id"]] != t["record_id"] and
                          cps.get(t["group"], {}).get("canonical_product_id") == cv["canonical_product_id"]]
            target = rng.choice(same_model or sib)["canonical_variant_id"]
        else:
            target = t["expected_canonical_variant"]
        links.append(dict(offer_id=o["offer_id"], canonical_variant_id=target, status="CONFIRMED"))
        links_truth.append(dict(offer_id=o["offer_id"], linked_to=target, correct=not wrong,
                                correct_target=t["expected_canonical_variant"], kind="wrong_sibling_variant" if wrong else "ok"))

    # concurrency scenarios (for the integration phase)
    conc = []
    by_rec = defaultdict(list)
    for o, t in zip(offers, otruth): by_rec[t["record_id"]].append(o)
    multi = [v for v in by_rec.values() if len({o["store_id"] for o in v}) >= 2]
    for v in rng.sample(multi, min(15, len(multi))):
        a, b = v[0], next(o for o in v if o["store_id"] != v[0]["store_id"])
        conc.append(dict(kind="two_stores_same_product_same_instant", at_ms=[0, 0], offers=[a["offer_id"], b["offer_id"]]))
    for o in rng.sample(offers, min(10, len(offers))):
        conc.append(dict(kind="same_store_retry_same_idempotency_key", at_ms=[0, 150], offers=[o["offer_id"], o["offer_id"]],
                         idempotency_key="idem-" + secrets.token_hex(6)))
    for o in rng.sample(offers, min(5, len(offers))):
        conc.append(dict(kind="excel_and_manual_add_together", at_ms=[0, 20], offers=[o["offer_id"]]))

    # Excel files (current ProductImport template shape, Arabic headers) for 3 stores
    import openpyxl
    for sid in ("S01", "S05", "S09"):
        wb = openpyxl.Workbook(); wp = wb.active; wp.title = "المنتجات"
        wv = wb.create_sheet("الألوان والمقاسات"); wi = wb.create_sheet("الصور")
        wp.append(["رقم المنتج في الملف", "الاسم بالعربية", "الاسم بالإنجليزية", "الجمهور", "الفئة", "العلامة التجارية",
                   "الوصف بالعربية", "الوصف بالإنجليزية", "السعر", "السعر بعد الخصم", "نظام المقاسات", "بلد المنشأ", "الباركود"])
        wv.append(["رقم المنتج في الملف", "اسم اللون بالعربية", "اسم اللون بالإنجليزية", "عائلة اللون", "لون العينة (HEX)", "ترتيب اللون", "المقاس"])
        wi.append(["رقم المنتج في الملف", "اسم اللون بالعربية", "اسم ملف الصورة", "نوع الصورة", "الترتيب"])
        excel_truth, ref = [], 0
        for o, t in zip(offers, otruth):
            if o["store_id"] != sid: continue
            ref += 1; err = None
            price = o["price"]
            if rng.random() < .04: price, err = "", "missing_price"
            cat = VIA_TYPES[o["via_type"]]["nameAr"]
            if rng.random() < .03: cat, err = "فئة غير موجودة", "unknown_category"
            wp.append([ref, o["title_ar"] or "", o["title_en"] or "", {"WOMEN": "نساء", "MEN": "رجال", "KIDS": "أطفال"}.get(o["audience"], ""),
                       cat, o["brand"] or NOBRAND_AR, "", "", price, o["sale_price"] or "", "", "", o["barcode"] or ""])
            col_ar = COLOR_AR.get(norm(o["colour"] or "").split(" ")[0], o["colour"] or "")
            wv.append([ref, col_ar, o["colour"] or "", "", "", 1, o["size"] or ""])
            for k, im in enumerate(o["images"], 1): wi.append([ref, col_ar, im, "صورة المنتج", k])
            excel_truth.append(dict(ref=ref, offer_id=o["offer_id"], record_id=t["record_id"], row_error=err))
        if ref:
            wb.save(os.path.join(data, "excel", f"{sid}-import.xlsx"))
            json.dump(excel_truth, open(os.path.join(truth, f"excel-{sid}-truth.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=0)

    # ---- write (data = engine-visible; truth = evaluator only)
    def jdump(obj, path): json.dump(obj, open(path, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
    jdump(dict(canonical_products=list(cps.values()), canonical_variants=cvs), data + r"\catalog.json")
    with open(data + r"\offers.jsonl", "w", encoding="utf-8") as f:
        for o in offers: f.write(json.dumps(o, ensure_ascii=False) + "\n")
    jdump(STORES, data + r"\stores.json"); jdump(SUPPLIERS, data + r"\suppliers.json")
    jdump(links, data + r"\scenarios\existing-links.json"); jdump(conc, data + r"\scenarios\concurrency.json")
    with open(truth + r"\offers-truth.jsonl", "w", encoding="utf-8") as f:
        for t in otruth: f.write(json.dumps(t, ensure_ascii=False) + "\n")
    jdump(cv_truth, truth + r"\canonical-variant-truth.json"); jdump(links_truth, truth + r"\existing-links-truth.json")
    jdump([dict(record_id=s["record_id"], group=s["group"], orig_group=s["orig_group"], split_unit=s["split_unit"], source=s["source"], via_type=s["via_type"], audience=s["audience"],
                brand=s["brand"], gtin_true=s["gtin_true"], in_catalog=in_cat[s["record_id"]]) for s in recs], truth + r"\source-records.json")
    return dict(split=split, source_records=len(recs), groups=len({s["group"] for s in recs}), canonical_products=len(cps),
                canonical_variants=len(cvs), offers=len(offers), duplicates=len(offers) - base_n, existing_links=len(links),
                wrong_links=sum(not x["correct"] for x in links_truth), concurrency=len(conc),
                excel_files=len(os.listdir(data + r"\excel")), images=len(os.listdir(data + r"\images")),
                noise=dict(Counter(n for t in otruth for n in t["noise"])))

if __name__ == "__main__":
    summary = [build("dev"), build("validation")]
    json.dump(dict(seed=SEED, stores=len(STORES), suppliers=len(SUPPLIERS), splits=summary),
              open(os.path.join(LAB, "data", "sim-summary.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    for s in summary: print(json.dumps(s, ensure_ascii=False))
