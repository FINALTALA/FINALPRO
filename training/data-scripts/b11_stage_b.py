"""Phase 6 stage B (R1 fixes) — candidates, images, cleaning, model-level split with a same-model audit.
1. Seeded order of model groups (stage A); the first 13,000 are candidates; only their images are read (local shards).
2. Per listing: sha256 + pHash. Collapse rows with the same listing key (country + title + price) AND the same image bytes.
   Isolate listings whose own type word contradicts the label type. A label needs >=2 listings with >=2 distinct keys.
3. Assignment in seeded order: test-locked 1,000 -> validation 500 -> train 8,000 model groups. A candidate is SKIPPED
   (isolated, recorded) when one of its labels looks like the same model as a label already placed in ANOTHER split:
   same normalised code (any frequency) with compatible brand, or same brand + type group + audience with title-token
   Jaccard >= 0.8, or a byte-identical image. Locked is filled first, so it never loses to train.
4. pHash is NOT identity (distance 0 measured between different products); near pairs across groups are only counted as
   "near pairs between groups" (unverified identity) for the hard-negative pool.
Output: work/stage-b-items.parquet, work/img/<itemId>.<ext>, work/stage-b-report.json, work/isolated-groups.json
"""
import hashlib, io, json, os, random, re, sys, collections
import numpy as np, pandas as pd, pyarrow.parquet as pq, imagehash
from PIL import Image
sys.path.insert(0, r"C:\fpwt\VIA-data\tools\via-lab-py\catalog")
from common import VIA_TYPES

D = sys.argv[1]; SEED = 20261211
TARGET = [("test-locked", 1000), ("validation", 500), ("train", 8000)]
N_CAND = 13000
rep = collections.OrderedDict()
items = pd.read_parquet(D + "/work/stage-a-items.parquet")
labs = pd.read_parquet(D + "/work/stage-a-labels.parquet")
labs = labs.astype(object).where(labs.notna(), None)
order = sorted(labs.model_group.unique()); random.Random(SEED).shuffle(order)
cand = set(order[:N_CAND])
labs = labs[labs.model_group.isin(cand)].copy()
items = items.merge(labs[["label", "model_group", "via_type", "audience"]], on="label")

# ---- images for candidates only
os.makedirs(D + "/work/img", exist_ok=True)
meta = {}
for (s, g), rows in sorted(items.groupby(["shard", "rg"]).row.apply(set).items()):
    t = pq.ParquetFile(f"{D}/raw/glami-em/images/shard-{s:05d}.parquet").read_row_group(g)
    ids = t.column("itemId").to_pylist(); imgs = t.column("image")
    for r in rows:
        b = imgs[r].as_py()["bytes"]; iid = ids[r]
        im = Image.open(io.BytesIO(b)); fmt = (im.format or "JPEG").lower()
        fn = f"{iid}.{'webp' if fmt == 'webp' else 'png' if fmt == 'png' else 'jpg'}"
        p = f"{D}/work/img/{fn}"
        if not os.path.exists(p):
            with open(p, "wb") as f: f.write(b)
        meta[iid] = dict(file=fn, bytes=len(b), sha256=hashlib.sha256(b).hexdigest(), phash=str(imagehash.phash(im.convert("RGB"))))
items = items.merge(pd.DataFrame.from_dict(meta, orient="index").rename_axis("itemId").reset_index(), on="itemId", how="left")
rep["candidate_groups"] = len(cand); rep["candidate_images"] = int(items.file.notna().sum()); rep["images_missing"] = int(items.file.isna().sum())

# ---- cleaning
b0 = len(items)
items = items.sort_values("itemId").drop_duplicates(["label", "listing", "sha256"])
rep["collapsed_same_listing_key_and_same_image"] = b0 - len(items)
conf = items.item_type.notna() & (items.item_type != items.via_type)
rep["listings_isolated_type_conflict"] = int(conf.sum())
items = items[~conf].copy()
aconf = items.item_aud.notna() & (items.item_aud != items.audience)          # CX-6-4: explicit audience conflict
rep["listings_isolated_audience_conflict"] = int(aconf.sum())
items = items[~aconf].copy()
ok = items.groupby("label").listing.transform("nunique").ge(2) & items.groupby("label").itemId.transform("size").ge(2)
rep["labels_dropped_after_cleaning"] = int(items[~ok].label.nunique())
items = items[ok].copy()
items["image_shared_in_label"] = items.groupby(["label", "sha256"]).itemId.transform("size") > 1

