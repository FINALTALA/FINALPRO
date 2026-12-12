"""CX-7-4 boundary tests: the gate decides on unrounded values (values on both sides of each limit)."""
import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))
import stats_gate as G
fails = 0
def check(name, cond):
    global fails; print(("PASS " if cond else "FAIL ") + name); fails += not cond
# 1. CP upper just above 0.5% rounds to 0.50% for display but must FAIL the gate.
n0 = next(n for n in range(598, 5000) if G.cp_upper(0, n) <= 0.005)          # smallest n with 0 errors passing CP
check(f"0 errors, n={n0}: CP {G.cp_upper(0, n0):.6f} <= 0.005 -> gate met", G.gate(n0, n0)[0])
check(f"0 errors, n={n0-1}: CP {G.cp_upper(0, n0-1):.6f} > 0.005 -> gate NOT met", not G.gate(n0 - 1, n0 - 1)[0])
x = G.cp_upper(0, n0 - 1); check(f"n={n0-1}: CP {x:.6f} is displayed as {G.pct(x)}% yet the gate is NOT met", G.pct(x) == 0.5 and not G.gate(n0 - 1, n0 - 1)[0])
# 2. a synthetic raw value of 0.00504 (0.504%): displayed 0.50, must not pass
check("0.504% shown as 0.5", G.pct(0.00504) == 0.5)
check("0.504% > 0.5% limit on raw", not (0.00504 <= G.GATE["fmr_cp_upper"]))
# 3. Wilson lower: find n with 1 error at the 0.99 boundary
n1 = next(n for n in range(2, 20000) if G.wilson_lower(n - 1, n) >= 0.99)
check(f"1 error n={n1}: wilson {G.wilson_lower(n1-1, n1):.6f} >= 0.99", G.wilson_lower(n1 - 1, n1) >= 0.99)
check(f"1 error n={n1-1}: wilson {G.wilson_lower(n1-2, n1-1):.6f} < 0.99", G.wilson_lower(n1 - 2, n1 - 1) < 0.99)
# 4. min_n boundary
check("597 of 597 correct -> NOT met (size)", not G.gate(597, 597)[0])
# 5. Phase 7 locked v2 independent subset (642 AUTO, 1 error) recomputed from stored counts -> NOT met
met, raw = G.gate(641, 642); check(f"locked v2 indep 641/642: CP {raw['fmr_cp_upper']:.6f} -> NOT met", not met)
# 6. visual+text class (645 AUTO, 0 errors) recomputed raw
met, raw = G.gate(645, 645); print(f"INFO visual+text 645/645 raw: precision={raw['precision']}, wilson={raw['wilson_lower']:.6f}, cp={raw['fmr_cp_upper']:.6f}, met={met}")
print("RESULT", "PASS" if not fails else f"FAIL ({fails})"); sys.exit(1 if fails else 0)
