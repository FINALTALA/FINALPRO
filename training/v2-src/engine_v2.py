"""VIA matching engine v2 — ONLINE engine (CONTRACTS E.5, protocol via-engine-jsonl/1). JSON lines on stdin -> stdout, one process
started by the API; no port, no network. Ranks only (no zone decision, no link): scores are the v2 ranker's probabilities.

Before serving it verifies, and refuses to start on any difference:
  * every file of its release directory against release.json "files" (the API verifies them too), including the taxonomy
    files features.py reads (r3, CX-7-7) — verified BEFORE features.py is imported;
  * every pinned image-model file (FashionSigLIP + CLIP-B/32 snapshots) against models-v1.sha256;
it loads the image models from the PINNED snapshot directories with open_clip "local-dir:", offline (HF offline flags +
an audit hook refusing sockets).

Features = v2_core.FEATS, computed as v2_core.V2Split.feats does offline, over the catalogue held by index/update:
  rank ties (E1 definition): np.argsort default (not a stable sort, no secondary key) over the indexed order — ties are
  input-order-sensitive and are NOT guaranteed to keep indexing order (CX-7-10); a known limit of the frozen E1 design.
  the offer text is the offer's own title (title_ar + title_en; the source title of the lab data plays this role) + brand + mpn;
  rank features (sig_rank, sig_gap, sig_n90, tfidf_rank) are taken over all indexed entries; supplier features read optional
  extra fields (query supplier_id/supplier_code, entry supplier_codes[]) and are 0 when absent (the API sends none today).
Ops: hello | index {entries, corpus, generation} | update {upsert, remove, generation} | knn {images, k} | rank {query, candidates}
     | imgsim {query, others} | phash {images} | embed {image}
Usage: python -I -X utf8 -u engine.py --release <dir> --cache <dir> [--hub <dir>] [--models-manifest <file>] [--device cpu|cuda]
"""
import argparse, hashlib, json, os, sys, time
ap = argparse.ArgumentParser()
ap.add_argument("--release", required=True); ap.add_argument("--cache", required=True)
ap.add_argument("--hub", default=r"C:\fpwt\VIA-data\tools\hf-cache\hub")
ap.add_argument("--models-manifest", default=r"C:\fpwt\VIA-data\lab\frozen\models-v1.sha256")
ap.add_argument("--device", default=os.environ.get("VIA_DEVICE", ""))
A = ap.parse_args()
for k in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"): os.environ[k] = "1"
os.environ["HF_HOME"] = os.path.dirname(A.hub)
def _offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "urllib.Request"): raise PermissionError(f"matching engine is offline-only ({event})")
sys.addaudithook(_offline)
log = lambda *a: print(*a, file=sys.stderr, flush=True)
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
verified = []
REL = json.load(open(os.path.join(A.release, "release.json"), encoding="utf-8"))
for rel, h in REL["files"].items():
    p = os.path.realpath(os.path.join(A.release, rel))
    if not p.startswith(os.path.realpath(A.release) + os.sep): sys.exit(f"REFUSED: file outside the release: {rel}")
    if sha(p) != h: sys.exit(f"REFUSED: release file changed: {rel}")
    verified.append(f"release/{rel}")
CFG = json.load(open(os.path.join(A.release, "config.json"), encoding="utf-8"))
SNAPS = {k: (v["repo"], v["revision"]) for k, v in CFG["image_models"].items()}
for key, (repo, rev) in SNAPS.items():
    rel = "./models--" + repo.replace("/", "--") + "/snapshots/" + rev + "/"; n = 0
    for line in open(A.models_manifest, encoding="utf-8"):
        if not line.strip(): continue
        h, p = line.strip().split(None, 1)
        if p.startswith(rel):
            if sha(os.path.join(A.hub, p)) != h: sys.exit(f"REFUSED: image model file changed: {p}")
            verified.append(f"model/{key}/" + p[len(rel):]); n += 1
    if n == 0: sys.exit(f"REFUSED: no pinned files for {repo}@{rev}")

sys.path.insert(0, A.release)
import numpy as np, joblib                                   # noqa: E402
from sklearn.feature_extraction.text import TfidfVectorizer  # noqa: E402
import features as F                                         # noqa: E402  (verified above, copy of the v1 normalisers)
MODEL = joblib.load(os.path.join(A.release, "model.joblib")); FEATS = CFG["features"]
_POP = np.array([bin(i).count("1") for i in range(256)], dtype=np.uint8)
def popcount64(x): return _POP[x.view(np.uint8)].reshape(*x.shape, 8).sum(-1)

