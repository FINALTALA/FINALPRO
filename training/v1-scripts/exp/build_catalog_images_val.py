"""One-time add-on for VALIDATION, same procedure as the frozen Dev add-on: a catalog photo per canonical
variant (the record's first source image, re-encoded under an opaque name). Data preparation only (like the
simulator); the engine never reads the truth. Writes data/validation/catalog-images/ + catalog-images.json; refuses to overwrite."""
import csv, json, os, secrets, sys
from PIL import Image
LAB = r"C:\fpwt\VIA-data\lab"; D = LAB + r"\data\validation"
out_dir = D + r"\catalog-images"
if os.path.exists(D + r"\catalog-images.json"): sys.exit("already built (frozen) - not overwriting")
os.makedirs(out_dir)
cv2rec = json.load(open(LAB + r"\truth\validation\canonical-variant-truth.json", encoding="utf-8"))
by_rec = {}
for m in csv.DictReader(open(LAB + r"\truth\image-manifest.csv", encoding="utf-8")):
    by_rec.setdefault(m["record_id"], []).append(m)
role_order = {"main": 0, "front": 0, "alt1": 1, "back": 1, "alt2": 2, "brand": 2}
res = {}
for cv, rec in cv2rec.items():
    ms = sorted(by_rec.get(rec, []), key=lambda m: role_order.get(m["role"], 9))
    if not ms: continue
    im = Image.open(os.path.join(LAB, "sources", "images", ms[0]["opaque"])).convert("RGB")
    name = secrets.token_hex(8) + ".jpg"; im.save(os.path.join(out_dir, name), "JPEG", quality=90)
    res[cv] = [name]
json.dump(res, open(D + r"\catalog-images.json", "w"), indent=0)
print("validation catalog images:", len(res), "of", len(cv2rec), "canonical variants")
