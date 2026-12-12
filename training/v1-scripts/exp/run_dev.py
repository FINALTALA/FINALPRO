"""Dev-only experiment runner (M0..M9). Refuses any split but 'dev'; verifies frozen hashes first.
Learned rankers: out-of-fold predictions with GroupKFold(5) by identity group (no offer of a product is
scored by a model trained on that product). Truth is read only to build labels/groups and to evaluate.
Usage: python run_dev.py <out_dir>
"""
import hashlib, json, os, re, sys, time
from collections import Counter, defaultdict
import numpy as np
from scipy.stats import beta
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.model_selection import GroupKFold
sys.path.insert(0, os.path.dirname(__file__))
import features as F

SPLIT = "dev"
LAB = r"C:\fpwt\VIA-data\lab"; D = LAB + r"\data\dev"; CACHE = LAB + r"\exp-cache"
OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)

# ---------------- frozen-data gate ----------------
def verify(manifest):
    bad = 0
    for line in open(manifest, encoding="utf-8"):
        h, p = line.strip().split(None, 1); p = p.lstrip("*")
        if hashlib.sha256(open(os.path.join(LAB, p), "rb").read()).hexdigest() != h: bad += 1
    return bad
for m in ("frozen-dev-v1.sha256", "frozen-dev-v1-addon-catalog-images.sha256"):
    b = verify(os.path.join(LAB, "frozen", m))
    if b: sys.exit(f"FROZEN DATA CHANGED ({m}: {b} files) - aborting")
print("frozen dev data verified")

# ---------------- engine-visible data ----------------
offers = [json.loads(l) for l in open(D + r"\offers.jsonl", encoding="utf-8")]
cat = json.load(open(D + r"\catalog.json", encoding="utf-8"))
N_DX = 0
if os.environ.get("VIA_DISTRACTORS"):   # scale test: text-only decoy variants (dev-bucket ABO, never correct answers)
    for k, d in enumerate(json.load(open(os.environ["VIA_DISTRACTORS"], encoding="utf-8"))):
        pid, vid = f"dxp_{k}", f"dxv_{k}"
        cat["canonical_products"].append(dict(canonical_product_id=pid, brand=d["brand"] or "No brand", is_no_brand=not d["brand"],
                                              model_name=d["model_name"], via_type=d["via_type"], audience=d["audience"]))
        cat["canonical_variants"].append(dict(canonical_variant_id=vid, canonical_product_id=pid,
                                              structural_attributes={k2: v for k2, v in (("color", d["color"]), ("size", d["size"])) if v},
                                              mpn=d["mpn"], gtin=None))
        N_DX += 1
    print("distractor variants added:", N_DX)
cps = {p["canonical_product_id"]: p for p in cat["canonical_products"]}
cvs = cat["canonical_variants"]; CV = [v["canonical_variant_id"] for v in cvs]; cvi = {c: i for i, c in enumerate(CV)}
cv_cp = [v["canonical_product_id"] for v in cvs]
cat_imgs = json.load(open(D + r"\catalog-images.json"))
H = np.load(CACHE + r"\hashes.npz"); hidx = {n: i for i, n in enumerate(H["names"])}
EMB = {}
for k in ("clip_b32_laion", "fashion_clip", "fashion_siglip"):
    z = np.load(CACHE + fr"\emb_{k}.npz"); EMB[k] = (z["emb"], {n: i for i, n in enumerate(z["names"])})

# ---------------- truth (labels/groups/eval only) ----------------
T = {t["offer_id"]: t for t in map(json.loads, open(LAB + r"\truth\dev\offers-truth.jsonl", encoding="utf-8"))}
links = json.load(open(D + r"\scenarios\existing-links.json", encoding="utf-8"))
links_truth = {x["offer_id"]: x for x in json.load(open(LAB + r"\truth\dev\existing-links-truth.json", encoding="utf-8"))}

# ---------------- per-offer / per-variant precomputation ----------------
def offer_text(o): return " ".join(x for x in [o["title_ar"], o["title_en"], o["brand"], o["colour"], o["size"]] if x)
def cv_text(v):
    p = cps[v["canonical_product_id"]]; a = v["structural_attributes"]
    fam = F.color_family(a.get("color", ""))
    fam_words = " ".join(c["nameEn"] + " " + c["nameAr"] for c in F.COLORS if c["code"] == fam)
    return " ".join([p["brand"] if not p["is_no_brand"] else "", p["model_name"], F.type_text(p["via_type"]), a.get("color", ""), fam_words, a.get("size", "")])
