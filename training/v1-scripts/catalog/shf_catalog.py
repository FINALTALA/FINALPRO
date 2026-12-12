"""Second-Hand Fashion side of the source catalog: map sampled label JSONs to VIA types/audiences,
assign split buckets (item = identity unit), select the clothing pilot. Downloads nothing.
"""
import csv, json, os, random, re, sys
from collections import Counter, defaultdict
sys.path.insert(0, os.path.dirname(__file__))
from common import norm, split_of, audience_ok, VIA_TYPES

LAB = r"C:\fpwt\VIA-data\lab"
TARGET = 250

TYPE_MAP = {  # SHF TYPE -> VIA product type
    "Blazer": "BLAZER", "Blouse": "TOP", "Cardigan": "CARDIGAN", "Denim jacket": "JACKET", "Dress": "DRESS",
    "Hoodie": "HOODIE", "Jacket": "JACKET", "Jeans": "JEANS", "Night gown": "NIGHTGOWN", "Outerwear": "COAT",
    "Pajamas": "PYJAMA_SET", "Rain jacket": "JACKET", "Rain trousers": "TROUSERS", "Robe": "ROBE", "Shirt": "SHIRT",
    "Shorts": "SHORTS", "Skirt": "SKIRT", "Sweater": "SWEATER", "T-shirt": "TSHIRT", "Tank top": "TANK_TOP",
    "Tights": "TIGHTS", "Top": "TOP", "Training top": "SWEATSHIRT", "Trousers": "TROUSERS", "Tunic": "TOP",
    "Vest": "GILET", "Winter jacket": "COAT", "Winter trousers": "TROUSERS",
}
AUD = {"Ladies": ["WOMEN"], "Men": ["MEN"], "Children": ["KIDS"], "Unisex": ["WOMEN", "MEN"]}
NO_BRAND = {"not applicable", "missing", "none", ""}

idx = {r["name"] for r in csv.DictReader(open(LAB + r"\sources\shf\zip-index.csv", encoding="utf-8"))}
items, unmapped = [], Counter()
for line in open(LAB + r"\sources\shf\labels-sample.jsonl", encoding="utf-8"):
    rec = json.loads(line); name, L = rec["name"], rec["label"]
    folder, fn = name.rsplit("/", 1); ts = fn[len("labels_"):-len(".json")]
    t = str(L.get("type", "")).strip()
    code = TYPE_MAP.get(t)
    if not code: unmapped[t] += 1; continue
    auds = [a for a in AUD.get(str(L.get("category", "")).strip(), []) if audience_ok(code, a)]
    imgs = {role: f"{folder}/{role}_{ts}.jpg" for role in ("front", "back", "brand") if f"{folder}/{role}_{ts}.jpg" in idx}
    brand = str(L.get("brand", "")).strip()
    if brand.lower() == "not in the list": brand = str(L.get("brandtext", "")).strip()
    branded = brand.lower() not in NO_BRAND
    items.append(dict(record_id=f"shf:{folder}/{ts}", source="SHF", group_key=f"shf|{folder}/{ts}", split=split_of(f"shf|{folder}/{ts}"),
        shf_type=t, via_type=code, via_group=VIA_TYPES[code]["group"], audiences=auds, audience=auds[0] if auds else None,
        brand=brand if branded else "", branded=branded, size=str(L.get("size", "") or "").strip(),
        colors=L.get("colors") or [], material=str(L.get("material", "") or ""), cut=L.get("cut") or [],
        pattern=str(L.get("pattern", "") or ""), season=str(L.get("season", "") or ""),
        condition=int(L.get("condition") or 0), stains=str(L.get("stains", "")), holes=str(L.get("holes", "")),
        description=str(L.get("description", "") or ""), image_members=imgs))

print("sampled label JSONs:", sum(1 for _ in open(LAB + r"\sources\shf\labels-sample.jsonl", encoding="utf-8")),
      "mapped:", len(items), "unmapped types:", dict(unmapped))
json.dump({"by_via_type": Counter(i["via_type"] for i in items), "by_audience": Counter(i["audience"] for i in items),
           "by_type_audience": Counter(f"{i['via_type']}|{i['audience']}" for i in items),
           "branded_pct": round(100 * sum(i["branded"] for i in items) / max(1, len(items)), 1),
           "with_3_images_pct": round(100 * sum(len(i["image_members"]) == 3 for i in items) / max(1, len(items)), 1),
           "split": Counter(i["split"] for i in items)},
          open(LAB + r"\catalog\shf-coverage.json", "w"), indent=1)

# ---- pilot: dev/validation only, sellable-looking items, round-robin over (type, audience) ----
random.seed(20261202)
ok = [i for i in items if i["split"] != "locked" and i["audience"] and "front" in i["image_members"]
      and i["condition"] >= 3 and i["holes"] != "Major" and i["stains"] != "Major"]
cells = defaultdict(list)
for i in ok: cells[(i["via_type"], i["audience"])].append(i)
for c in cells.values(): random.shuffle(c)
chosen = []
while len(chosen) < TARGET and any(cells.values()):
    for k in sorted(cells, key=lambda k: len(cells[k])):
        if cells[k] and len(chosen) < TARGET: chosen.append(cells[k].pop())
json.dump(chosen, open(LAB + r"\catalog\pilot-shf.json", "w", encoding="utf-8"), ensure_ascii=False, indent=0)
print("eligible:", len(ok), "pilot:", len(chosen), "types:", len({c['via_type'] for c in chosen}),
      dict(Counter(c["via_type"] for c in chosen)))
print("audience:", dict(Counter(c["audience"] for c in chosen)), "branded:", sum(c["branded"] for c in chosen),
      "split:", dict(Counter(c["split"] for c in chosen)), "images:", sum(len(c["image_members"]) for c in chosen))
