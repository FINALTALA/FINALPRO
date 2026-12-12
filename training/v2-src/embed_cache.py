"""Image signatures for Phase 6 splits: pHash/dHash + FashionSigLIP + CLIP-B/32 (the frozen v1 model files, verified against
lab/frozen/models-v1.sha256, offline). Each unique image (by file sha256, read from the engine-visible image files) is processed
once; per-split caches are written in the v1 exp-cache format (names = file names of that split).
ENGINE-SIDE: never opens truth (audit hook).
Usage: python -I -X utf8 embed_cache.py <split> [<split> ...]   e.g. validation train/batch-0500
Output: ai/cache/by-sha/*.npz (shared), ai/cache/<split>/{hashes,emb_fashion_siglip,emb_clip_b32_laion}.npz, embed-meta.json
"""
import sys
def _no_truth(event, args):
    if event == "open" and args and isinstance(args[0], (str, bytes)) and "\\truth\\" in str(args[0]).replace("/", "\\"):
        raise PermissionError(f"engine side may not read truth: {args[0]}")
sys.addaudithook(_no_truth)
import hashlib, json, os, time
os.environ["HF_HOME"] = r"C:\fpwt\VIA-data\tools\hf-cache"
for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"): os.environ[k] = "1"
import numpy as np, torch, imagehash
from PIL import Image

DATA = r"C:\fpwt\VIA-data\lab-v2\data"; CACHE = r"C:\fpwt\VIA-data\lab-v2\ai\cache"; SHA_DIR = os.path.join(CACHE, "by-sha")
HUB = r"C:\fpwt\VIA-data\tools\hf-cache\hub"; MODELS = r"C:\fpwt\VIA-data\lab\frozen\models-v1.sha256"
SNAP = {"fashion_siglip": "Marqo/marqo-fashionSigLIP", "clip_b32_laion": "laion/CLIP-ViT-B-32-laion2B-s34B-b79K"}
splits = sys.argv[1:]
assert splits and all(s == "validation" or s.startswith("train/") or s == "test-locked" for s in splits)
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()

bad = [p for h, p in (l.strip().split(None, 1) for l in open(MODELS, encoding="utf-8")) if sha(os.path.join(HUB, p)) != h]
if bad: sys.exit(f"MODEL FILES CHANGED: {bad}")
print("model files verified (models-v1.sha256)", flush=True)

# 1. file names per split -> sha256 (engine-visible files only)
per_split = {}
for s in splits:
    D = os.path.join(DATA, s)
    offers = [json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")]
    ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
    paths = sorted({os.path.join(D, "images", im) for o in offers for im in o["images"]} |
                   {os.path.join(D, "catalog-images", im) for v in ci.values() for im in v})
    per_split[s] = [(os.path.basename(p), p, sha(p)) for p in paths]
    print(f"{s}: {len(paths)} files", flush=True)

# 2. shared by-sha store (append new shas only)
os.makedirs(SHA_DIR, exist_ok=True)
def load(name):
    f = os.path.join(SHA_DIR, name + ".npz")
    if not os.path.exists(f): return {}
    z = np.load(f); vals = z["vals"]; return {k: vals[i] for i, k in enumerate(z["keys"])}   # read the array once
def save(name, d):
    keys = sorted(d); np.savez(os.path.join(SHA_DIR, name + ".npz"), keys=np.array(keys), vals=np.stack([d[k] for k in keys]))
store = {k: load(k) for k in ("phash", "dhash", *SNAP)}
todo = {}
for rows in per_split.values():
    for _, p, h in rows:
        if h not in store["fashion_siglip"]: todo.setdefault(h, p)
print(f"new unique images: {len(todo)}", flush=True)
meta = {"device": "cuda" if torch.cuda.is_available() else "cpu", "new_images": len(todo), "ms_per_image": {}}
if todo:
    items = sorted(todo.items()); t0 = time.time()
    for h, p in items:
        im = Image.open(p)
        store["phash"][h] = np.array(int(str(imagehash.phash(im)), 16), dtype=np.uint64)
        store["dhash"][h] = np.array(int(str(imagehash.dhash(im)), 16), dtype=np.uint64)
    meta["hash_s"] = round(time.time() - t0, 1); print(f"hashes {meta['hash_s']}s", flush=True)
    import open_clip
    dev = meta["device"]
    for key, repo in SNAP.items():
        snap = {"fashion_siglip": "c56244cc94f92419e8369fa71efdaf403b124ce8", "clip_b32_laion": "1a25a446712ba5ee05982a381eed697ef9b435cf"}[key]
        model, _, pre = open_clip.create_model_and_transforms("local-dir:" + os.path.join(HUB, "models--" + repo.replace("/", "--"), "snapshots", snap)); model = model.to(dev).eval()   # pinned snapshot, no hub contact
        t1 = time.time(); torch.cuda.reset_peak_memory_stats() if dev == "cuda" else None
        with torch.no_grad():
            for i in range(0, len(items), 64):
                chunk = items[i:i + 64]
                x = torch.stack([pre(Image.open(p).convert("RGB")) for _, p in chunk]).to(dev)
                e = torch.nn.functional.normalize(model.encode_image(x).float(), dim=-1).cpu().numpy()
                for (h, _), v in zip(chunk, e): store[key][h] = v
                if i % 3200 == 0: print(f"{key} {i}/{len(items)}", flush=True)
        meta["ms_per_image"][key] = round(1000 * (time.time() - t1) / len(items), 2)
        if dev == "cuda": meta[f"peak_gpu_mb_{key}"] = round(torch.cuda.max_memory_allocated() / 2**20)
        del model; torch.cuda.empty_cache() if dev == "cuda" else None
    for k, d in store.items(): save(k, d)

# 3. per-split caches in the v1 format
for s, rows in per_split.items():
    out = os.path.join(CACHE, s.replace("/", os.sep)); os.makedirs(out, exist_ok=True)
    names = np.array([n for n, _, _ in rows]); hs = [h for _, _, h in rows]
    np.savez(os.path.join(out, "hashes.npz"), names=names, phash=np.array([store["phash"][h] for h in hs], dtype=np.uint64),
             dhash=np.array([store["dhash"][h] for h in hs], dtype=np.uint64))
    for key in SNAP: np.savez(os.path.join(out, f"emb_{key}.npz"), names=names, emb=np.stack([store[key][h] for h in hs]))
    json.dump({"names_to_sha256": {n: h for n, _, h in rows}}, open(os.path.join(out, "file-sha256.json"), "w"))
    json.dump({**meta, "split": s, "files": len(rows)}, open(os.path.join(out, "embed-meta.json"), "w"), indent=1)
print(json.dumps(meta), flush=True)