# ---- same-model audit index per label
TOK = re.compile(r"[^\W_]{3,}", re.UNICODE)
def ncode(c): return re.sub(r"[-./ ]", "", c)
L = {}
for lab, g in items.groupby("label"):
    lr = labs[labs.label == lab].iloc[0]
    br = (lr.brand or "").lower()
    toks = set(t for title in g.title for t in TOK.findall(title.lower())) - set(br.split())
    codes = set(ncode(c) for cs in g.codes for c in (cs or "").split("|") if c)
    L[lab] = dict(group=lr.model_group, brand=br, key=(br, VIA_TYPES[lr.via_type]["group"], lr.audience),
                  toks=toks, codes=codes, shas=set(g.sha256))
g2labs = collections.defaultdict(list)
for lab, v in L.items(): g2labs[v["group"]].append(lab)

placed_split = {}                                  # label -> split, for labels already placed
by_code, by_key, by_sha = collections.defaultdict(set), collections.defaultdict(set), collections.defaultdict(set)
def conflict(lab, split):
    """First label already placed in ANOTHER split that looks like the same model, with the reason and score (CX-6-3).
    identical image: always (no brand condition); shared normalised code: brands compatible; title Jaccard >= 0.8: same
    brand + type group + audience bucket."""
    v = L[lab]
    for s in v["shas"]:
        for o in by_sha[s]:
            if placed_split[o] != split: return dict(label=lab, other=o, reason="identical_image", score=1.0)
    for c in v["codes"]:
        for o in by_code[c]:
            u = L[o]
            if placed_split[o] != split and (not v["brand"] or not u["brand"] or v["brand"] == u["brand"]):
                return dict(label=lab, other=o, reason="shared_code", score=c)
    for o in by_key[v["key"]]:
        if placed_split[o] == split: continue
        u = L[o]; j = len(v["toks"] & u["toks"]) / max(1, len(v["toks"] | u["toks"]))
        if j >= 0.8: return dict(label=lab, other=o, reason="title_jaccard", score=round(j, 3))
    return None
split_of_group, isolated = {}, []
counts = {s: 0 for s, _ in TARGET}
ti = 0
for g in order:
    if ti >= len(TARGET): break
    if g not in cand or g not in g2labs: continue
    sp, n = TARGET[ti]
    hit = next((h for h in (conflict(lab, sp) for lab in g2labs[g]) if h), None)
    if hit is not None:
        isolated.append(dict(group=g, wanted=sp, label=int(hit["label"]), other_label=int(hit["other"]),
                             other_split=placed_split[hit["other"]], other_group=L[hit["other"]]["group"],
                             reason=hit["reason"], score=hit["score"])); continue
    split_of_group[g] = sp; counts[sp] += 1
    for lab in g2labs[g]:
        placed_split[lab] = sp; v = L[lab]
        for c in v["codes"]: by_code[c].add(lab)
        for s in v["shas"]: by_sha[s].add(lab)
        by_key[v["key"]].add(lab)
    if counts[sp] >= n: ti += 1
rep["groups_isolated_by_same_model_audit"] = collections.Counter(i["wanted"] + "<->" + i["other_split"] for i in isolated)
rep["isolated_by_reason"] = collections.Counter(i["reason"] for i in isolated)
json.dump(isolated, open(D + "/work/isolated-groups.json", "w"), indent=0)
items["split"] = items.model_group.map(split_of_group)
items = items[items.split.notna()].copy()
pos = {g: i for i, g in enumerate([g for g in order if split_of_group.get(g) == "train"])}
items["pool_rank"] = items.model_group.map(pos)

# near pairs between groups (pHash <= 4), counted only
ph = np.array([int(h, 16) for h in items.phash], dtype=np.uint64); grp = items.model_group.to_numpy()
def popcount(a):
    a = a - ((a >> np.uint64(1)) & np.uint64(0x5555555555555555))
    a = (a & np.uint64(0x3333333333333333)) + ((a >> np.uint64(2)) & np.uint64(0x3333333333333333))
    a = (a + (a >> np.uint64(4))) & np.uint64(0x0F0F0F0F0F0F0F0F)
    return (a * np.uint64(0x0101010101010101)) >> np.uint64(56)
near = 0
for i in range(0, len(ph), 2000):
    ii, jj = np.nonzero(popcount(ph[i:i + 2000, None] ^ ph[None, :]) <= 4)
    near += int(np.sum((ii + i < jj) & (grp[ii + i] != grp[jj])))
rep["near_pairs_between_groups_phash_le4_unverified_identity"] = near
rep["final_groups"] = counts
rep["final_labels"] = {s: int(items[items.split == s].label.nunique()) for s in counts}
rep["final_listings"] = {s: int((items.split == s).sum()) for s in counts}
items.to_parquet(D + "/work/stage-b-items.parquet", index=False)
json.dump(rep, open(D + "/work/stage-b-report.json", "w"), indent=1, default=str)
print(json.dumps(rep, indent=1, default=str))