_models = {}
def image_model(key):
    if key not in _models:
        import torch, open_clip
        repo, rev = SNAPS[key]; snap = os.path.join(A.hub, "models--" + repo.replace("/", "--"), "snapshots", rev)
        dev = A.device or ("cuda" if torch.cuda.is_available() else "cpu")
        torch.backends.cudnn.allow_tf32 = False; torch.backends.cuda.matmul.allow_tf32 = False   # one-by-one == batch cache (1e-7)
        m, _, pre = open_clip.create_model_and_transforms(f"local-dir:{snap}"); _models[key] = (m.to(dev).eval(), pre, dev)
        log(f"{key} loaded from {snap} on {dev}")
    return _models[key]
os.makedirs(A.cache, exist_ok=True)
_sig_mem = {}
def signature(p):
    """{sha, sig, clip, ph, dh} of one image file, cached by content (memory + disk); None if unreadable."""
    try: h = sha(p)
    except OSError: return None
    if h in _sig_mem: return _sig_mem[h]
    cp = os.path.join(A.cache, "v2sig", h[:2], h + ".npz")
    if os.path.exists(cp):
        z = np.load(cp); s = dict(sha=h, sig=z["sig"], clip=z["clip"], ph=np.uint64(z["ph"]), dh=np.uint64(z["dh"]))
    else:
        try:
            import torch, imagehash
            from PIL import Image
            im = Image.open(p); s = dict(sha=h, ph=np.uint64(int(str(imagehash.phash(im)), 16)), dh=np.uint64(int(str(imagehash.dhash(im)), 16)))
            rgb = im.convert("RGB")
            for key in ("fashion_siglip", "clip_b32_laion"):
                m, pre, dev = image_model(key)
                with torch.no_grad():
                    s["sig" if key == "fashion_siglip" else "clip"] = torch.nn.functional.normalize(
                        m.encode_image(pre(rgb).unsqueeze(0).to(dev)).float(), dim=-1).cpu().numpy()[0]
        except Exception as e:
            log(f"image skipped: {p}: {e}"); return None
        os.makedirs(os.path.dirname(cp), exist_ok=True); np.savez(cp, sig=s["sig"], clip=s["clip"], ph=s["ph"], dh=s["dh"])
    _sig_mem[h] = s; return s

def offer_text(q): return F.norm(" ".join(s for s in [q.get("title_ar"), q.get("title_en"), q.get("brand"), q.get("mpn")] if s))
def corpus_text(q): return F.norm(" ".join(s for s in [q.get("title_ar"), q.get("title_en"), q.get("brand"), q.get("mpn")] if s))
def entry_text(e):
    return F.norm(" ".join(s for s in [None if e.get("is_no_brand") else e.get("brand"), e.get("model_name"), e.get("mpn"),
                                       F.type_text(e["via_type"]) if e.get("via_type") in F.TYPES else None] if s))

ST = dict(tf=None, entries={}, keys=[], X=None, SIG=None, CLIP=None, sig_keys=[], generation=None, corpus=[])
def _rebuild():
    keys = list(ST["entries"]); ST["keys"] = keys; ST["pos"] = {k: i for i, k in enumerate(keys)}   # insertion order = indexing order (E1 rank ties follow it)
    ST["X"] = ST["tf"].transform([entry_text(ST["entries"][k]["e"]) for k in keys]) if keys else None
    have = [k for k in keys if ST["entries"][k]["s"] is not None]; ST["sig_keys"] = have
    ST["SIG"] = np.stack([ST["entries"][k]["s"]["sig"] for k in have]) if have else None
    ST["CLIP"] = np.stack([ST["entries"][k]["s"]["clip"] for k in have]) if have else None
def _put(entries):
    n = 0
    for e in entries:
        s = signature(e["images"][0]) if e.get("images") else None; n += s is not None
        ST["entries"][e["key"]] = dict(e=e, s=s)
    return n
def op_index(entries, corpus, generation):
    t = time.time(); ST["entries"] = {}
    texts = [corpus_text(q) for q in corpus] + [entry_text(e) for e in entries]
    ST["tf"] = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1).fit(texts or ["_"])
    n = _put(entries); _rebuild(); ST["generation"] = generation
    return {"entries": len(entries), "corpus": len(corpus), "images": n, "ms": round((time.time() - t) * 1000), "refit": True, "generation": generation}
