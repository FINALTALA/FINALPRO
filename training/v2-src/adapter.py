"""PREREG-v2 E2: visual adapter over frozen FashionSigLIP embeddings (GPU). Residual map f(x) = norm(x + A x), A init 0
(full rank), or A = U V with AD_RANK=r (low rank, fixed temperature; replaces adapter_lowrank.py). Trained with symmetric InfoNCE on
(offer main photo, correct catalogue image) pairs from TRAIN groups that are NOT in the ranker's training batch. Reads train truth only.

Phase 7 R1 (CX-7-1) — identity, not row index:
  * several offers share one target variant (and one catalogue image). Hold-out R@1 now ranks each hold-out offer against a gallery
    of UNIQUE target variants (one image each) and counts a hit when the retrieved variant IS the target variant;
  * in the loss, other rows of the batch with the SAME target variant are not negatives (masked out of the softmax);
  * --selftest checks both on a tiny synthetic case with 2+ offers of one target.
Usage: python -I -X utf8 adapter.py <ranker batch> <pool batch> <out.npz>      |      python adapter.py --selftest
"""
import json, os, sys, time
import numpy as np, torch
F = torch.nn.functional

def r1_identity(q_emb, q_target, g_emb, g_target):
    """q_emb [n,d], g_emb [m,d] normalised; q_target / g_target: lists of variant ids (g_target unique)."""
    assert len(set(g_target)) == len(g_target), "gallery must hold unique variants"
    pick = (q_emb @ g_emb.T).argmax(1).tolist()
    return sum(g_target[j] == t for j, t in zip(pick, q_target)) / len(q_target)
def info_nce_same_target(q, c, tgt, scale):
    """symmetric InfoNCE; tgt: LongTensor of target ids per row; same-target off-diagonal pairs are removed from the softmax."""
    s = scale * q @ c.T
    same = (tgt[:, None] == tgt[None, :]) & ~torch.eye(len(tgt), dtype=torch.bool, device=q.device)
    s = s.masked_fill(same, float("-inf")); y = torch.arange(len(tgt), device=q.device)
    return (F.cross_entropy(s, y) + F.cross_entropy(s.T, y)) / 2

if sys.argv[1:2] == ["--selftest"]:
    ok = True
    e = F.normalize(torch.tensor([[1., 0, 0], [0, 1, 0], [0, 0, 1]]), dim=-1)
    q = F.normalize(torch.tensor([[1., .1, 0], [1., 0, .1], [0, 1., .1]]), dim=-1)      # offers 0 and 1 share target "A"
    old = float(((q @ torch.stack([e[0], e[0], e[1]]).T).argmax(1) == torch.arange(3)).float().mean())   # pre-R1 row-index metric
    new = r1_identity(q, ["A", "A", "B"], e[:2], ["A", "B"])
    print(f"row-index R@1 (pre-R1) = {old:.3f}  identity R@1 = {new:.3f}"); ok &= new == 1.0 and old < 1.0
    c = torch.stack([e[0], e[0], e[1]]); tgt = torch.tensor([0, 0, 1])
    l_mask = float(info_nce_same_target(q, c, tgt, 20.0)); l_naive = float(info_nce_same_target(q, c, torch.tensor([0, 1, 2]), 20.0))
    print(f"loss same-target-aware = {l_mask:.4f}  naive = {l_naive:.4f}"); ok &= l_mask < l_naive
    print("SELFTEST", "PASS" if ok else "FAIL"); sys.exit(0 if ok else 1)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from v2_core import DATA, CACHE, load_cache
