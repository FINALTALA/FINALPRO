"""ABO side of the source catalog: map fashion listings to VIA types/audiences, build leakage-safe
identity groups (shared model number / image / item_id), assign split buckets, select the pilot.
Reads only local ABO metadata (downloaded in 4.1). Writes catalog files; downloads nothing.
"""
import csv, gzip, json, os, random, re, sys
from collections import Counter, defaultdict
sys.path.insert(0, os.path.dirname(__file__))
from common import norm, split_of, bucket, audience_ok, UnionFind, VIA_TYPES

RAW = r"C:\fpwt\VIA-data\abo-4.1\raw"
OUT = r"C:\fpwt\VIA-data\lab\catalog"
TARGET = {"shoes": 130, "bags": 50, "jewellery_watches": 40, "accessories": 30}   # pilot (x0.2 of approved lab targets)

def en(arr):
    arr = arr or []
    for x in arr:
        if str(x.get("language_tag", "")).startswith("en"): return x.get("value", "")
    return arr[0].get("value", "") if arr else ""

def has(rx, s): return re.search(rx, s, re.I) is not None

def via_type(pt, title, node):
    t = f"{title} {node}"
    if pt == "BOOT": return "BOOT"
    if pt == "SANDAL": return "SLIPPER" if has(r"slipper|flip[- ]?flop|slide|thong", t) else "SANDAL"
    if pt in ("SHOES", "TECHNICAL_SPORT_SHOE"):
        if has(r"slipper", t): return "SLIPPER"
        if has(r"sneaker|trainer|running|athletic|skate|baskets|zapatillas|turnschuh|sportschuh", t): return "SNEAKER"
        if has(r"\bpump|heel|stiletto|wedge|escarpin|tacón|tacco|décolleté|court shoe", t): return "HEEL"
        if has(r"oxford|brogue|derby|dress shoe|formal|monk", t): return "FORMAL_SHOE"
        if has(r"ballet|\bflat|loafer|moccasin|mocasín|mocassin|espadril|boat shoe|náutico|slip[- ]on", t): return "FLAT_SHOE"
        if has(r"\bboot|bootie|botín|stivalet|chelsea", t): return "BOOT"
        return None
    if pt in ("HANDBAG", "BAG"): return "CLUTCH" if has(r"clutch|evening bag", t) else "HANDBAG"
    if pt == "BACKPACK": return "BACKPACK"
    if pt == "WALLET": return "CARD_HOLDER" if has(r"card (holder|case)", t) else "WALLET"
    if pt in ("FINERING", "RING", "FASHIONRING"): return "RING"
    if pt in ("FINEEARRING", "EARRING", "FASHIONEARRING"): return "EARRINGS"
    if pt == "NECKLACE": return "NECKLACE"
    if pt in ("FINENECKLACEBRACELETANKLET", "FASHIONNECKLACEBRACELETANKLET", "FINEOTHER", "FASHIONOTHER", "JEWELRY"):
        if has(r"anklet", t): return "ANKLET"
        if has(r"bracelet|bangle|pulsera|bracciale", t): return "BRACELET"
        if has(r"necklace|pendant|chain|collar|colgante|ciondolo|collana", t): return "NECKLACE"
        if has(r"earring|stud|hoop|pendiente|arete|orecchin", t): return "EARRINGS"
        if has(r"\bring\b|anillo|anello", t): return "RING"
        return None
    if pt == "JEWELRY_SET": return "JEWELLERY_SET"
    if pt == "WATCH": return "WATCH"
    if pt == "HAT": return "HAT_CAP"
    if pt in ("EYEWEAR", "SUNGLASSES"): return "SUNGLASSES" if has(r"sunglass|gafas de sol|lentes de sol|anteojos de sol|polari", t) or pt == "SUNGLASSES" else "OPTICAL_FRAME"
    if pt == "NECKTIE": return "TIE"
    if pt == "ACCESSORY":
        if has(r"balaclava|gaiter|face (mask|cover)|bandana|set\b", t): return None
        if has(r"scarf|shawl|wrap|bufanda|sciarpa|écharpe", t): return "SCARF_SHAWL"
        if has(r"\btie\b|necktie|bow tie|corbata", t): return "TIE"
        if has(r"\bbelt|cinturón|cintura", t): return "BELT"
        if has(r"glove|mitten|guante", t): return "GLOVES"
        if has(r"\bsock", t): return "SOCKS"
        if has(r"beanie|\bhat\b|\bcap\b", t): return "HAT_CAP"
        return None
    return None

def group_of(code):
    g = VIA_TYPES[code]["group"]
    return {"SHOES": "shoes", "BAGS_WALLETS": "bags", "JEWELLERY_WATCHES": "jewellery_watches", "ACCESSORIES": "accessories"}.get(g, "other")

def audience(title, node):
    t = f"{node} {title}".lower()
    if re.search(r"girl|boy|kid|child|baby|bebé|niñ|enfant|fille|garçon|bambin|jungen|mädchen|toddler|infant", t): return "KIDS"
    if re.search(r"women|woman|ladies|mujer|femme|donna|damen|dames|レディース|female", t): return "WOMEN"
    if re.search(r"\bmen\b|men's|mens\b|hombre|homme|uomo|herren|heren|メンズ|male", t): return "MEN"
    return None