def op_update(upsert, remove, generation):
    t = time.time()
    for k in remove or []: ST["entries"].pop(k, None)
    n = _put(upsert or []); _rebuild(); ST["generation"] = generation
    return {"upserted": len(upsert or []), "removed": len(remove or []), "images": n, "ms": round((time.time() - t) * 1000), "refit": False, "generation": generation}
def op_knn(images, k):
    q = [s for s in (signature(p) for p in images) if s is not None]
    if ST["SIG"] is None or not q: return []
    s = (np.stack([x["sig"] for x in q]) @ ST["SIG"].T).max(0); top = np.argsort(-s)[: int(k)]
    return [{"key": ST["sig_keys"][j], "score": round(float(s[j]), 5)} for j in top]

def op_rank(q, cands):
    if ST["tf"] is None: raise RuntimeError("engine catalogue not built (index first)")
    if not cands: return {"scores": [], "query_images_used": 0, "generation": ST["generation"]}
    qs = signature(q["images"][0]) if q.get("images") else None          # main photo only (as offline)
    # catalogue-wide similarity rows (rank features are taken over every indexed entry, as offline over the split)
    # r3 (CX-7-6): defined on every path. With no indexed image signature the catalogue-wide row is EMPTY:
    # rank 0, no other image (best_other = -1), n90 = 0. Offline never has this case (every catalogue variant has a photo).
    sig_pos, n90, top2, sig_all = {}, 0.0, None, None
    if qs is not None and ST["SIG"] is not None:
        sig_all = ST["SIG"] @ qs["sig"]; clip_all = ST["CLIP"] @ qs["clip"]; sig_pos = {k: i for i, k in enumerate(ST["sig_keys"])}
        order = np.argsort(-sig_all); rank_of = np.empty(len(sig_all), int); rank_of[order] = np.arange(len(sig_all))   # E1 definition (ties: index order)
        top2 = sig_all[order[:2]] if len(order) > 1 else np.array([sig_all[order[0]], -1.0]); n90 = float((sig_all >= 0.9).sum())
    tf_all = (ST["tf"].transform([offer_text(q)]) @ ST["X"].T).toarray()[0] if ST["X"] is not None else np.zeros(0)
    tf_order = np.argsort(-tf_all); tf_rank = np.empty(len(tf_all), int); tf_rank[tf_order] = np.arange(len(tf_all))   # E1 definition
    title = F.norm(" ".join(s for s in [q.get("title_ar"), q.get("title_en")] if s)); ttoks = set(title.split())
    qt = q.get("via_type"); rows = []
    for c in cands:
        st = ST["entries"].get(c["key"]); e = c                                    # candidate's CURRENT data from the request
        cs = st["s"] if st and st["e"].get("images") == c.get("images") else (signature(c["images"][0]) if c.get("images") else None)
        pb = None if e.get("is_no_brand") else e.get("brand"); mn = F.norm(e.get("model_name") or "")
        if qs is not None and cs is not None:
            sg = float(cs["sig"] @ qs["sig"]); cl = float(cs["clip"] @ qs["clip"])
            if st and c["key"] in sig_pos and st["s"] is cs:
                r = int(rank_of[sig_pos[c["key"]]]); best_other = top2[1] if r == 0 else top2[0]
            else:
                r = int((sig_all > sg).sum()) if sig_all is not None else 0; best_other = top2[0] if top2 is not None else -1.0
            img = [sg, float(r), sg - float(best_other), n90, cl, float(qs["sha"] == cs["sha"]),
                   float(popcount64(np.array([qs["ph"] ^ cs["ph"]], dtype=np.uint64))[0]), float(popcount64(np.array([qs["dh"] ^ cs["dh"]], dtype=np.uint64))[0]),
                   float(len(q.get("images") or []))]
        else:
            img = [np.nan] * 5 + [0.0, np.nan, np.nan, float(len(q.get("images") or []))]
        if c["key"] in ST.get("pos", {}) and ST["entries"][c["key"]]["e"] == c:          # indexed and unchanged
            i = ST["pos"][c["key"]]; tfv, tfr = float(tf_all[i]), float(tf_rank[i])
        else:
            tfv = float((ST["tf"].transform([offer_text(q)]) @ ST["tf"].transform([entry_text(e)]).T).toarray()[0, 0]); tfr = float((tf_all > tfv).sum())
        sc = e.get("supplier_codes") or []
        sup_eq = float(bool(q.get("supplier_code")) and any(s["code"] == q["supplier_code"] and s["supplier_id"] == q.get("supplier_id") and s.get("verified") for s in sc))
        sup_conf = float(bool(q.get("supplier_code")) and any(s["supplier_id"] == q.get("supplier_id") and s["code"] != q["supplier_code"] for s in sc))
        ct = e.get("via_type"); known = qt in F.TYPES and ct in F.TYPES
        rows.append(img + [tfv, tfr, F.brand_sim(q.get("brand"), pb),
                           -1.0 if not pb else float(F.norm(pb).replace(" ", "") in title.replace(" ", "")),
                           -1.0 if not mn else float(mn.replace(" ", "") in title.replace(" ", "") or bool(set(mn.split()) & ttoks)),
                           float(qt == ct) if known else np.nan, float(F.TYPES[qt]["group"] == F.TYPES[ct]["group"]) if known else np.nan,
                           -1.0 if not (q.get("audience") and e.get("audience")) else float(q["audience"] == e["audience"]),
                           float(bool(q.get("barcode")) and q["barcode"] == e.get("gtin")),
                           float(F.gtin_valid(q["barcode"])) if q.get("barcode") else -1.0,
                           float(bool(q.get("mpn")) and bool(e.get("mpn")) and F.norm(q["mpn"]) == F.norm(e["mpn"])),
                           sup_eq, sup_conf, float(bool(pb))])
    X = np.array(rows, dtype=np.float32); p = MODEL.predict_proba(X)[:, 1]
    return {"scores": [{"key": c["key"], "score": float(pi), "features": {n: (None if np.isnan(v) else float(v)) for n, v in zip(FEATS, r)}}
                       for c, pi, r in zip(cands, p, X)], "query_images_used": 1 if qs is not None else 0, "generation": ST["generation"]}

