/**
 * M0 harness — runs VIA's REAL compiled MatchingService (lab build, unmodified) against lab data,
 * with an in-memory adapter implementing exactly the Prisma calls the service makes.
 * Reads ONLY  C:\fpwt\VIA-data\lab\data\<split>\ (never the truth folder).
 * Usage: node m0-harness.cjs <split> <runDir>
 */
const fs = require('fs');
const path = require('path');
const LAB_DIST = 'C:/fpwt/via-matching-lab/apps/api/dist/src/matching/matching.service.js';
const { MatchingService } = require(LAB_DIST);

const [split, runDir] = process.argv.slice(2);
const DATA = path.join('C:/fpwt/VIA-data/lab/data', split);
const catalog = JSON.parse(fs.readFileSync(path.join(DATA, 'catalog.json'), 'utf8'));
const offers = fs.readFileSync(path.join(DATA, 'offers.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const cpById = Object.fromEntries(catalog.canonical_products.map((p) => [p.canonical_product_id, p]));

// ---- canonical rows in the shape the service selects/includes ----
const cvRows = catalog.canonical_variants.map((v) => {
  const p = cpById[v.canonical_product_id];
  return {
    id: v.canonical_variant_id, canonicalProductId: v.canonical_product_id, mpn: v.mpn, gtin: v.gtin,
    structuralAttributes: v.structural_attributes,
    canonicalProduct: { productType: 'STANDARD', isRestricted: false, category: { isRestricted: false },
      modelName: p.model_name, brand: { name: p.brand, isNoBrandSentinel: p.is_no_brand } },
  };
});
const offerRows = new Map();
for (const o of offers) {
  offerRows.set(o.offer_id, {
    id: o.offer_id, condition: o.condition, colour: o.colour, size: o.size, specsTextAr: null, specsTextEn: null,
    vendorOffer: { titleAr: o.title_ar, titleEn: o.title_en, templateAttributes: null,
      brand: o.brand ? { name: o.brand, isNoBrandSentinel: false } : { name: 'No brand', isNoBrandSentinel: true } },
  });
}

// ---- in-memory adapter: only the calls MatchingService makes ----
const store = new Map();
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const prisma = {
  canonicalProductVariant: {
    async findMany(args) {
      const w = args.where || {};
      let rows = cvRows;
      if (w.mpn !== undefined) rows = rows.filter((r) => r.mpn === w.mpn);
      if (w.canonicalProduct) rows = rows.filter((r) => r.canonicalProduct.productType !== 'BUNDLE' && !r.canonicalProduct.isRestricted && !r.canonicalProduct.category.isRestricted);
      if (args.take) rows = rows.slice(0, args.take);
      return rows.map((r) => pick(r, args.select));
    },
    async findUnique(args) {
      const r = cvRows.find((x) => x.gtin != null && x.gtin === args.where.gtin);
      return r ? pick(r, args.select) : null;
    },
  },
  offerVariant: {
    async findUniqueOrThrow(args) {
      const r = offerRows.get(args.where.id);
      if (!r) throw new Error('offer not found');
      return r;
    },
  },
  matchReviewCandidate: {
    async findUnique(args) { const k = args.where.offerVariantId_canonicalVariantId; return store.get(k.offerVariantId + '|' + k.canonicalVariantId) || null; },
    async upsert(args) {
      const k = args.where.offerVariantId_canonicalVariantId; const key = k.offerVariantId + '|' + k.canonicalVariantId;
      const row = store.get(key) ? { ...store.get(key), score: args.update.score } : { ...args.create, status: 'PENDING' };
      store.set(key, row); return row;
    },
  },
};

(async () => {
  const svc = new MatchingService(prisma);
  fs.mkdirSync(runDir, { recursive: true });
  const out = fs.createWriteStream(path.join(runDir, `predictions-${split}.jsonl`));
  const t0 = process.hrtime.bigint(); const lat = [];
  for (const o of offers) {
    const t = process.hrtime.bigint();
    let exact = { canonicalVariantId: null }, idType = null, idValue = null;
    if (o.barcode) { idType = 'GTIN'; idValue = o.barcode; } else if (o.mpn) { idType = 'MPN'; idValue = o.mpn; }
    if (idType) exact = await svc.findExactMatch(idType, idValue);
    const cands = await svc.searchNonExactCandidates(o.store_id, o.offer_id);
    lat.push(Number(process.hrtime.bigint() - t) / 1e6);
    out.write(JSON.stringify({ offer_id: o.offer_id, identifier_type: idType, exact_variant: exact.canonicalVariantId,
      candidates: cands.map((c) => ({ cv: c.canonicalVariantId, score: Number(c.score.toFixed(4)) })) }) + '\n');
  }
  out.end();
  lat.sort((a, b) => a - b);
  const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
  const meta = { engine: 'M0 (VIA MatchingService, lab build)', dist: LAB_DIST, split, offers: offers.length,
    canonical_variants: cvRows.length, total_ms: Number(process.hrtime.bigint() - t0) / 1e6, p50_ms: q(0.5), p95_ms: q(0.95),
    note: 'in-memory adapter for the Prisma calls; DB round-trips not included in latency' };
  fs.writeFileSync(path.join(runDir, `meta-${split}.json`), JSON.stringify(meta, null, 1));
  console.log(JSON.stringify(meta));
})();
