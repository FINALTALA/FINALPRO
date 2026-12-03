// Phase 5 (Codex review of batch 1): the card key, page merge and the
// favourite heart across link / unlink. Run: npm run test:unit
// (node --test; Node strips card-key.ts's types itself - no build step).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cardKeyOf, favoriteRowKey, favoritesForCard, mergeCardPages } from "./card-key.ts";

const product = (id) => ({ canonical_product_id: id, offer_id: null });
const standalone = (offerId) => ({ canonical_product_id: null, offer_id: offerId });

test("card key: a product by its id, a standalone card by its offer", () => {
  assert.equal(cardKeyOf(product("p1")), "p1");
  assert.equal(cardKeyOf(standalone("o1")), "offer:o1");
  assert.notEqual(cardKeyOf(standalone("o1")), cardKeyOf(standalone("o2")));
});

test("page merge keeps every standalone card of the next page and drops only real repeats", () => {
  const page1 = [standalone("o1"), product("p1"), standalone("o2")];
  const page2 = [standalone("o3"), product("p2"), standalone("o1"), product("p1"), standalone("o4")];
  const merged = mergeCardPages(page1, page2);
  assert.deepEqual(merged.map(cardKeyOf), ["offer:o1", "p1", "offer:o2", "offer:o3", "p2", "offer:o4"]);
  // a repeat inside the same new page is dropped too
  assert.deepEqual(mergeCardPages([], [standalone("o5"), standalone("o5")]).map(cardKeyOf), ["offer:o5"]);
});

test("favourite heart follows an offer through link and unlink", () => {
  const offerFav = (linkedTo) => ({ id: "f1", target_type: "OFFER", canonical_product_id: linkedTo, offer_id: "o1" });

  // standalone: the offer favourite lights the offer's own card
  let rows = [offerFav(null)];
  assert.equal(favoriteRowKey(rows[0]), "offer:o1");
  assert.deepEqual(favoritesForCard(rows, standalone("o1")).map((r) => r.id), ["f1"]);

  // linked to p1: the same favourite now lights the shared product card,
  // and turning that heart off finds it (and the product's own favourite)
  rows = [offerFav("p1"), { id: "f2", target_type: "PRODUCT", canonical_product_id: "p1" }];
  assert.deepEqual(favoritesForCard(rows, product("p1")).map((r) => r.id), ["f1", "f2"]);
  assert.deepEqual(favoritesForCard(rows, standalone("o1")), []);

  // unlinked again: back on the standalone card, not on the product
  rows = [offerFav(null), { id: "f2", target_type: "PRODUCT", canonical_product_id: "p1" }];
  assert.deepEqual(favoritesForCard(rows, standalone("o1")).map((r) => r.id), ["f1"]);
  assert.deepEqual(favoritesForCard(rows, product("p1")).map((r) => r.id), ["f2"]);
});

test("an offer favourite of another offer never lights this standalone card", () => {
  const rows = [{ id: "f9", target_type: "OFFER", canonical_product_id: null, offer_id: "o2" }];
  assert.deepEqual(favoritesForCard(rows, standalone("o1")), []);
});
