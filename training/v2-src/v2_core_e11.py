"""VIA engine v2 core (PREREG-v2 E1): candidate generation + pair features over ENGINE-VISIBLE inputs only
(offers, catalog, catalog-images, image cache). Shared by training (train batches), validation inference and the release engine.
No truth path appears in this module.
"""
import json, os, re
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from rapidfuzz import fuzz
import sys
sys.path.insert(0, r"C:\fpwt\VIA-data\tools\via-lab-py\exp")
import features as F   # v1 normalisers and type table (read-only import)

DATA = r"C:\fpwt\VIA-data\lab-v2\data"; CACHE = r"C:\fpwt\VIA-data\lab-v2\ai\cache"
FEATS = ["sig", "sig_rank", "sig_gap", "sig_n90", "clip", "sha_eq", "ph_min", "dh_min", "img_n",
         "tfidf", "tfidf_rank", "brand_sim", "brand_in_title", "model_in_title", "type_same", "type_group", "aud",
         "gtin_eq", "gtin_valid", "mpn_eq", "sup_eq", "sup_conflict", "cat_has_brand"]
_POP = np.array([bin(i).count("1") for i in range(256)], dtype=np.uint8)
def popcount64(x): return _POP[x.view(np.uint8)].reshape(*x.shape, 8).sum(-1)

def offer_text(o): return F.norm(" ".join(s for s in [o.get("title_src"), o.get("brand"), o.get("mpn")] if s))
def cat_text(p, v):
    return F.norm(" ".join(s for s in [p.get("brand") if not p.get("is_no_brand") else "", p.get("model_name"), v.get("mpn"),
                                       F.type_text(p["via_type"])] if s))

