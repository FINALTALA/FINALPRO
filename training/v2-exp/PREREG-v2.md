# Track M — Phase 7 pre-registration (written BEFORE any validation or locked truth is read)

Written 2026-12-12 after Phase 6 acceptance (REVIEW-PHASE6-R6, ACCEPT). sha256 of this file is recorded in
`coordination/progress/M.md` before the first validation evaluation. Any change after that is logged below as an amendment
with its time and reason, and never uses locked-test information.

## 1. Data and roles
- Source: GLAMI-EM only (Apache-2.0), Phase 6 build. Train batches `data/train/batch-0500 .. batch-8000` (independent seeded
  draws of model groups); `data/validation` (500 groups, fixed); `data/test-locked` (1,000 groups, LOCK 2026-12-12T00:11:24).
- Train truth: used freely for training, feature design, cross-validated (group-wise) out-of-fold scores and THRESHOLDS.
- Validation truth: model selection only (design choice + training size). Every validation evaluation is logged in
  `ai/runs/validation-log.csv` (time, config hash, metrics). No threshold is fitted on validation.
- Locked truth: opened ONCE, by `ai/src/eval_locked.py`, after the release (model + thresholds) is frozen and its sha256 written.
- Engines read only engine-visible files (offers, catalog, catalog-images, images); truth paths are blocked by an audit hook in
  every engine-side script (same rule as v1 `infer.py`).

## 2. Task and decision
- For each offer, rank catalogue variants of the same split. In-catalogue offers have one correct variant
  (`expected_canonical_variant`); out-of-catalogue offers have none.
- Decision zones (same names as v1/E contract): AUTO (p_top >= tau_auto; lab evidence only, production auto-link stays OFF),
  SUGGEST (tau_suggest <= p_top < tau_auto), ABSTAIN (below tau_suggest).
- A **false match** = an AUTO decision whose top variant is not the correct one, including any AUTO on an out-of-catalogue offer.

## 3. Thresholds (fixed rules, fitted on train out-of-fold scores of the chosen training batch, group 5-fold)
- tau_auto = smallest threshold whose OOF AUTO set has Wilson one-sided 95% lower bound of precision >= 99.0% with n >= 100;
  if none exists, AUTO is disabled (tau_auto = 1.01) and reported so.
- tau_suggest = threshold maximising OOF decision accuracy (correct suggestion for in-catalogue, abstain for out-of-catalogue).
- v1 is run with its frozen thresholds unchanged (tau_auto 0.9981, tau_suggest 0.05).

## 4. Metrics (validation for selection; the same set once on locked)
- Ranking on in-catalogue offers: R@1, R@3, R@5, R@10, MRR.
- AUTO: coverage (share of all offers), observed precision, Wilson one-sided 95% lower bound, FMR = false matches / AUTO
  decisions with Clopper–Pearson one-sided 95% upper bound; out-of-catalogue AUTO count.
- Decision accuracy at tau_suggest; ABSTAIN share on out-of-catalogue offers.
- Latency per offer p50/p95 (excluding precomputed image embeddings, reported separately in ms/image on GPU), peak GPU memory,
  wall time per stage.
- **Independent subset**: one offer per model group (seeded choice, seed 20261212), used for every statistical bound.
- **Strata** (reported separately, never pooled into a single claim): (i) offers whose main photo is byte-identical (sha256) to
  the correct catalogue image ("shared photo") vs not; (ii) evidence classes from the Phase 6 coverage: visual+text,
  (a) GTIN synthetic, (b-partial) brand+MPN derived, (c) verified supplier code synthetic. Synthetic classes are labelled synthetic.
- Same-source caveat: all stores are GLAMI listings; cross-supplier matching is NOT shown by this data and is not claimed.

## 5. Production-gate check per evidence class (locked, independent subset)
- Eligible independent models of a class = model groups in the locked test with at least one in-catalogue offer of that class,
  one offer per group. Gate (from the plan): observed AUTO precision >= 99.5%, Wilson lower >= 99%, CP upper FMR <= 0.5%,
  n >= 598 at zero errors, plus 14 days of representative shadow traffic. The shadow period cannot happen in the lab, so every
  class is reported as **lab evidence only**; a class below 598 eligible models is reported as "below gate size".

## 6. Experiments (validation, in this order; each logged)
- E0 v1 frozen, unchanged code and model, run on the Phase 6 data through a path-only adapter (`ai/src/v1_adapter.py`).
- E1 v2-A: v1 feature set + text features on `title_src` (char tf-idf, token Jaccard), brand/type/audience agreement,
  identical-image sha256 and pHash distance, FashionSigLIP similarity (same frozen model files as v1), learned ranker
  (HistGradientBoosting) trained on train-batch pairs from candidate generation.
