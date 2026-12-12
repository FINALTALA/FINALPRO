# Phase 7 — engine v2 results (LAB EVIDENCE ONLY)

Pre-registration: exp/PREREG-v2.md (A1–A3, all before any locked access). Release: release/v2-2026.12.12-f9ddcc-r2
(frozen: release/FROZEN-v2-2026.12.12-f9ddcc-r2.txt). Locked run: once, runs/LOCKED (eval-v1.json, eval-v2.json, predictions.sha256,
locked-run.log; a first attempt failed in the image-cache step before any prediction or truth access: locked-run.attempt1.log).

## Validation (selection; runs/validation-log.csv)
| run | R@1 | AUTO coverage | AUTO precision | false matches |
|---|---|---|---|---|
| E0 v1 frozen | 98.02 | 5.43 | 100 | 0 |
| E1 b0500 | 97.91 | 56.87 | 99.11 | 7 |
| E1 b1000 | 98.95 | 43.27 | 100 | 0 |
| **E1 b2000 (selected)** | 99.07 | 57.02 | 100 | 0 |
| E1 b4000 | 99.42 | 56.87 | 99.87 | 1 |
| E1.1 b2000 (tie-robust ranks) | 99.19 | 56.80 | 99.87 | 1 (rejected by A2) |
Learning curve stopped at 4,000 (2,000->4,000: +0.35 R@1, no coverage gain; PREREG rule needs +0.5 / +1). E2 visual adapter
rejected on a train hold-out (A1). Thresholds come from train out-of-fold scores only.

## Locked test (2,705 offers, 693 catalogue variants, 1,000 model groups)
| | v1 frozen | v2 |
|---|---|---|
| R@1 (in catalogue) | 98.82 | 99.44 |
| AUTO coverage (all offers) | 6.65% (180) | 55.67% (1,506) |
| AUTO precision | 100% | 99.73% |
| false matches | 0 | 4 (all out-of-catalogue offers auto-linked to a similar product) |
| independent subset (1/group): AUTO n, precision, Wilson lower, CP upper FMR | 70, 100%, 96.28%, 4.19% | 642, 99.84%, 99.30%, 0.74% |
| decision accuracy | 89.24% | 97.78% |
| latency per offer p50/p95 (features+ranker, embeddings precomputed) | 3.4/7.4 ms | 10.8/17.0 ms |
Strata (independent, v2): shared photo 247/247 AUTO, 0 errors; no shared photo 394 AUTO of 436, 0 errors (CP upper 0.76%,
n < 598); out-of-catalogue 1 AUTO of 317 (the false match).
Evidence classes (in-catalogue offers only, one per group): visual+text 683 eligible, 645 AUTO, 0 errors, Wilson 99.58%,
CP upper FMR 0.46% (metrics met in the lab on in-catalogue offers); (a) 166, (b-partial) 132, (c) 72 eligible = below the 598 gate size.

## Production gate — NOT MET
- Including out-of-catalogue offers (new products), the independent CP upper FMR is 0.74% > 0.5%.
- No 14-day representative shadow period (impossible in the lab).
- Same source (GLAMI listings): cross-supplier matching is not shown. Brand values from Phase 6 are coarse (e.g. "Jeans" for
  Tommy Jeans and Pepe Jeans), and the shared-photo stratum (36% of in-catalogue offers) is easy.
- Classes (a)/(c) are synthetic; (b) full (colour + size) is not covered.
Main error type (train out-of-fold and locked): a new product of the same brand and type with a very similar photo is AUTO-linked.

## Resources
GPU RTX 4050 6 GB: image embedding 15.9 ms/img (SigLIP), 9.3 ms/img (CLIP), peak 1.3 GB; 18,071 + test-locked images cached once
by content. Training b2000: 74 s CPU. Engine (release) on validation: index 351 entries 48 s cold (model load + embeddings),
rank p50 80 ms / p95 104 ms per offer including on-the-fly query embedding.

## R1 fix round (2026-12-12) — see coordination/progress/PHASE7-REPORT.md §8. Release r3 = r2's model and thresholds + engine fixes;
not evaluated on the locked split. E2 corrected metric (train only): base 99.79% -> 99.90%, rejected (ceiling). v1 native decisions
(validation): EXACT_PROPOSAL 9.99% of offers at 100% precision. Gate decisions on unrounded values: unchanged. MRR columns are MRR@10.
