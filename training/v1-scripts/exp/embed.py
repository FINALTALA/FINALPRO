"""Image fingerprints + embeddings for Dev offer images and Dev catalog images (cached, pinned models).
Usage: python embed.py   (writes lab/exp-cache/*.npz)"""
import json, os, sys, time
import numpy as np, torch, imagehash
from PIL import Image

LAB = r"C:\fpwt\VIA-data\lab"; D = LAB + r"\data\dev"; CACHE = LAB + r"\exp-cache"; os.makedirs(CACHE, exist_ok=True)
MODELS = {  # name -> (loader, hf repo, pinned revision)
    "clip_b32_laion": ("open_clip", "laion/CLIP-ViT-B-32-laion2B-s34B-b79K", "1a25a44671"),
    "fashion_siglip": ("open_clip", "Marqo/marqo-fashionSigLIP", "c56244cc94"),
    "fashion_clip": ("hf_clip", "patrickjohncyh/fashion-clip", "7e3ba62ce1"),
}
offers = [json.loads(l) for l in open(D + r"\offers.jsonl", encoding="utf-8")]
cat_imgs = json.load(open(D + r"\catalog-images.json"))
paths = sorted({os.path.join(D, "images", im) for o in offers for im in o["images"]} |
               {os.path.join(D, "catalog-images", im) for v in cat_imgs.values() for im in v})
names = [os.path.basename(p) for p in paths]
print("images:", len(paths))

t0 = time.time()
ph = np.array([int(str(imagehash.phash(Image.open(p))), 16) for p in paths], dtype=np.uint64)
dh = np.array([int(str(imagehash.dhash(Image.open(p))), 16) for p in paths], dtype=np.uint64)
np.savez(CACHE + r"\hashes.npz", names=np.array(names), phash=ph, dhash=dh)
print(f"phash+dhash: {time.time()-t0:.1f}s ({1000*(time.time()-t0)/len(paths):.1f} ms/image, CPU)")

dev = "cuda" if torch.cuda.is_available() else "cpu"
for key, (kind, repo, rev) in MODELS.items():
    t0 = time.time()
    if kind == "open_clip":
        import open_clip
        model, _, preprocess = open_clip.create_model_and_transforms(f"hf-hub:{repo}@{rev}") if False else \
            open_clip.create_model_and_transforms(f"hf-hub:{repo}")
        enc = lambda x: model.encode_image(x)
    else:
        from transformers import CLIPModel, CLIPProcessor
        model = CLIPModel.from_pretrained(repo, revision=rev); proc = CLIPProcessor.from_pretrained(repo, revision=rev)
        preprocess = lambda im: proc(images=im, return_tensors="pt")["pixel_values"][0]
        enc = lambda x: model.get_image_features(pixel_values=x)
    model = model.to(dev).eval(); load_s = time.time() - t0
    embs, t1 = [], time.time()
    with torch.no_grad():
        for i in range(0, len(paths), 64):
            batch = torch.stack([preprocess(Image.open(p).convert("RGB")) for p in paths[i:i + 64]]).to(dev)
            e = enc(batch); e = e if torch.is_tensor(e) else e.pooler_output
            embs.append(torch.nn.functional.normalize(e.float(), dim=-1).cpu().numpy())
    E = np.concatenate(embs); dt = time.time() - t1
    np.savez(CACHE + fr"\emb_{key}.npz", names=np.array(names), emb=E)
    print(f"{key}: dim {E.shape[1]}, load {load_s:.1f}s, embed {dt:.1f}s ({1000*dt/len(paths):.1f} ms/image on {dev})")
    del model; torch.cuda.empty_cache()
json.dump({k: dict(repo=v[1], revision=v[2]) for k, v in MODELS.items()}, open(CACHE + r"\models.json", "w"), indent=1)