# ---- read ABO listings ----
imgs = {}
with gzip.open(RAW + r"\images\images.csv.gz", "rt", encoding="utf-8") as f:
    for r in csv.DictReader(f): imgs[r["image_id"]] = (r["path"], int(r["width"]), int(r["height"]))
recs = []
for fn in sorted(os.listdir(RAW + r"\listings")):
    with gzip.open(os.path.join(RAW, "listings", fn), "rt", encoding="utf-8") as f:
        for line in f:
            o = json.loads(line)
            pt = (o.get("product_type") or [{}])[0].get("value", "")
            title = en(o.get("item_name")); node = " ; ".join(n.get("node_name") or "" for n in o.get("node") or [])
            code = via_type(pt, title, node)
            if not code: continue
            aud = audience(title, node)
            img_ids = [i for i in [o.get("main_image_id")] + (o.get("other_image_id") or []) if i and i in imgs]
            if not img_ids: continue
            col = (o.get("color") or [{}])[0]
            recs.append(dict(item_id=o["item_id"], domain=o["domain_name"], lang=(o.get("item_name") or [{}])[0].get("language_tag", ""),
                abo_type=pt, via_type=code, via_group=group_of(code), audience=aud, brand=en(o.get("brand")),
                model_number=(o.get("model_number") or [{}])[0].get("value", ""), model_name=en(o.get("model_name")),
                color=col.get("value", ""), color_std="/".join(col.get("standardized_values") or []),
                title=title, titles={x["language_tag"]: x["value"] for x in o.get("item_name") or []},
                bullets=[x["value"] for x in (o.get("bullet_point") or []) if str(x.get("language_tag", "")).startswith("en")][:5],
                material=en(o.get("material")), node=node, images=img_ids))

# ---- leakage-safe identity groups ----
uf = UnionFind()
for r in recs:
    me = "i:" + r["item_id"]; uf.find(me)
    mn = norm(r["model_number"])
    if len(mn.replace(" ", "")) >= 4: uf.union(me, "m:" + mn)
    for im in r["images"]: uf.union(me, "img:" + im)
comp = defaultdict(list)
for r in recs: comp[uf.find("i:" + r["item_id"])].append(r)
for root, rs in comp.items():
    key = "abo|" + min(x["item_id"] for x in rs)
    for x in rs: x["group_key"], x["split"] = key, split_of(key)

print("ABO fashion listings mapped to VIA types:", len(recs), "identity groups:", len(comp))
print("split of groups:", Counter(split_of("abo|" + min(x["item_id"] for x in rs)) for rs in comp.values()))
cov = Counter((r["via_type"], r["audience"]) for r in recs)
json.dump({"by_type": Counter(r["via_type"] for r in recs), "by_type_audience": {f"{k[0]}|{k[1]}": v for k, v in cov.items()},
           "unmapped_audience": sum(1 for r in recs if not r["audience"])}, open(OUT + r"\abo-coverage.json", "w"), indent=1)

# ---- pilot selection (dev/validation groups only; locked groups untouched) ----
random.seed(20261202)
pool = defaultdict(list)                      # via_group -> list of groups
for root, rs in comp.items():
    if rs[0]["split"] == "locked": continue
    rs = [r for r in rs if r["audience"] and audience_ok(r["via_type"], r["audience"])]
    if not rs: continue
    pool[rs[0]["via_group"]].append(rs)
chosen = []
for vg, target in TARGET.items():
    groups = pool[vg]; random.shuffle(groups)
    by_type = defaultdict(list)
    for g in groups: by_type[g[0]["via_type"]].append(g)
    picked, n = [], 0
    # round-robin over VIA types (diversity), then audiences; prefer multi-variant groups for shoes/bags
    order = sorted(by_type, key=lambda t: len(by_type[t]))
    while n < target and any(by_type.values()):
        for t in order:
            if not by_type[t] or n >= target: continue
            g = by_type[t].pop(0)
            # variants: same model, different colour (preferred) / size, max 3 per group, prefer same domain
            dom = Counter(x["domain"] for x in g).most_common(1)[0][0]
            same = [x for x in g if x["domain"] == dom]
            seen_col, take = set(), []
            for x in sorted(same, key=lambda x: (norm(x["color_std"] or x["color"]) in seen_col, x["item_id"])):
                if len(take) >= (3 if vg in ("shoes", "bags") else 2): break
                take.append(x); seen_col.add(norm(x["color_std"] or x["color"]))
            take = take[:max(1, min(len(take), target - n))]
            picked += take; n += len(take)
    chosen += picked
    print(f"pilot {vg}: {n} records from {len({x['group_key'] for x in picked})} groups; types {dict(Counter(x['via_type'] for x in picked))}")

for r in chosen: r["source"] = "ABO"; r["record_id"] = "abo:" + r["item_id"] + "@" + r["domain"]
json.dump(chosen, open(OUT + r"\pilot-abo.json", "w", encoding="utf-8"), ensure_ascii=False, indent=0)
print("pilot ABO records:", len(chosen), "splits:", Counter(r["split"] for r in chosen), "audiences:", Counter(r["audience"] for r in chosen),
      "unique images needed:", len({i for r in chosen for i in r["images"][:3]}))