O_TXT = [F.norm(offer_text(o)) for o in offers]; C_TXT = [F.norm(cv_text(v)) for v in cvs]
tf = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), min_df=1, sublinear_tf=True).fit(O_TXT + C_TXT)
S_TFIDF = (tf.transform(O_TXT) @ tf.transform(C_TXT).T).toarray()

def jaccard(a, b):
    A, B = set(F.tokens(a)), set(F.tokens(b))
    return len(A & B) / len(A | B) if A and B else 0.0

def img_sim(model, o, v_id):
    E, idx = EMB[model]; ci = cat_imgs.get(v_id)
    if not ci: return np.nan
    c = E[idx[ci[0]]]
    return float(max(E[idx[im]] @ c for im in o["images"]))

def hamming(a, b): return bin(int(a) ^ int(b)).count("1")
def hash_dist(o, v_id, kind):
    ci = cat_imgs.get(v_id)
    if not ci: return np.nan
    c = H[kind][hidx[ci[0]]]
    return float(min(hamming(H[kind][hidx[im]], c) for im in o["images"]))

# image similarity matrix (FashionSigLIP) for candidate generation
def sim_matrix(model):
    E, idx = EMB[model]
    cmat = np.array([E[idx[cat_imgs[c][0]]] if c in cat_imgs else np.zeros(E.shape[1]) for c in CV])
    has = np.array([c in cat_imgs for c in CV])
    M = np.full((len(offers), len(CV)), np.nan)
    for i, o in enumerate(offers):
        oe = np.array([E[idx[im]] for im in o["images"]]); s = (oe @ cmat.T).max(0); s[~has] = np.nan; M[i] = s
    return M
S_IMG = {k: sim_matrix(k) for k in EMB}

O_COL = [F.color_family(o["colour"] or "", o["title_en"] or "", o["title_ar"] or "") for o in offers]
O_TYPE = [o["via_type"] for o in offers]
C_COL = [F.color_family(v["structural_attributes"].get("color", "")) for v in cvs]

# ---------------- M0 replica (parity with the real engine) ----------------
def m0_text(o):
    return " ".join(x for x in [o["title_ar"], o["title_en"], o["brand"] or "", o["colour"], o["size"]] if x)
import unicodedata as _ud
def m0_tokens(s):  # exact port of JS: toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
    s = "".join(ch if (_ud.category(ch)[0] in "LN" or ch.isspace()) else " " for ch in s.lower())
    return set(t for t in s.split() if t)
def m0_rank(o):
    ot = m0_text(o); A = m0_tokens(ot); out = []
    for v in cvs:
        p = cps[v["canonical_product_id"]]; B = m0_tokens(f"{p['brand']} {p['model_name']}")
        js = len(A & B) / len(A | B) if A and B else 0.0
        vals = [str(x).lower().strip() for x in v["structural_attributes"].values() if x is not None and str(x).strip()]
        ov = sum(1 for x in vals if x in ot.lower()) / len(vals) if vals else 0.0
        sc = 0.5 * js + 0.5 * ov
        if sc > 0.15: out.append((v["canonical_variant_id"], round(sc, 4)))
    return sorted(out, key=lambda x: -x[1])[:10]

# ---------------- M1 identifiers v2 (rules) ----------------
def m1_exact(o):
    """validated GTIN with conflict check; brand-scoped MPN with variant resolution. Returns (cv, kind, conflict)"""
    if o["barcode"]:
        if not F.gtin_valid(o["barcode"]): return (None, "gtin_invalid_checksum", False)
        hit = [v for v in cvs if v["gtin"] == o["barcode"]]
        if hit:
            v = hit[0]; p = cps[v["canonical_product_id"]]
            conflict = (F.brand_sim(o["brand"], p["brand"]) not in (-1.0,) and F.brand_sim(o["brand"], p["brand"]) < .75) or \
                       (F.TYPES[o["via_type"]]["group"] != F.TYPES[p["via_type"]]["group"]) or \
                       (o["audience"] and p["audience"] and o["audience"] != p["audience"])
            return (None if conflict else v["canonical_variant_id"], "gtin", conflict)
    if o["mpn"]:
        hit = [v for v in cvs if v["mpn"] and F.norm(v["mpn"]) == F.norm(o["mpn"])
               and (not o["brand"] or F.brand_sim(o["brand"], cps[v["canonical_product_id"]]["brand"]) >= .75)]
        if hit:
            # variant resolution by colour + size; only propose a VARIANT if exactly one is consistent
            oc = F.color_family(o["colour"] or "", o["title_en"] or "")
            ok = [v for v in hit if (oc is None or F.color_family(v["structural_attributes"].get("color", "")) in (None, oc))
                  and F.size_match(o["size"], v["structural_attributes"].get("size")) != 0.0]
            if len(ok) == 1 and oc is not None: return (ok[0]["canonical_variant_id"], "brand_mpn_variant", False)
            return (None, "brand_mpn_model_only", False)
    return (None, None, False)