rank_batch, pool_batch, out = sys.argv[1:4]
assert rank_batch.startswith("train/") and pool_batch.startswith("train/")
tr = lambda b: [json.loads(l) for l in open(os.path.join(DATA, "truth", b, "offers-truth.jsonl"), encoding="utf-8")]
excluded = {t["group"] for t in tr(rank_batch)}
D = os.path.join(DATA, pool_batch); nm, sig, *_ = load_cache(os.path.join(CACHE, pool_batch.replace("/", os.sep)))
offers = {json.loads(l)["offer_id"]: json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")}
ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
pairs = [(nm[offers[t["offer_id"]]["images"][0]], nm[ci[t["expected_canonical_variant"]][0]], t["group"], t["expected_canonical_variant"])
         for t in tr(pool_batch) if t["in_catalog"] and t["group"] not in excluded]
groups = sorted({p[2] for p in pairs}); rng = np.random.default_rng(20261212)
val_g = set(rng.choice(groups, size=max(1, len(groups) // 10), replace=False))
trn = [p for p in pairs if p[2] not in val_g]; hold = [p for p in pairs if p[2] in val_g]
vid = {v: i for i, v in enumerate(sorted({p[3] for p in pairs}))}
gal = {}
for p in hold: gal.setdefault(p[3], p[1])                    # one catalogue image per unique hold-out target variant
g_ids = sorted(gal); dev = "cuda"; X = torch.tensor(sig, device=dev); d = X.shape[1]
R = int(os.environ.get("AD_RANK", "0"))
if R:
    U = (0.01 * torch.randn(d, R, device=dev)).requires_grad_(); V = torch.zeros(R, d, device=dev, requires_grad=True)
    logit_t = torch.tensor(np.log(1 / 0.05), device=dev); params = [U, V]; f = lambda Z: F.normalize(Z + (Z @ U) @ V, dim=-1)
    opt = torch.optim.AdamW(params, lr=float(os.environ.get("AD_LR", "5e-4")), weight_decay=5e-2); EP = int(os.environ.get("AD_EPOCHS", "8"))
else:
    A = torch.zeros(d, d, device=dev, requires_grad=True); logit_t = torch.tensor(np.log(1 / 0.05), device=dev, requires_grad=True)
    params = [A, logit_t]; f = lambda Z: F.normalize(Z + Z @ A, dim=-1)
    opt = torch.optim.AdamW(params, lr=1e-3, weight_decay=1e-2); EP = 30
def r1(fn):
    with torch.no_grad():
        return r1_identity(fn(X[[p[0] for p in hold]]), [p[3] for p in hold], fn(X[[gal[v] for v in g_ids]]), g_ids)
base_r1 = r1(lambda Z: F.normalize(Z, dim=-1))
t0 = time.time(); torch.cuda.reset_peak_memory_stats(); hist = []; idx = np.arange(len(trn))
for ep in range(EP):
    rng.shuffle(idx)
    for k in range(0, len(idx), 512):
        b = [trn[i] for i in idx[k:k + 512]]
        q = f(X[[p[0] for p in b]]); c = f(X[[p[1] for p in b]]); tgt = torch.tensor([vid[p[3]] for p in b], device=dev)
        loss = info_nce_same_target(q, c, tgt, logit_t.exp()); opt.zero_grad(); loss.backward(); opt.step()
    hist.append(dict(epoch=ep, loss=round(float(loss), 4), holdout_r1=round(r1(f), 4)))
best = max(hist, key=lambda h: h["holdout_r1"])
Aout = ((U @ V) if R else A).detach().cpu().numpy().astype(np.float32); np.savez(out, A=Aout)
meta = dict(rank_batch=rank_batch, pool_batch=pool_batch, excluded_groups=len(excluded), train_pairs=len(trn), holdout_pairs=len(hold),
            holdout_unique_variants=len(g_ids), metric="identity R@1 vs unique-variant gallery (R1 CX-7-1)", rank=R or "full",
            holdout_r1_base=round(base_r1, 4), holdout_r1_final=hist[-1]["holdout_r1"], best_epoch=best, epochs=hist,
            seconds=round(time.time() - t0, 1), peak_gpu_mb=round(torch.cuda.max_memory_allocated() / 2**20), device=torch.cuda.get_device_name())
json.dump(meta, open(out.replace(".npz", ".json"), "w"), indent=1)
print(json.dumps({k: v for k, v in meta.items() if k != "epochs"}, indent=1))
