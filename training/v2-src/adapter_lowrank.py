"""SUPERSEDED (Phase 7 R1, CX-7-1): its R@1 metric and loss scored row indices; use adapter.py with AD_RANK=r. Kept as history."""
"""PREREG-v2 E2 (regularised variant): low-rank residual adapter A = U V (rank AD_RANK), fixed temperature, AD_EPOCHS epochs.
trained with symmetric InfoNCE on (offer main photo, correct catalogue image) pairs from TRAIN groups that are NOT in the
ranker's training batch (so the ranker's out-of-fold thresholds are not inflated). Reads train truth only.
Usage: python -I -X utf8 adapter.py <ranker batch, e.g. train/batch-2000> <pool batch, e.g. train/batch-8000> <out.npz>
"""
import json, os, sys, time
import numpy as np, torch
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from v2_core import DATA, CACHE, load_cache
rank_batch, pool_batch, out = sys.argv[1:4]
assert rank_batch.startswith("train/") and pool_batch.startswith("train/")
tr = lambda b: [json.loads(l) for l in open(os.path.join(DATA, "truth", b, "offers-truth.jsonl"), encoding="utf-8")]
excluded = {t["group"] for t in tr(rank_batch)}
D = os.path.join(DATA, pool_batch); nm, sig, *_ = load_cache(os.path.join(CACHE, pool_batch.replace("/", os.sep)))
offers = {json.loads(l)["offer_id"]: json.loads(l) for l in open(os.path.join(D, "offers.jsonl"), encoding="utf-8")}
ci = json.load(open(os.path.join(D, "catalog-images.json"), encoding="utf-8"))
pairs = [(nm[offers[t["offer_id"]]["images"][0]], nm[ci[t["expected_canonical_variant"]][0]], t["group"])
         for t in tr(pool_batch) if t["in_catalog"] and t["group"] not in excluded]
groups = sorted({g for *_, g in pairs}); rng = np.random.default_rng(20261212)
val_g = set(rng.choice(groups, size=max(1, len(groups) // 10), replace=False))
trn = [p for p in pairs if p[2] not in val_g]; hold = [p for p in pairs if p[2] in val_g]
dev = "cuda"; X = torch.tensor(sig, device=dev)
d = X.shape[1]; R = int(os.environ.get("AD_RANK", "64")); U = (0.01 * torch.randn(d, R, device=dev)).requires_grad_(); V = torch.zeros(R, d, device=dev, requires_grad=True)
logit_t = torch.tensor(np.log(1 / 0.05), device=dev)            # fixed temperature (regularised variant)
A = None
opt = torch.optim.AdamW([U, V], lr=float(os.environ.get("AD_LR", "5e-4")), weight_decay=5e-2)
f = lambda Z: torch.nn.functional.normalize(Z + (Z @ U) @ V, dim=-1)
def r1(ps):
    with torch.no_grad():
        q = f(X[[a for a, _, _ in ps]]); c = f(X[[b for _, b, _ in ps]]); s = q @ c.T
        return float((s.argmax(1) == torch.arange(len(ps), device=dev)).float().mean())
base_r1 = None
with torch.no_grad():
    q = torch.nn.functional.normalize(X[[a for a, _, _ in hold]], dim=-1); c = torch.nn.functional.normalize(X[[b for _, b, _ in hold]], dim=-1)
    base_r1 = float(((q @ c.T).argmax(1) == torch.arange(len(hold), device=dev)).float().mean())
t0 = time.time(); torch.cuda.reset_peak_memory_stats(); hist = []
idx = np.arange(len(trn))
for ep in range(int(os.environ.get("AD_EPOCHS", "8"))):
    rng.shuffle(idx)
    for k in range(0, len(idx), 512):
        b = [trn[i] for i in idx[k:k + 512]]
        q = f(X[[a for a, _, _ in b]]); c = f(X[[c_ for _, c_, _ in b]]); s = logit_t.exp() * q @ c.T
        y = torch.arange(len(b), device=dev); loss = (torch.nn.functional.cross_entropy(s, y) + torch.nn.functional.cross_entropy(s.T, y)) / 2
        opt.zero_grad(); loss.backward(); opt.step()
    hist.append(dict(epoch=ep, loss=round(float(loss), 4), holdout_r1=round(r1(hold), 4)))
best = max(hist, key=lambda h: h["holdout_r1"])
np.savez(out, A=(U @ V).detach().cpu().numpy().astype(np.float32))
meta = dict(rank_batch=rank_batch, pool_batch=pool_batch, excluded_groups=len(excluded), train_pairs=len(trn), holdout_pairs=len(hold),
            holdout_r1_base=round(base_r1, 4), holdout_r1_final=hist[-1]["holdout_r1"], best_epoch=best, epochs=hist,
            seconds=round(time.time() - t0, 1), peak_gpu_mb=round(torch.cuda.max_memory_allocated() / 2**20), device=torch.cuda.get_device_name())
json.dump(meta, open(out.replace(".npz", ".json"), "w"), indent=1)
print(json.dumps({k: v for k, v in meta.items() if k != "epochs"}, indent=1))