# ---------------- candidate generation (multi-path) + pair features ----------------
def candidates(i, o):
    c = set(np.argsort(-S_TFIDF[i])[:20])
    si = S_IMG["fashion_siglip"][i]; c |= set(np.argsort(-np.nan_to_num(si, nan=-1))[:20])
    for j, v in enumerate(cvs):
        if (o["barcode"] and v["gtin"] == o["barcode"]) or (o["mpn"] and v["mpn"] and F.norm(v["mpn"]) == F.norm(o["mpn"])): c.add(j)
    prods = {cv_cp[j] for j in c}
    c |= {j for j in range(len(cvs)) if cv_cp[j] in prods}          # all variants of candidate products
    return sorted(c)

FEATS_TEXT = ["tfidf", "jacc", "brand", "type_same", "type_group", "aud", "color", "size", "gtin_eq", "gtin_valid", "mpn_eq"]
FEATS_PHASH = ["phash", "dhash"]
def pair_feats(i, o, j):
    v = cvs[j]; p = cps[v["canonical_product_id"]]; a = v["structural_attributes"]
    bs = F.brand_sim(o["brand"], None if p["is_no_brand"] else p["brand"])
    return dict(
        tfidf=S_TFIDF[i, j], jacc=jaccard(O_TXT[i], C_TXT[j]), brand=bs,
        type_same=float(O_TYPE[i] == p["via_type"]), type_group=float(F.TYPES[O_TYPE[i]]["group"] == F.TYPES[p["via_type"]]["group"]),
        aud=(-1.0 if not (o["audience"] and p["audience"]) else float(o["audience"] == p["audience"])),
        color=(-1.0 if (O_COL[i] is None or C_COL[j] is None) else float(O_COL[i] == C_COL[j])),
        size=F.size_match(o["size"], a.get("size")),
        gtin_eq=float(bool(o["barcode"]) and o["barcode"] == v["gtin"]), gtin_valid=float(F.gtin_valid(o["barcode"])) if o["barcode"] else -1.0,
        mpn_eq=float(bool(o["mpn"]) and bool(v["mpn"]) and F.norm(o["mpn"]) == F.norm(v["mpn"])),
        phash=hash_dist(o, v["canonical_variant_id"], "phash"), dhash=hash_dist(o, v["canonical_variant_id"], "dhash"),
        clip=S_IMG["clip_b32_laion"][i, j], fclip=S_IMG["fashion_clip"][i, j], fsiglip=S_IMG["fashion_siglip"][i, j])

t0 = time.time()
rows = []  # (offer_idx, cv_idx, feats, label, group)
cand_sets = []
for i, o in enumerate(offers):
    cs = candidates(i, o); cand_sets.append(cs)
    t = T[o["offer_id"]]
    for j in cs:
        rows.append((i, j, pair_feats(i, o, j), int(CV[j] == t["expected_canonical_variant"]), t["group"]))
feat_time = (time.time() - t0) / len(offers) * 1000
print(f"pairs {len(rows)} for {len(offers)} offers ({len(rows)/len(offers):.1f}/offer), features {feat_time:.1f} ms/offer")