def op_imgsim(query, others):
    q = [s for s in (signature(p) for p in query or []) if s is not None]; out = []
    for o in others:
        e = [s for s in (signature(p) for p in (o or [])) if s is not None]
        out.append(None if not q or not e else float(max(float(a["sig"] @ b["sig"]) for a in q for b in e)))
    return out
def op_phash(images):
    out = []
    for p in images:
        s = signature(p); out.append(None if s is None else format(int(s["ph"]), "016x"))
    return out
def hello():
    return {"engine": REL["engine_id"], "version": REL["version"], "auto_link": False, "images": True,
            "thresholds": {"tau_suggest": CFG["thresholds"]["tau_suggest"]}, "features": FEATS,
            "image_model": {"repo": SNAPS["fashion_siglip"][0], "revision": SNAPS["fashion_siglip"][1],
                            "snapshot_dir": os.path.join(A.hub, "models--" + SNAPS["fashion_siglip"][0].replace("/", "--"), "snapshots", SNAPS["fashion_siglip"][1])},
            "image_models": {k: {"repo": r, "revision": v} for k, (r, v) in SNAPS.items()}, "verified": verified, "offline": True}

log("matching engine v2 ready: " + json.dumps({"verified": len(verified), "version": REL["version"]}))
for raw in sys.stdin:
    raw = raw.strip()
    if not raw: continue
    rid = None
    try:
        req = json.loads(raw); rid = req.get("id"); op = req.get("op")
        if op == "hello": res = hello()
        elif op == "index": res = op_index(req["entries"], req.get("corpus") or [], req.get("generation"))
        elif op == "update": res = op_update(req.get("upsert"), req.get("remove"), req.get("generation"))
        elif op == "knn": res = op_knn(req.get("images") or [], req.get("k", 20))
        elif op == "rank": res = op_rank(req["query"], req.get("candidates") or [])
        elif op == "imgsim": res = op_imgsim(req.get("query") or [], req.get("others") or [])
        elif op == "phash": res = op_phash(req.get("images") or [])
        elif op == "embed":
            s = signature(req["image"]); res = None if s is None else [round(float(x), 6) for x in s["sig"]]
        else: raise ValueError(f"unknown op {op}")
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": res}) + "\n")
    except Exception as e:
        sys.stdout.write(json.dumps({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}) + "\n")
    sys.stdout.flush()
