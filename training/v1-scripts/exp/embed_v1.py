"""Frozen, OFFLINE image signatures for one split: pHash/dHash + FashionSigLIP (+ CLIP for the comparison).
Verifies model file SHA-256 against lab/frozen/models-v1.sha256 before loading; refuses to run online.
Usage: python embed_v1.py <split>   -> lab/exp-cache/<split>/
"""
import hashlib, json, os, sys, time
os.environ.setdefault("HF_HOME", r"C:\fpwt\VIA-data\tools\hf-cache")
for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"): os.environ[k] = "1"
if os.environ.get("HF_HUB_OFFLINE") != "1": sys.exit("must run offline")
import numpy as np, torch, imagehash
from PIL import Image

split = sys.argv[1]; assert split in ("dev", "validation"), "dev/validation only (never locked)"
LAB = r"C:\fpwt\VIA-data\lab"; D = fr"{LAB}\data\{split}"; OUT = fr"{LAB}\exp-cache\{split}"; os.makedirs(OUT, exist_ok=True)
HUB = r"C:\fpwt\VIA-data\tools\hf-cache\hub"
bad = []
for line in open(LAB + r"\frozen\models-v1.sha256", encoding="utf-8"):
    h, p = line.strip().split(None, 1)
    if hashlib.sha256(open(os.path.join(HUB, p), "rb").read()).hexdigest() != h: bad.append(p)
if bad: sys.exit(f"MODEL FILES CHANGED: {bad}")
print("model files verified (models-v1.sha256)")

offers = [json.loads(l) for l in open(D + r"\offers.jsonl", encoding="utf-8")]
cat_imgs = json.load(open(D + r"\catalog-images.json"))
paths = sorted({os.path.join(D, "images", im) for o in offers for im in o["images"]} |
               {os.path.join(D, "catalog-images", im) for v in cat_imgs.values() for im in v})
names = np.array([os.path.basename(p) for p in paths])
t0 = time.time()
np.savez(OUT + r"\hashes.npz", names=names,
         phash=np.array([int(str(imagehash.phash(Image.open(p))), 16) for p in paths], dtype=np.uint64),
         dhash=np.array([int(str(imagehash.dhash(Image.open(p))), 16) for p in paths], dtype=np.uint64))
print(f"{split}: {len(paths)} images, hashes {time.time()-t0:.1f}s")

import open_clip
dev = os.environ.get("VIA_DEVICE", "cuda" if torch.cuda.is_available() else "cpu")
SNAP = {"fashion_siglip": ("Marqo/marqo-fashionSigLIP", "c56244cc94f92419e8369fa71efdaf403b124ce8"),
        "clip_b32_laion": ("laion/CLIP-ViT-B-32-laion2B-s34B-b79K", "1a25a446712ba5ee05982a381eed697ef9b435cf")}
timing = {}
for key, (repo, rev) in SNAP.items():
    model, _, pre = open_clip.create_model_and_transforms(f"hf-hub:{repo}")
    model = model.to(dev).eval(); embs = []; t1 = time.time()
    with torch.no_grad():
        for i in range(0, len(paths), 64):
            x = torch.stack([pre(Image.open(p).convert("RGB")) for p in paths[i:i + 64]]).to(dev)
            embs.append(torch.nn.functional.normalize(model.encode_image(x).float(), dim=-1).cpu().numpy())
    timing[key] = round(1000 * (time.time() - t1) / len(paths), 1)
    np.savez(OUT + fr"\emb_{key}.npz", names=names, emb=np.concatenate(embs))
    del model; torch.cuda.empty_cache() if dev == "cuda" else None
json.dump(dict(split=split, device=dev, ms_per_image=timing, snapshots={k: v[1] for k, v in SNAP.items()}, offline=True),
          open(OUT + r"\embed-meta.json", "w"), indent=1)
print(f"{split}: ms/image on {dev}: {timing}")