# ---------------- learned rankers (out-of-fold) ----------------
ENGINES = {
    "M2_text_attrs": FEATS_TEXT,
    "M3_text_phash": FEATS_TEXT + FEATS_PHASH,
    "M4_text_clip": FEATS_TEXT + ["clip"],
    "M5_text_fashionclip": FEATS_TEXT + ["fclip"],
    "M6_text_fashionsiglip": FEATS_TEXT + ["fsiglip"],
    "M9_hybrid_all": FEATS_TEXT + FEATS_PHASH + ["clip", "fclip", "fsiglip"],
}
groups = np.array([r[4] for r in rows]); y = np.array([r[3] for r in rows])
def oof_scores(feats):
    X = np.array([[r[2][f] for f in feats] for r in rows], dtype=float)
    s = np.zeros(len(rows)); t = time.time()
    for tr, te in GroupKFold(5).split(X, y, groups):
        m = HistGradientBoostingClassifier(max_iter=300, learning_rate=0.08, random_state=7).fit(X[tr], y[tr])
        s[te] = m.predict_proba(X[te])[:, 1]
    m = HistGradientBoostingClassifier(max_iter=300, learning_rate=0.08, random_state=7).fit(X, y)
    t1 = time.time(); m.predict_proba(X[:2000]); pred_ms = (time.time() - t1) / 2000 * (len(rows) / len(offers)) * 1000
    return s, pred_ms
ranked = {}
lat = {}
for name, feats in ENGINES.items():
    s, ms = oof_scores(feats); lat[name] = ms
    per = defaultdict(list)
    for (i, j, *_), sc in zip(rows, s): per[i].append((CV[j], float(sc)))
    ranked[name] = {offers[i]["offer_id"]: sorted(v, key=lambda x: -x[1]) for i, v in per.items()}
# raw single-signal rankers (no learning)
for k, key in (("IMG_pHash_only", "phash"), ("IMG_clip_only", "clip"), ("IMG_fashionclip_only", "fclip"), ("IMG_fashionsiglip_only", "fsiglip"), ("TXT_tfidf_only", "tfidf")):
    per = defaultdict(list)
    for i, j, f, *_ in rows:
        v = f[key]; sc = (-v if key == "phash" else v)
        if not np.isnan(sc): per[i].append((CV[j], float(sc)))
    ranked[k] = {offers[i]["offer_id"]: sorted(v, key=lambda x: -x[1]) for i, v in per.items()}
# M0 (real engine predictions from the baseline run) and its Python replica
real = {p["offer_id"]: p for p in map(json.loads, open(LAB + r"\runs\m0-pilot-v3\predictions-dev.jsonl", encoding="utf-8"))}
if not N_DX:   # the real engine's predictions were produced on the pilot catalog only
    ranked["M0_real_engine"] = {k: [(c["cv"], c["score"]) for c in p["candidates"]] for k, p in real.items()}
ranked["M0_python_replica"] = {o["offer_id"]: m0_rank(o) for o in offers}
parity = "n/a (distractor run)" if N_DX else sum(1 for o in offers if [c for c, _ in ranked["M0_python_replica"][o["offer_id"]]] == [c for c, _ in ranked["M0_real_engine"][o["offer_id"]]]
             and all(abs(a - b) < 1e-3 for (_, a), (_, b) in zip(ranked["M0_python_replica"][o["offer_id"]], ranked["M0_real_engine"][o["offer_id"]])))
print(f"M0 parity (python replica == real engine, same candidates/order/scores): {parity}/{len(offers)}")

# ---------------- evaluation ----------------
def cp_low(k, n): return None if n == 0 else round(100 * (beta.ppf(.05, k, n - k + 1) if k else 0), 2)
def pct(k, n): return None if n == 0 else round(100 * k / n, 1)
rng = np.random.default_rng(7)
by_rec = defaultdict(list)
for o in offers: by_rec[T[o["offer_id"]]["record_id"]].append(o["offer_id"])
INDEP = {rng.choice(sorted(v)) for v in by_rec.values()}
cand_recall = pct(sum(1 for i, o in enumerate(offers) if T[o["offer_id"]]["in_catalog"] and cvi.get(T[o["offer_id"]]["expected_canonical_variant"]) in cand_sets[i]),
                  sum(1 for o in offers if T[o["offer_id"]]["in_catalog"]))

