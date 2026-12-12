"""Threshold rules (PREREG-v2 §3), Phase 7 R1 (CX-7-5): one definition shared by training and checks.
Both thresholds are chosen on TRAIN out-of-fold scores at FULL precision, over the actual cut points (the distinct observed
scores; a threshold t means "p >= t"), with no rounding grid.
  tau_auto    = the smallest cut point whose AUTO set (p >= t) has n >= 100 and Wilson one-sided 95% lower precision >= 0.99.
  tau_suggest = among cut points t <= tau_auto, the one maximising decision accuracy (AUTO/SUGGEST correct on top-1, ABSTAIN
                correct on out-of-catalogue); ties -> the smallest t. The accuracy reported is the accuracy AT the returned t.
Before R1, train_v2.py searched tau_suggest on a 4-decimal grid and clipped it to tau_auto afterwards (reported accuracy at
the unclipped value). The frozen E1 release keeps the thresholds it was trained with."""
import numpy as np
Z = 1.6448536269514722
def wilson_lower(k, n):
    p = k / n; d = 1 + Z * Z / n
    return (p + Z * Z / (2 * n) - Z * ((p * (1 - p) / n + Z * Z / (4 * n * n)) ** 0.5)) / d
def choose(ptop, top_ok, inc, min_n=100, wl=0.99):
    ptop = np.asarray(ptop, float); top_ok = np.asarray(top_ok, bool); inc = np.asarray(inc, bool)
    order = np.argsort(-ptop, kind="stable"); cum_ok = np.cumsum(top_ok[order]); tau_auto, auto_n = None, 0
    for n in range(min_n, len(order) + 1):
        if n < len(order) and ptop[order[n]] == ptop[order[n - 1]]: continue
        if wilson_lower(cum_ok[n - 1], n) >= wl: tau_auto, auto_n = float(ptop[order[n - 1]]), n
    cap = tau_auto if tau_auto is not None else float("inf")
    best_acc, tau_suggest = -1.0, None
    for t in np.unique(ptop):                       # ascending -> ties keep the smallest t
        if t > cap: break
        acc = float(np.mean(np.where(ptop >= t, top_ok, ~inc)))
        if acc > best_acc: best_acc, tau_suggest = acc, float(t)
    return dict(tau_auto=tau_auto, auto_n=auto_n, tau_suggest=tau_suggest, decision_accuracy_at_tau_suggest=best_acc)
def old_rule(ptop, top_ok, inc):
    """the pre-R1 train_v2.py rule, kept only to compare (CX-7-5 evidence)"""
    ptop = np.asarray(ptop, float); top_ok = np.asarray(top_ok, bool); inc = np.asarray(inc, bool)
    order = np.argsort(-ptop); cum_ok = np.cumsum(top_ok[order]); tau_auto = 1.01
    for n in range(100, len(order) + 1):
        if n < len(order) and ptop[order[n]] == ptop[order[n - 1]]: continue
        if wilson_lower(cum_ok[n - 1], n) >= 0.99: tau_auto = float(ptop[order[n - 1]])
    best = (-1, 0.05)
    for t in np.unique(np.round(ptop, 4)):
        acc = np.mean(np.where(ptop >= t, top_ok, ~inc))
        if acc > best[0]: best = (acc, float(t))
    return dict(tau_auto=tau_auto, tau_suggest=min(best[1], tau_auto), reported_accuracy=float(best[0]))