class V2Split:
    def __init__(self, split=None, offers=None, catalog=None, cat_imgs=None, cache=None, k_img=20, k_txt=20):
        if split is not None:
            D = os.path.join(DATA, split); C = os.path.join(CACHE, split.replace("/", os.sep))
            offers = [json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")]
            catalog = json.load(open(os.path.join(D, "catalog.json"), encoding="utf-8"))
            cat_imgs = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
            cache = load_cache(C)
        self.offers = offers; self.cps = {p["canonical_product_id"]: p for p in catalog["canonical_products"]}
        self.cvs = catalog["canonical_variants"]; self.CV = [v["canonical_variant_id"] for v in self.cvs]
        self.cat_imgs = cat_imgs; self.k_img, self.k_txt = k_img, k_txt
        nm, sig, clip, ph, dh, fsha = cache
        cv_img = [cat_imgs[cv][0] for cv in self.CV]
        self.C_SIG = np.stack([sig[nm[n]] for n in cv_img]); self.C_CLIP = np.stack([clip[nm[n]] for n in cv_img])
        self.C_PH = np.array([ph[nm[n]] for n in cv_img], dtype=np.uint64); self.C_DH = np.array([dh[nm[n]] for n in cv_img], dtype=np.uint64)
        self.C_SHA = [fsha[n] for n in cv_img]
        self.O_IMG = [[nm[n] for n in o["images"][:1]] for o in offers]          # main photo only (extras are size charts)
        self.O_SHA = [fsha[o["images"][0]] for o in offers]
        self.sig, self.clip, self.ph, self.dh = sig, clip, ph, dh
        prods = [self.cps[v["canonical_product_id"]] for v in self.cvs]
        self.C_TXT = [cat_text(p, v) for p, v in zip(prods, self.cvs)]; self.O_TXT = [offer_text(o) for o in offers]
        self.tf = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1).fit(self.C_TXT + self.O_TXT)
        self.XC = self.tf.transform(self.C_TXT)
        self.prods = prods

    def offer_scores(self, i):
        """Similarity rows of offer i against every catalogue variant."""
        sig = (self.sig[self.O_IMG[i]] @ self.C_SIG.T).max(0)
        clip = (self.clip[self.O_IMG[i]] @ self.C_CLIP.T).max(0)
        tf = (self.tf.transform([self.O_TXT[i]]) @ self.XC.T).toarray()[0]
        return sig, clip, tf

    def candidates(self, i, sig, tf):
        o = self.offers[i]
        c = set(np.argsort(-sig)[:self.k_img]) | set(np.argsort(-tf)[:self.k_txt])
        for j, v in enumerate(self.cvs):
            if (o.get("barcode") and v.get("gtin") == o["barcode"]) or \
               (o.get("mpn") and v.get("mpn") and F.norm(v["mpn"]) == F.norm(o["mpn"])) or \
               (o.get("supplier_code") and any(s["code"] == o["supplier_code"] for s in v.get("supplier_codes") or [])):
                c.add(j)
        return sorted(c)

    def feats(self, i):
        o = self.offers[i]; sig, clip, tf = self.offer_scores(i); js = self.candidates(i, sig, tf)
        sig_order = np.argsort(-sig); srt = np.sort(sig); sig_rank = len(sig) - np.searchsorted(srt, sig, side="right")   # E1.1: tie-robust
        srt_tf = np.sort(tf); tf_rank = len(tf) - np.searchsorted(srt_tf, tf, side="right")                                   # E1.1: tie-robust
        top2 = sig[sig_order[:2]]; n90 = float((sig >= 0.9).sum())
        oph = np.array([self.ph[k] for k in self.O_IMG[i]], dtype=np.uint64); odh = np.array([self.dh[k] for k in self.O_IMG[i]], dtype=np.uint64)
        title = F.norm(o.get("title_src") or ""); ttoks = set(title.split())
        rows = []
        for j in js:
            v = self.cvs[j]; p = self.prods[j]; pb = None if p.get("is_no_brand") else p.get("brand")
            best_other = top2[1] if (j == sig_order[0]) else top2[0]
            sc = v.get("supplier_codes") or []
            sup_eq = float(bool(o.get("supplier_code")) and any(s["code"] == o["supplier_code"] and s["supplier_id"] == o.get("supplier_id")
                                                                 and s.get("verified") for s in sc))
            sup_conf = float(bool(o.get("supplier_code")) and any(s["supplier_id"] == o.get("supplier_id") and s["code"] != o["supplier_code"] for s in sc))
            mn = F.norm(p.get("model_name") or "")
            rows.append([sig[j], sig_rank[j], sig[j] - best_other, n90, clip[j], float(self.O_SHA[i] == self.C_SHA[j]),
                         float(popcount64(oph ^ self.C_PH[j]).min()), float(popcount64(odh ^ self.C_DH[j]).min()), float(len(o["images"])),
                         tf[j], tf_rank[j], F.brand_sim(o.get("brand"), pb),
                         -1.0 if not pb else float(F.norm(pb).replace(" ", "") in title.replace(" ", "")),
                         -1.0 if not mn else float(mn.replace(" ", "") in title.replace(" ", "") or bool(set(mn.split()) & ttoks)),
                         float(o["via_type"] == p["via_type"]), float(F.TYPES[o["via_type"]]["group"] == F.TYPES[p["via_type"]]["group"]),
                         -1.0 if not (o.get("audience") and p.get("audience")) else float(o["audience"] == p["audience"]),
                         float(bool(o.get("barcode")) and o["barcode"] == v.get("gtin")),
                         float(F.gtin_valid(o["barcode"])) if o.get("barcode") else -1.0,
                         float(bool(o.get("mpn")) and bool(v.get("mpn")) and F.norm(o["mpn"]) == F.norm(v["mpn"])),
                         sup_eq, sup_conf, float(bool(pb))])
        return js, np.array(rows, dtype=np.float32)

def load_cache(C):
    h = np.load(os.path.join(C, "hashes.npz")); names = list(h["names"]); nm = {n: k for k, n in enumerate(names)}
    sig = np.load(os.path.join(C, "emb_fashion_siglip.npz")); clip = np.load(os.path.join(C, "emb_clip_b32_laion.npz"))
    assert list(sig["names"]) == names == list(clip["names"])
    fsha = json.load(open(os.path.join(C, "file-sha256.json")))["names_to_sha256"]
    return nm, sig["emb"].astype(np.float32), clip["emb"].astype(np.float32), h["phash"], h["dhash"], fsha