def eval_ranker(name, R, learned):
    res = {}
    for scope, ids in (("all", [o["offer_id"] for o in offers]), ("independent", [o["offer_id"] for o in offers if o["offer_id"] in INDEP])):
        inc = [k for k in ids if T[k]["in_catalog"]]; new = [k for k in ids if not T[k]["in_catalog"]]
        def rank(k):
            lst = [c for c, _ in R.get(k, [])]; e = T[k]["expected_canonical_variant"]
            return lst.index(e) + 1 if e in lst else None
        r = {f"R@{n}": pct(sum(1 for k in inc if rank(k) and rank(k) <= n), len(inc)) for n in (1, 3, 5)}
        r["MRR"] = round(sum(1 / rank(k) for k in inc if rank(k)) / max(1, len(inc)), 3)
        cvp = dict(zip(CV, cv_cp))
        r["top1_wrong_sibling_pct"] = pct(sum(1 for k in inc if R.get(k) and R[k][0][0] != T[k]["expected_canonical_variant"]
                                              and cvp.get(R[k][0][0]) == cvp.get(T[k]["expected_canonical_variant"])), len(inc))
        if learned:
            # decision policy on OOF probabilities: AUTO-ACCEPT if p>=tau_auto, SUGGEST if p>=tau_suggest, else ABSTAIN
            top = {k: (R[k][0] if R.get(k) else (None, 0.0)) for k in ids}
            def acc(tau):
                a = [k for k in ids if top[k][1] >= tau]; ok = sum(1 for k in a if top[k][0] == T[k]["expected_canonical_variant"])
                return a, ok
            # tau_auto: smallest tau whose OBSERVED precision >= 99.5% on these OOF scores (dev-tuned; validation must confirm)
            taus = sorted({round(x[1], 4) for k in ids for x in R.get(k, [])[:1]})
            tau_auto = next((t for t in taus if (lambda a, ok: len(a) >= 20 and ok / len(a) >= .995)(*acc(t))), 1.01)
            a, ok = acc(tau_auto)
            r.update(tau_auto=tau_auto, auto_accept_coverage_pct=pct(len(a), len(ids)), auto_accept_n=len(a), auto_accept_correct=ok,
                     auto_accept_precision_pct=pct(ok, len(a)), auto_accept_precision_lower95=cp_low(ok, len(a)))
            for tau in (0.3, 0.5):
                r[f"new_products_suggested@{tau}_pct"] = pct(sum(1 for k in new if top[k][1] >= tau), len(new))
                r[f"abstain_new_products@{tau}_pct"] = pct(sum(1 for k in new if top[k][1] < tau), len(new))
                r[f"in_catalog_suggested_correct@{tau}_pct"] = pct(sum(1 for k in inc if top[k][1] >= tau and top[k][0] == T[k]["expected_canonical_variant"]), len(inc))
        else:
            r["new_products_with_any_candidate_pct"] = pct(sum(1 for k in new if R.get(k)), len(new))
        res[scope] = r
    return res

AR_ONLY = {"S02", "S05", "S06"}
def slices(R):
    out = {}
    grp = defaultdict(list)
    for o in offers:
        t = T[o["offer_id"]]
        if not t["in_catalog"]: continue
        grp["source=" + t["source"]].append(o["offer_id"])
        grp["store_lang=" + ("arabic_only" if o["store_id"] in AR_ONLY else "en_or_both")].append(o["offer_id"])
        for n in (t["noise"] or ["clean"]): grp["noise=" + n].append(o["offer_id"])
    for g, ids in sorted(grp.items()):
        hit = sum(1 for k in ids if R.get(k) and R[k][0][0] == T[k]["expected_canonical_variant"])
        out[g] = dict(n=len(ids), R1_pct=pct(hit, len(ids)))
    return out

report = dict(split="dev", offers=len(offers), canonical_variants=len(CV), distractor_variants=N_DX, candidate_generation_recall_pct=cand_recall,
              pairs_per_offer=round(len(rows) / len(offers), 1), feature_ms_per_offer=round(feat_time, 1), m0_parity=f"{parity}/{len(offers)}",
              engines={})
for name, R in ranked.items():
    report["engines"][name] = eval_ranker(name, R, learned=name in ENGINES)
    if name in lat: report["engines"][name]["scoring_ms_per_offer"] = round(lat[name], 2)
    if name in ("M0_python_replica", "M2_text_attrs", "M6_text_fashionsiglip", "M9_hybrid_all"):
        report["engines"][name]["slices_R1"] = slices(R)

# exact path: M0 vs M1
def exact_eval(pred):
    made = {k: v for k, v in pred.items() if v}
    ok = sum(1 for k, v in made.items() if v == T[k]["expected_canonical_variant"])
    return dict(proposals=len(made), coverage_pct=pct(len(made), len(offers)), correct=ok, wrong=len(made) - ok,
                precision_pct=pct(ok, len(made)), precision_lower95=cp_low(ok, len(made)))
