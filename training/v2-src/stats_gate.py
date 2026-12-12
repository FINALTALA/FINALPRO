"""One-sided 95% bounds and the production-gate decision (PREREG-v2 §4-5). Phase 7 R1 (CX-7-4): the gate compares the
UNROUNDED values; rounding is for display only. Bounds are inferential only on independent (one-offer-per-group) samples."""
from scipy.stats import beta
Z = 1.6448536269514722   # one-sided 95%
GATE = dict(precision=0.995, wilson_lower=0.99, fmr_cp_upper=0.005, min_n=598)
def wilson_lower(k, n):
    if n == 0: return None
    p = k / n; d = 1 + Z * Z / n
    return (p + Z * Z / (2 * n) - Z * ((p * (1 - p) / n + Z * Z / (4 * n * n)) ** 0.5)) / d
def cp_upper(x, n):
    if n == 0: return None
    return 1.0 if x == n else float(beta.ppf(0.95, x + 1, n - x))
def gate(ok, n):
    """ok correct AUTO decisions out of n AUTO decisions on an independent sample -> (met, raw values)"""
    if n == 0: return False, dict(precision=None, wilson_lower=None, fmr_cp_upper=None)
    raw = dict(precision=ok / n, wilson_lower=wilson_lower(ok, n), fmr_cp_upper=cp_upper(n - ok, n))
    met = (n >= GATE["min_n"] and raw["precision"] >= GATE["precision"] and raw["wilson_lower"] >= GATE["wilson_lower"]
           and raw["fmr_cp_upper"] <= GATE["fmr_cp_upper"])
    return met, raw
pct = lambda x: None if x is None else round(100 * x, 2)
