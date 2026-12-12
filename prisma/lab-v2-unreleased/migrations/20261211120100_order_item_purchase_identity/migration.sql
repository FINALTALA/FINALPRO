-- Phase 5 (Codex review of batch 1): the shared product an order line was
-- bought as is pinned on the line itself, so relinking/unlinking the offer
-- later never changes which product its review belongs to.
ALTER TABLE "branch_order_items" ADD COLUMN "canonicalProductIdSnapshot" TEXT;

-- Existing lines: exactly what review eligibility used before Phase 5 -
-- the product of the variant's exact link, if it had one; otherwise NULL
-- (such a line was never product-reviewable). The offer-level model link
-- is deliberately NOT used here: old links are not trusted automatically.
UPDATE "branch_order_items" AS boi
SET "canonicalProductIdSnapshot" = cpv."canonicalProductId"
FROM "offer_variants" AS ov
JOIN "canonical_product_variants" AS cpv ON cpv."id" = ov."canonicalVariantId"
WHERE ov."id" = boi."offerVariantId";
