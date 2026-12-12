"""VIA matching engine v1 (experimental, frozen as M1 + M6). Engine-visible inputs ONLY:
lab/data/<split>/ (offers, catalog, catalog images) and lab/exp-cache/<split>/ (image signatures).
No truth path appears in this module.
"""
import json, os
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
import features as F

LAB = r"C:\fpwt\VIA-data\lab"
TEXT_FEATS = ["tfidf", "jacc", "brand", "type_same", "type_group", "aud", "color", "size", "gtin_eq", "gtin_valid", "mpn_eq"]
ALL_FEATS = TEXT_FEATS + ["phash", "dhash", "clip", "fsiglip"]
_POP = np.array([bin(i).count("1") for i in range(256)], dtype=np.uint8)

def popcount64(x):  # x: uint64 array
    return _POP[x.view(np.uint8)].reshape(*x.shape, 8).sum(-1)

class Split:
    def __init__(self, split):
        assert split in ("dev", "validation"), "engine runs on dev/validation only (never locked)"
        self.split = split
        D = fr"{LAB}\data\{split}"; C = fr"{LAB}\exp-cache\{split}"
        self.offers = [json.loads(l) for l in open(D + r"\offers.jsonl", encoding="utf-8")]
        cat = json.load(open(D + r"\catalog.json", encoding="utf-8"))
        self.cps = {p["canonical_product_id"]: p for p in cat["canonical_products"]}
        self.cvs = cat["canonical_variants"]
        self.CV = [v["canonical_variant_id"] for v in self.cvs]
        self.cv_cp = [v["canonical_product_id"] for v in self.cvs]
        self.cat_imgs = json.load(open(D + r"\catalog-images.json"))
        h = np.load(C + r"\hashes.npz"); self.hidx = {n: i for i, n in enumerate(h["names"])}
        self.ph, self.dh = h["phash"], h["dhash"]
        self.emb = {}
        for k in ("fashion_siglip", "clip_b32_laion"):
            z = np.load(C + fr"\emb_{k}.npz"); self.emb[k] = (z["emb"], {n: i for i, n in enumerate(z["names"])})
        self._prep()

    def _prep(self):
        o, c = self.offers, self.cvs
        otxt = lambda x: " ".join(s for s in [x["title_ar"], x["title_en"], x["brand"], x["colour"], x["size"]] if s)
        def ctxt(v):
            p = self.cps[v["canonical_product_id"]]; a = v["structural_attributes"]
            fam = F.color_family(a.get("color", ""))
            famw = " ".join(k["nameEn"] + " " + k["nameAr"] for k in F.COLORS if k["code"] == fam)
            return " ".join([p["brand"] if not p["is_no_brand"] else "", p["model_name"], F.type_text(p["via_type"]), a.get("color", ""), famw, a.get("size", "")])
        self.O_TXT = [F.norm(otxt(x)) for x in o]; self.C_TXT = [F.norm(ctxt(v)) for v in c]
        self.O_TOK = [set(t.split()) for t in self.O_TXT]; self.C_TOK = [set(t.split()) for t in self.C_TXT]
        tf = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True).fit(self.O_TXT + self.C_TXT)
        self.S_TFIDF = (tf.transform(self.O_TXT) @ tf.transform(self.C_TXT).T).toarray()
        self.O_COL = [F.color_family(x["colour"] or "", x["title_en"] or "", x["title_ar"] or "") for x in o]
        self.C_COL = [F.color_family(v["structural_attributes"].get("color", "")) for v in c]
        self.S_IMG = {k: self._sim(k) for k in self.emb}
        # per-offer image hashes; per-variant catalog image hash (or None)
        self.O_PH = [np.array([self.ph[self.hidx[im]] for im in x["images"]], dtype=np.uint64) for x in o]
        self.O_DH = [np.array([self.dh[self.hidx[im]] for im in x["images"]], dtype=np.uint64) for x in o]
        self.C_PH = [self.ph[self.hidx[self.cat_imgs[cv][0]]] if cv in self.cat_imgs else None for cv in self.CV]
        self.C_DH = [self.dh[self.hidx[self.cat_imgs[cv][0]]] if cv in self.cat_imgs else None for cv in self.CV]

    def _sim(self, k):
        E, idx = self.emb[k]
        has = np.array([cv in self.cat_imgs for cv in self.CV])
        cm = np.array([E[idx[self.cat_imgs[cv][0]]] if cv in self.cat_imgs else np.zeros(E.shape[1]) for cv in self.CV])
        M = np.full((len(self.offers), len(self.CV)), np.nan)
        for i, x in enumerate(self.offers):
            s = (np.array([E[idx[im]] for im in x["images"]]) @ cm.T).max(0); s[~has] = np.nan; M[i] = s
        return M

    # ---------------- candidate generation ----------------
    def candidates(self, i, mode="text+siglip", k=20):
        o = self.offers[i]
        if mode == "full": return list(range(len(self.CV)))
        c = set(np.argsort(-self.S_TFIDF[i])[:k])
        img = {"text+siglip": "fashion_siglip", "text+clip": "clip_b32_laion"}.get(mode)
        if img: c |= set(np.argsort(-np.nan_to_num(self.S_IMG[img][i], nan=-1))[:k])
        for j, v in enumerate(self.cvs):
            if (o["barcode"] and v["gtin"] == o["barcode"]) or (o["mpn"] and v["mpn"] and F.norm(v["mpn"]) == F.norm(o["mpn"])): c.add(j)
        prods = {self.cv_cp[j] for j in c}
        return sorted(c | {j for j in range(len(self.CV)) if self.cv_cp[j] in prods})

    # ---------------- pair features ----------------
    def feats(self, i, js):
        o = self.offers[i]; rows = []
        for j in js:
            v = self.cvs[j]; p = self.cps[v["canonical_product_id"]]; a = v["structural_attributes"]
            A, B = self.O_TOK[i], self.C_TOK[j]
            php = float(popcount64(self.O_PH[i] ^ self.C_PH[j]).min()) if self.C_PH[j] is not None else np.nan
            dhp = float(popcount64(self.O_DH[i] ^ self.C_DH[j]).min()) if self.C_DH[j] is not None else np.nan
            rows.append([self.S_TFIDF[i, j], len(A & B) / len(A | B) if A and B else 0.0,
                         F.brand_sim(o["brand"], None if p["is_no_brand"] else p["brand"]),
                         float(o["via_type"] == p["via_type"]), float(F.TYPES[o["via_type"]]["group"] == F.TYPES[p["via_type"]]["group"]),
                         -1.0 if not (o["audience"] and p["audience"]) else float(o["audience"] == p["audience"]),
                         -1.0 if (self.O_COL[i] is None or self.C_COL[j] is None) else float(self.O_COL[i] == self.C_COL[j]),
                         F.size_match(o["size"], a.get("size")),
                         float(bool(o["barcode"]) and o["barcode"] == v["gtin"]), float(F.gtin_valid(o["barcode"])) if o["barcode"] else -1.0,
                         float(bool(o["mpn"]) and bool(v["mpn"]) and F.norm(o["mpn"]) == F.norm(v["mpn"])),
                         php, dhp, self.S_IMG["clip_b32_laion"][i, j], self.S_IMG["fashion_siglip"][i, j]])
        return np.array(rows, dtype=float)

    # ---------------- M1 identifiers v2 ----------------
    def m1_exact(self, i):
        o = self.offers[i]
        if o["barcode"]:
            if not F.gtin_valid(o["barcode"]): return (None, "gtin_invalid_checksum", False, None)
            for v in self.cvs:
                if v["gtin"] == o["barcode"]:
                    p = self.cps[v["canonical_product_id"]]; bs = F.brand_sim(o["brand"], p["brand"])
                    conflict = (bs != -1.0 and bs < .75) or F.TYPES[o["via_type"]]["group"] != F.TYPES[p["via_type"]]["group"] or \
                               bool(o["audience"] and p["audience"] and o["audience"] != p["audience"])
                    return (None if conflict else v["canonical_variant_id"], "gtin", conflict, v["canonical_variant_id"])
        if o["mpn"]:
            hit = [v for v in self.cvs if v["mpn"] and F.norm(v["mpn"]) == F.norm(o["mpn"])
                   and (not o["brand"] or F.brand_sim(o["brand"], self.cps[v["canonical_product_id"]]["brand"]) >= .75)]
            if hit:
                oc = F.color_family(o["colour"] or "", o["title_en"] or "")
                ok = [v for v in hit if (oc is None or F.color_family(v["structural_attributes"].get("color", "")) in (None, oc))
                      and F.size_match(o["size"], v["structural_attributes"].get("size")) != 0.0]
                if len(ok) == 1 and oc is not None: return (ok[0]["canonical_variant_id"], "brand_mpn_variant", False, None)
                return (None, "brand_mpn_model_only", False, hit[0]["canonical_product_id"])
        return (None, None, False, None)

def feat_index(names): return [ALL_FEATS.index(n) for n in names]

def decide(p_top, tau_auto, tau_suggest):
    return "STRONG_SUGGEST" if p_top >= tau_auto else ("SUGGEST" if p_top >= tau_suggest else "ABSTAIN")