m1 = {o["offer_id"]: m1_exact(o) for o in offers}
report["exact_path"] = dict(M0_real=exact_eval({k: p["exact_variant"] for k, p in real.items()}),
                            M1_identifiers_v2=exact_eval({k: v[0] for k, v in m1.items()}),
                            M1_conflicts_flagged=sum(1 for v in m1.values() if v[2]),
                            M1_conflicts_that_were_wrong_barcode=sum(1 for k, v in m1.items() if v[2] and T[k]["barcode_kind"] == "other_product"),
                            M1_invalid_checksums_rejected=sum(1 for v in m1.values() if v[1] == "gtin_invalid_checksum"),
                            M1_mpn_model_only=sum(1 for v in m1.values() if v[1] == "brand_mpn_model_only"))

# duplicate detection (same store), rule on images + text — swept on dev
dup_truth = {frozenset((k, T[k]["duplicate_of"])) for k in T if T[k]["duplicate_of"]}
E, idx = EMB["fashion_siglip"]
by_store = defaultdict(list)
for i, o in enumerate(offers): by_store[o["store_id"]].append(i)
O_TF = tf.transform(O_TXT)
pairs = []
for st, ix in by_store.items():
    for a in range(len(ix)):
        for b in range(a + 1, len(ix)):
            i, j = ix[a], ix[b]
            im = max(float(E[idx[x]] @ E[idx[y_]]) for x in offers[i]["images"] for y_ in offers[j]["images"])
            tx = float((O_TF[i] @ O_TF[j].T).toarray()[0, 0])
            pairs.append((im, tx, frozenset((offers[i]["offer_id"], offers[j]["offer_id"])) in dup_truth))
dup_res = {}
for im_t in (0.90, 0.95, 0.98):
    for tx_t in (0.5, 0.7, 0.85):
        flag = [p for p in pairs if p[0] >= im_t and p[1] >= tx_t]; tp = sum(p[2] for p in flag)
        dup_res[f"img>={im_t} & text>={tx_t}"] = dict(flagged=len(flag), tp=tp, precision_pct=pct(tp, len(flag)), recall_pct=pct(tp, len(dup_truth)))
report["duplicate_detection_same_store"] = dict(true_duplicate_pairs=len(dup_truth), same_store_pairs_checked=len(pairs), rules=dup_res, M0="none")

# wrong existing link detection (hybrid OOF probs)
H9 = ranked["M9_hybrid_all"]
wl = []
for l in links:
    k = l["offer_id"]; lst = dict(H9.get(k, [])); p_link = lst.get(l["canonical_variant_id"], 0.0)
    best = max(lst.items(), key=lambda x: x[1]) if lst else (None, 0.0)
    flagged = p_link < 0.3 and best[0] != l["canonical_variant_id"] and best[1] >= 0.5
    wl.append((flagged, not links_truth[k]["correct"]))
report["wrong_link_detection"] = dict(links=len(wl), wrong_links=sum(w for _, w in wl), flagged=sum(f for f, _ in wl),
                                      true_positives=sum(1 for f, w in wl if f and w), false_positives=sum(1 for f, w in wl if f and not w), M0="none")
report["models"] = json.load(open(CACHE + r"\models.json"))
json.dump(report, open(os.path.join(OUT, "dev-report.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1, default=float)
print(json.dumps({k: report[k] for k in ("candidate_generation_recall_pct", "pairs_per_offer", "feature_ms_per_offer", "m0_parity")}))
print(f"{'engine':26s} {'R@1':>6s} {'R@3':>6s} {'MRR':>6s} {'sib%':>5s} {'autoCov%':>8s} {'autoPrec':>8s} {'low95':>6s} {'newSug@.5':>9s} {'ms':>5s}")
for n, r in report["engines"].items():
    a = r["all"]
    print(f"{n:26s} {a['R@1']!s:>6s} {a['R@3']!s:>6s} {a['MRR']!s:>6s} {a['top1_wrong_sibling_pct']!s:>5s} {a.get('auto_accept_coverage_pct','-')!s:>8s} "
          f"{a.get('auto_accept_precision_pct','-')!s:>8s} {a.get('auto_accept_precision_lower95','-')!s:>6s} "
          f"{a.get('new_products_suggested@0.5_pct', a.get('new_products_with_any_candidate_pct','-'))!s:>9s} {r.get('scoring_ms_per_offer','-')!s:>5s}")
print("exact:", json.dumps(report["exact_path"]))
print("dup:", json.dumps(report["duplicate_detection_same_store"]["rules"]))
print("wrong links:", json.dumps(report["wrong_link_detection"]))
