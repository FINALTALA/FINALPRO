"""DEV ONLY, exploratory. M7: zero-shot image attributes (CLIP ViT-B/32 text tower, offline; FashionSigLIP tokenizer is not cached) as contradiction
features: image-predicted VIA type / colour family vs the candidate's type / colour. Also CPU timing for FashionSigLIP.
Not part of the frozen engine."""
import hashlib, json, os, sys, time
os.environ["HF_HOME"] = r"C:\fpwt\VIA-data\tools\hf-cache"; os.environ["HF_HUB_OFFLINE"] = "1"; os.environ["TRANSFORMERS_OFFLINE"] = "1"
import numpy as np, torch, open_clip
from PIL import Image
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.model_selection import GroupKFold
sys.path.insert(0, os.path.dirname(__file__))
import engine_v1 as E, features as F

LAB = E.LAB; OUT = LAB + r"\runs\phase4-final"
S = E.Split("dev")
T = {t["offer_id"]: t for t in map(json.loads, open(LAB + r"\truth\dev\offers-truth.jsonl", encoding="utf-8"))}
model, _, pre = open_clip.create_model_and_transforms("hf-hub:laion/CLIP-ViT-B-32-laion2B-s34B-b79K")
tok = open_clip.get_tokenizer("ViT-B-32")  # bundled BPE tokenizer: no download
dev = "cuda"; model = model.to(dev).eval()
types = list(F.TYPES); colors = [c["code"] for c in F.COLORS]
with torch.no_grad():
    tt = torch.nn.functional.normalize(model.encode_text(tok([f"a photo of a {F.TYPES[c]['nameEn'].split(' / ')[0].lower()}" for c in types]).to(dev)).float(), dim=-1)
    ct = torch.nn.functional.normalize(model.encode_text(tok([f"a {c['nameEn'].lower()} fashion item" for c in F.COLORS]).to(dev)).float(), dim=-1)
Emb, idx = S.emb["clip_b32_laion"]
Et = torch.tensor(Emb, device=dev)
zs_type = {n: types[int(k)] for n, k in zip(idx, (Et @ tt.T).argmax(1).cpu().numpy())}
zs_col = {n: colors[int(k)] for n, k in zip(idx, (Et @ ct.T).argmax(1).cpu().numpy())}
# zero-shot accuracy vs the offer's own claimed (true-source) type/colour, as a sanity check
acc_t = np.mean([zs_type[o["images"][0]] == S.cps[S.cv_cp[0]]["via_type"] for o in S.offers[:1]])  # placeholder overwritten below
tt_hits = sum(1 for o in S.offers if zs_type[o["images"][0]] == T[o["offer_id"]] and False)
recs = {r["record_id"]: r for r in json.load(open(LAB + r"\truth\dev\source-records.json", encoding="utf-8"))}
type_acc = np.mean([zs_type[o["images"][0]] == recs[T[o["offer_id"]]["record_id"]]["via_type"] for o in S.offers])
group_acc = np.mean([F.TYPES[zs_type[o["images"][0]]]["group"] == F.TYPES[recs[T[o["offer_id"]]["record_id"]]["via_type"]]["group"] for o in S.offers])

def m7_feats(i, js):
    o = S.offers[i]; ot = [zs_type[im] for im in o["images"]]; oc = [zs_col[im] for im in o["images"]]
    out = []
    for j in js:
        p = S.cps[S.cv_cp[j]]
        out.append([float(p["via_type"] in ot), float(any(F.TYPES[t]["group"] == F.TYPES[p["via_type"]]["group"] for t in ot)),
                    -1.0 if S.C_COL[j] is None else float(S.C_COL[j] in oc)])
    return np.array(out)

X, y, g, oi, cj, Xm = [], [], [], [], [], []
for i, o in enumerate(S.offers):
    js = S.candidates(i, "text+siglip"); t = T[o["offer_id"]]
    X.append(S.feats(i, js)); Xm.append(m7_feats(i, js)); y += [int(S.CV[j] == t["expected_canonical_variant"]) for j in js]
    g += [t["group"]] * len(js); oi += [i] * len(js); cj += js
X, Xm, y, g, oi, cj = np.vstack(X), np.vstack(Xm), np.array(y), np.array(g), np.array(oi), np.array(cj)
def oof(M):
    s = np.zeros(len(y))
    for tr, te in GroupKFold(5).split(M, y, g):
        s[te] = HistGradientBoostingClassifier(max_iter=300, learning_rate=0.08, random_state=7).fit(M[tr], y[tr]).predict_proba(M[te])[:, 1]
    return s
def r1(s, filt=None):
    best = {}
    for k in np.argsort(-s):
        if oi[k] not in best: best[oi[k]] = S.CV[cj[k]]
    inc = [i for i, o in enumerate(S.offers) if T[o["offer_id"]]["in_catalog"] and (filt is None or filt(T[o["offer_id"]]))]
    return round(100 * sum(best[i] == T[S.offers[i]["offer_id"]]["expected_canonical_variant"] for i in inc) / len(inc), 1), len(inc)
base = X[:, E.feat_index(E.TEXT_FEATS + ["fsiglip"])]
s6, s7 = oof(base), oof(np.hstack([base, Xm]))
res = dict(zero_shot_type_accuracy_pct=round(100 * type_acc, 1), zero_shot_type_group_accuracy_pct=round(100 * group_acc, 1),
           M6_R1=r1(s6), M6_plus_M7_R1=r1(s7),
           colour_wrong=dict(M6=r1(s6, lambda t: "colour_wrong" in t["noise"]), M7=r1(s7, lambda t: "colour_wrong" in t["noise"])),
           type_wrong=dict(M6=r1(s6, lambda t: "type_wrong" in t["noise"]), M7=r1(s7, lambda t: "type_wrong" in t["noise"])))
# CPU cost for FashionSigLIP image embedding (production without GPU)
model_cpu = model.to("cpu"); sample = [os.path.join(LAB, "data", "dev", "images", o["images"][0]) for o in S.offers[:64]]
t0 = time.time()
with torch.no_grad(): model_cpu.encode_image(torch.stack([pre(Image.open(p).convert("RGB")) for p in sample]))
res["clip_b32_cpu_ms_per_image"] = round(1000 * (time.time() - t0) / len(sample), 1)
json.dump(res, open(OUT + r"\dev-m7-and-cpu.json", "w"), indent=1); print(json.dumps(res))
