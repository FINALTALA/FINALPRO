# VIA lab v2 — Phase 6 data card (GLAMI-EM) — 2026-12-11 (R2)

**Source.** GLAMI-EM, Apache-2.0, Hub revision `155003869a7f…`. Real cross-country listings of the same product: 13 country sites, titles in 13 languages, local prices, one 200×240 photo per listing.
- Owner-approved on 2026-12-11 with conditions (label check, only the needed images, model-level splits). Telegram blocked, ABO cancelled.
- Download: 8 of 42 shards (3.4 GB). The cost case is in runs/phase6/SOURCES.md; owner to confirm the "shard = download unit" interpretation.
- Raw-input hashes: MANIFEST/raw-inputs.sha256.

## Pipeline, counts, coverage
Current numbers are in coordination/progress/PHASE6-REPORT.md (consolidated after R2); stage reports are in data/work/stage-*-report.json and MANIFEST/leakage-report.json. Download analysis: runs/phase6/SOURCES.md (8 shards, NOT the minimum; owner decision pending).

## Real / derived / synthetic
Every truth row has `provenance` per present field (values real | derived | synthetic only) plus a `provenance_note`.
- **Real:** title_src, price, main image (images[0]), label.
- **Derived:** store_id (country site), currency, title_lang, via_type, audience, brand, mpn (a code from the real title).
- **Synthetic:** title_ar, seller_sku, condition (assumed NEW), barcode + gtin_scope, supplier_id, supplier_code, size charts (images[1]).
- **Synthetic GTINs:** prefix 15x, chosen as believed unassigned by GS1. Not verified; lab only.

## Limits
1. **Label noise.** The raw-title audit found 1–3 noisy labels out of 40 (data/work/LABEL-AUDIT.md). That is far above the 0.5% FMR gate. GLAMI results are LAB evidence and cannot certify the production gate.
2. **Easy pairs.** About 33–36% of evaluation pairs share an identical photo, so report by stratum.
3. **No colour or size text.** Variants are colour-level labels; size-system logic can't be tested.
4. **Non-Arabic text.** Titles are in 13 European languages and the Arabic title is synthetic and minimal.
5. **One source.** All listings come from one retailer group's country sites, so this shows cross-store matching inside one source, not independent suppliers.
6. **Evidence classes.** The counts below are PRELIMINARY coverage (model groups in the locked test with an offer of that kind): "visual + text" 683, (a) 166, (b-partial) 132, (c) 72. None of them is yet shown to be 598 eligible independent models; eligibility is defined by M in its pre-registered Phase 7 plan. Synthetic classes are reported as synthetic.