- E2 v2-B: E1 + a visual adapter (linear projection trained on train pairs over frozen SigLIP embeddings, GPU) — kept only if
  validation R@1 or AUTO coverage at equal precision improves.
- Learning curve for the chosen design: batches 500, 1,000, 2,000, 4,000; extend to 6,000 and 8,000 only if 2,000 -> 4,000 still
  improves validation R@1 by >= 0.5 points or AUTO coverage by >= 1 point.
- Selection: the best validated configuration (highest validation AUTO coverage at the threshold rule; ties by R@1), kept even if
  it is not the last one trained.

## 7. Locked run (once)
- Freeze release (model files, thresholds, code hashes) -> write sha256 -> run engine on test-locked -> evaluate once -> report.
  No change after seeing locked results; any change needs a new frozen version and a fresh unseen set.

## Amendments
- A1 (2026-12-12, before any locked-test access): E2 visual adapter rejected on a TRAIN hold-out (4 variants, hold-out R@1 43.4% ->
  43.6% at best); no validation evaluation spent on it.
- A2 (2026-12-12, before any locked-test access): parity test of the release engine against offline scores showed that the rank
  features (sig_rank, tfidf_rank) depended on the order of TIED scores (catalogue order), i.e. noise that production cannot
  reproduce, and that TF32 on the GPU made one-by-one image embeddings differ from batch ones (cos gap 1e-4). Fix = E1.1:
  rank = number of catalogue entries scoring strictly higher (tie-robust), TF32 off in the engine. The selected size (2,000 models)
  is retrained as E1.1-b2000 with the same threshold rule and evaluated once on validation (logged). E1.1 replaces E1 if the
  validation AUTO coverage under the rule is not lower by more than 1 point and false matches do not increase; otherwise the
  engine keeps E1 with the parity gap documented.
- A3 (2026-12-12, before any locked-test access): E1.1-b2000 had 1 validation false match vs 0 for E1-b2000, so by A2 the release
  keeps E1-b2000 (release v2-2026.12.12-f9ddcc-r2; the engine reproduces offline scores within 5e-6 on validation, top-1 and zone
  100% equal, ties following the indexing order). The single locked run also scores the frozen v1 engine (E0) on the same split
  for comparison; v1 is frozen, so this cannot tune anything. Both are evaluated once with the same evaluator.
- A4 (2026-12-12, AFTER the single locked run — documentation and corrections only; NO new selection, NO new threshold, the locked
  split is NOT reused; Codex R1 CX-7-1..10):
  * Naming: §7 "eval_locked.py" = `ai/src/evaluate.py` (the only script used). It is called once per engine, so the locked truth was
    read twice logically (v1, v2) in the one locked chain. Per-step timestamps were not logged in that chain.
  * CX-7-1: A1's E2 hold-out metric scored row indices; several offers share one target, so correct retrievals counted as errors.
    Corrected (identity R@1 vs a unique-variant gallery, same-target-aware loss) and rerun on TRAIN only: base 99.79% -> full-rank
    adapter 99.90% (1 offer of 975), low-rank 64 99.79%. E2 stays rejected, now because the photo-only baseline is already at the
    ceiling on in-catalogue pairs (gain = 1 offer) and the measured error is out-of-catalogue, which this adapter does not address.
    A corrected E2 is not evaluated on validation or locked; any adoption needs a new frozen version and a fresh unseen set.
  * CX-7-2: the v1 column is "v1 ranker under the uniform score policy". v1's own M1+M6 decisions are scored on VALIDATION only
    (`evaluate.py --v1-native`); on the locked split only their zone counts are reported (from predictions, truth not opened).
  * CX-7-4: the gate now decides on unrounded values (`stats_gate.py`); recomputed from stored locked counts: same flags.
  * CX-7-5: threshold rule unified in `thresholds.py` (exact cut points, tau_suggest <= tau_auto, accuracy at the final t); on the
    E1-b2000 train OOF scores it gives tau_auto identical and tau_suggest 0.68353182 vs 0.6835 with the same accuracy (95.937%).
    The frozen release keeps 0.6835. Offline inference no longer rounds scores (zone on full precision, as the engine).
  * MRR is MRR@10. The "visual+text" class label covers every in-catalogue offer (identifier signals not excluded).
  * A4 erratum (Codex R2 CX-7-10): the A3 phrase "ties following the indexing order" is inaccurate — the frozen E1 rank features use
    np.argsort default (not stable, no secondary key), so tie order is input-order sensitive and not guaranteed to keep the indexing
    order. The same inaccurate sentence remains inside the frozen r3 files (config.json parity_notes, an engine.py comment); they are
    not edited (see ERRATUM in FROZEN-v2-2026.12.12-f9ddcc-r3.txt). Parity "0.0" = exact (raw value recorded since R2).
