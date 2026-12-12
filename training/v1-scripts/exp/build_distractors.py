"""Text-only distractor catalog entries from ABO metadata already on disk (no download).
Only DEV-bucket identity groups that are NOT in the pilot; never validation/locked. Written to exp-cache."""
import json, os, re, sys
HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, "..", "catalog", "abo_catalog.py"), encoding="utf-8").read()
src = src.split("# ---- pilot selection")[0]
OLD = r'OUT = r"C:\fpwt\VIA-data\lab\catalog"'
NEW = r'OUT = r"C:\fpwt\VIA-data\lab\exp-cache"'
assert OLD in src, "OUT line not found"
src = src.replace(OLD, NEW)
sys.path.insert(0, os.path.join(HERE, "..", "catalog"))
g = {"__file__": os.path.join(HERE, "..", "catalog", "abo_catalog.py"), "__name__": "abo_groups"}
exec(compile(src, "abo_catalog_groups", "exec"), g)

def size_from_title(t):
    for rx in (r"\b(?:EU|UK|US)\s?\d{1,2}(?:[.,]5)?\b", r"\b\d{1,2}(?:[.,]5)?\s?(?:B|D|M|W)?\s?(?:US|UK|EU)\b"):
        m = re.search(rx, t or "", re.I)
        if m: return m.group(0).strip()
    return ""

pilot = json.load(open(r"C:\fpwt\VIA-data\lab\catalog\pilot-abo.json", encoding="utf-8"))
pilot_groups = {r["group_key"] for r in pilot}
pilot_mpn = {g["norm"](r["model_number"]) for r in pilot if r["model_number"]}
pilot_imgs = {i for r in pilot for i in r["images"]}
out, seen = [], set()
for root, rs in g["comp"].items():
    if rs[0]["split"] != "dev" or rs[0]["group_key"] in pilot_groups: continue
    for r in rs:
        if (r["model_number"] and g["norm"](r["model_number"]) in pilot_mpn) or set(r["images"]) & pilot_imgs: continue
        key = (g["norm"](r["brand"]), g["norm"](r["model_number"] or r["title"]), g["norm"](r["color"]))
        if key in seen: continue
        seen.add(key)
        out.append(dict(brand=r["brand"], model_name=r["model_name"] or r["model_number"] or r["title"][:80],
                        via_type=r["via_type"], audience=r["audience"], color=(r["color_std"] or r["color"] or "").split("/")[0],
                        size=size_from_title(r["title"]), mpn=r["model_number"] or None))
json.dump(out, open(r"C:\fpwt\VIA-data\lab\exp-cache\distractors-dev.json", "w", encoding="utf-8"), ensure_ascii=False)
print("distractor variants (dev-bucket, non-pilot, text only):", len(out))
