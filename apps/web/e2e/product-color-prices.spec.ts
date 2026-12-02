import sharp from "sharp";
import { expect, test, type Page } from "@playwright/test";
import { call, createVendorWithBranch, unique } from "./helpers/api";
import { makeVendorEligible, prisma } from "./helpers/db";
import { expectNoHorizontalOverflow } from "./helpers/layout";
import { enterWorkspace, loginAs } from "./helpers/session";
import { loadSharedFixtures } from "./helpers/shared-fixtures";
import { openMore } from "./helpers/wizard";

// Colour prices (2026-11-28): ONE default price for the product; a colour may
// have its own price, inherited by every size of that colour. Changing the
// default never overwrites a colour's own price; removing it returns the
// colour to the default. The product's ONE discount applies to every colour.
// No per-size price (not part of this change).

test.describe("Colour prices: a default price + optional prices per colour", () => {
  test.describe.configure({ mode: "serial" });
  const fixtures = loadSharedFixtures();
  let vendorId = "";
  let branchId = "";
  let slug = "";
  let draftId = "";
  let offerId = "";
  const title = `جاكيت نسائي ${unique("cp").slice(-5)}`;

  test.beforeAll(async () => {
    ({ vendorId, branchId } = await createVendorWithBranch(fixtures.ownerToken));
    await makeVendorEligible(vendorId);
    slug = (await prisma.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { slug: true } })).slug;
    const upload = async (r: number, g: number, b: number) => {
      const jpeg = await sharp({ create: { width: 60, height: 80, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }), "jacket.jpg");
      const up = await fetch(`${process.env.PW_API_BASE_URL}/vendors/${vendorId}/uploads`, { method: "POST", headers: { Authorization: `Bearer ${fixtures.ownerToken}` }, body: form });
      return ((await up.json()) as { url: string }).url;
    };
    const [black, beige, white] = [await upload(20, 20, 20), await upload(220, 200, 170), await upload(250, 250, 250)];
    const sizes = ["S", "M", "L"];
    const stock: Record<string, number> = {};
    for (const c of ["BLACK", "BEIGE", "WHITE"]) for (const s of sizes) stock[`${c}|${s}`] = 2;
    const d = await call<{ id: string }>(`/vendors/${vendorId}/offer-drafts`, {
      method: "POST",
      token: fixtures.ownerToken,
      body: {
        payload: {
          layout: 5,
          step: 3,
          audience: "WOMEN",
          category: "JACKETS",
          title_ar: title,
          brand: { mode: "none" },
          colors: [
            { key: "BLACK", family: "BLACK", name_ar: "أسود", images: [black] },
            { key: "BEIGE", family: "BEIGE", name_ar: "بيج", images: [beige] },
            { key: "WHITE", family: "WHITE", name_ar: "أبيض", images: [white] },
          ],
          size_system: "LETTER",
          sizes: { BLACK: sizes, BEIGE: sizes, WHITE: sizes },
          stock: { [branchId]: stock },
        },
      },
    });
    expect(d.status).toBe(201);
    draftId = d.body.id;
  });

  async function open(page: Page, url: string) {
    await loginAs(page, fixtures.ownerToken);
    await enterWorkspace(page, fixtures.ownerToken, { type: "vendor", vendor_id: vendorId });
    await page.goto(url);
  }
  const saved = (page: Page) => expect(page.getByTestId("wz-save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
  const state = (page: Page, key: string) => page.getByTestId(`wz-color-price-row-${key}`);
  const payloadOf = async (id: string) => (await prisma.offerDraft.findUniqueOrThrow({ where: { id } })).payload as Record<string, unknown>;
  /** colour code -> the distinct base prices of its variants */
  async function storedPrices(id: string) {
    const vs = await prisma.offerVariant.findMany({ where: { vendorOfferId: id }, select: { colorCode: true, basePrice: true, salePrice: true } });
    const out: Record<string, string[]> = {};
    for (const v of vs) out[v.colorCode!] = [...new Set([...(out[v.colorCode!] ?? []), String(v.basePrice)])];
    return out;
  }

  test("1-4, 6: every colour inherits the default; beige gets its own price; the default changes without touching beige; a colour price changed then removed; saved and reopened as entered", async ({ page }) => {
    await open(page, `/vendor/${vendorId}/offers/drafts/${draftId}`);
    await expect(page.getByTestId("wz-step-3")).toHaveAttribute("aria-current", "step");
    // one default price - no per-size or per-colour typing needed
    await expect(page.locator("label").filter({ hasText: "السعر الافتراضي (₪)" })).toHaveCount(1);
    await page.getByTestId("wz-price").fill("100");
    // the colour prices wait closed; opened, every colour shows the default
    await expect(page.getByTestId("wz-more-color-prices")).toHaveJSProperty("open", false);
    await openMore(page, "wz-more-color-prices");
    for (const c of ["BLACK", "BEIGE", "WHITE"]) {
      await expect(state(page, c)).toHaveAttribute("data-state", "default");
      await expect(page.getByTestId(`wz-color-price-state-${c}`)).toHaveText("السعر الافتراضي (100 ₪)");
      await expect(page.getByTestId(`wz-color-price-${c}`)).toHaveValue("");
    }
    // 2: beige at 110 - one field, all its sizes
    await page.getByTestId("wz-color-price-BEIGE").fill("110");
    await expect(state(page, "BEIGE")).toHaveAttribute("data-state", "custom");
    await expect(page.getByTestId("wz-color-price-state-BEIGE")).toHaveText("سعر خاص");
    // 3: the default changes - the inherited colours follow, beige keeps 110
    await page.getByTestId("wz-price").fill("120");
    await expect(page.getByTestId("wz-color-price-state-BLACK")).toHaveText("السعر الافتراضي (120 ₪)");
    await expect(page.getByTestId("wz-color-price-BEIGE")).toHaveValue("110");
    // 4: white changed, then back to the default
    await page.getByTestId("wz-color-price-WHITE").fill("105");
    await expect(state(page, "WHITE")).toHaveAttribute("data-state", "custom");
    await page.getByTestId("wz-color-price-reset-WHITE").click();
    await expect(state(page, "WHITE")).toHaveAttribute("data-state", "default");
    await expect(page.getByTestId("wz-color-price-WHITE")).toHaveValue("");
    await expect(page.getByTestId("wz-more-color-prices")).toHaveAttribute("data-filled", "1");
    // the autosave is debounced: wait for the stored draft itself
    await expect.poll(async () => payloadOf(draftId), { timeout: 15_000 }).toMatchObject({ price: 120 });
    await expect.poll(async () => (await payloadOf(draftId)).color_prices, { timeout: 15_000 }).toEqual({ BEIGE: 110 });
    await saved(page);
    await expectNoHorizontalOverflow(page);

    // 6: reopened - the section opens by itself (it holds a price), values as entered
    await page.reload();
    await expect(page.getByTestId("wz-price")).toHaveValue("120");
    await expect(page.getByTestId("wz-more-color-prices")).toHaveJSProperty("open", true);
    await expect(page.getByTestId("wz-color-price-BEIGE")).toHaveValue("110");
    await expect(state(page, "BLACK")).toHaveAttribute("data-state", "default");
    // the review says it in words
    await page.getByTestId("wz-step-4").click();
    await expect(page.getByTestId("wz-summary-price")).toContainText("120 ₪");
    await expect(page.getByTestId("wz-summary-color-prices")).toContainText("بيج: 110 ₪");
  });

  test("the one discount holds for every colour: a sale price above a colour's price is named and blocks publishing; below all of them it passes", async ({ page }) => {
    const d = await prisma.offerDraft.findUniqueOrThrow({ where: { id: draftId } });
    const patch = (discount: object, revision: number) =>
      call<{ revision: number }>(`/vendors/${vendorId}/offer-drafts/${draftId}`, {
        method: "PATCH",
        token: fixtures.ownerToken,
        body: { expected_revision: revision, payload: { ...(d.payload as object), step: 5, discount } },
      });
    // 115: below the default 120, but not below beige's 110
    const r1 = await patch({ mode: "sale", sale_price: 115 }, d.revision);
    expect(r1.status).toBe(200);
    const check1 = await call<{ problems: { code: string }[] }>(`/vendors/${vendorId}/offer-drafts/${draftId}/publish-check`, { token: fixtures.ownerToken });
    expect(check1.body.problems.map((p) => p.code)).toContain("DISCOUNT:INVALID_SALE_PRICE");
    await open(page, `/vendor/${vendorId}/offers/drafts/${draftId}`);
    await expect(page.getByTestId("wz-publish")).toBeDisabled({ timeout: 15_000 });
    // no discount: publishable
    const r2 = await patch(null as unknown as object, r1.body.revision);
    expect(r2.status).toBe(200);
    const check2 = await call<{ problems: { code: string }[]; ready: boolean }>(`/vendors/${vendorId}/offer-drafts/${draftId}/publish-check`, { token: fixtures.ownerToken });
    expect(check2.body.problems).toEqual([]);
  });

  test("8: published - the default and beige's own price stored; every size of beige at 110, every other version at 120", async ({ page }) => {
    await open(page, `/vendor/${vendorId}/offers/drafts/${draftId}`);
    await expect(page.getByTestId("wz-publish")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wz-publish").click();
    await expect(page).toHaveURL(new RegExp(`/vendor/${vendorId}/offers/[0-9a-f-]{36}$`), { timeout: 30_000 });
    offerId = page.url().split("/").pop()!;
    const offer = await prisma.vendorOffer.findUniqueOrThrow({ where: { id: offerId }, include: { colors: true, variants: true } });
    expect(offer.status).toBe("ACTIVE");
    expect(String(offer.defaultPrice)).toBe("120");
    expect(Object.fromEntries(offer.colors.map((c) => [c.familyCode, c.priceOverride === null ? null : String(c.priceOverride)]))).toEqual({
      BLACK: null,
      BEIGE: "110",
      WHITE: null,
    });
    expect(offer.variants).toHaveLength(9);
    expect(await storedPrices(offerId)).toEqual({ BLACK: ["120"], BEIGE: ["110"], WHITE: ["120"] });
    // stock untouched: 2 per colour x size
    const stock = await prisma.branchStock.findMany({ where: { offerVariantId: { in: offer.variants.map((v) => v.id) } } });
    expect(stock.map((s) => s.quantity)).toEqual(Array(9).fill(2));
  });

  test("9: the shopper sees each colour's own price - black 120, beige 110 - on the product page", async ({ browser }) => {
    const shopper = await browser.newContext();
    const sp = await shopper.newPage();
    await sp.goto(`/store/${slug}/products/${offerId}`);
    const now = sp.locator(".pdp-price-now");
    await expect(now).toContainText("120", { timeout: 30_000 });
    const thumbs = sp.locator(".pdp-color-thumb");
    await expect(thumbs).toHaveCount(3);
    await thumbs.nth(1).click();
    await expect(sp.getByTestId("pdp-color-name")).toHaveText("بيج");
    await expect(now).toContainText("110");
    await thumbs.nth(2).click();
    await expect(now).toContainText("120");
    await shopper.close();
  });

  test("7: editing the published product - the default to 130 (beige stays 110), white its own 125; the review names each; applied exactly; then beige back to the default", async ({ page }) => {
    const edit = await call<{ id: string; payload: Record<string, unknown> }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken });
    expect(edit.status).toBe(201);
    // the edit starts from what is stored: the default and beige's own price
    expect(edit.body.payload).toMatchObject({ price: 120, color_prices: { BEIGE: 110 } });
    await open(page, `/vendor/${vendorId}/offers/drafts/${edit.body.id}`);
    await page.getByTestId("wz-step-3").click();
    await expect(page.getByTestId("wz-more-color-prices")).toHaveJSProperty("open", true);
    await page.getByTestId("wz-price").fill("130");
    await page.getByTestId("wz-color-price-WHITE").fill("125");
    await expect(page.getByTestId("wz-color-price-BEIGE")).toHaveValue("110");
    await saved(page);
    await page.getByTestId("wz-step-4").click();
    await expect(page.getByTestId("wz-edit-line-price")).toHaveText("السعر: 120 ← 130");
    await expect(page.getByTestId("wz-edit-line-color-price-WHITE")).toHaveText("سعر «أبيض»: الافتراضي ← 125");
    await expect(page.getByTestId("wz-edit-line-color-price-BEIGE")).toHaveCount(0);
    await expect(page.getByTestId("wz-edit-apply")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wz-edit-apply").click();
    await expect.poll(async () => storedPrices(offerId), { timeout: 15_000 }).toEqual({ BLACK: ["130"], BEIGE: ["110"], WHITE: ["125"] });
    expect(String((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: offerId } })).defaultPrice)).toBe("130");

    // a second edit: beige back to the default - all its sizes follow
    const edit2 = await call<{ id: string }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken });
    expect(edit2.status).toBe(201);
    await page.goto(`/vendor/${vendorId}/offers/drafts/${edit2.body.id}`);
    await page.getByTestId("wz-step-3").click();
    await page.getByTestId("wz-color-price-reset-BEIGE").click();
    await expect(state(page, "BEIGE")).toHaveAttribute("data-state", "default");
    await saved(page);
    await page.getByTestId("wz-step-4").click();
    await expect(page.getByTestId("wz-edit-line-color-price-BEIGE")).toHaveText("سعر «بيج»: 110 ← الافتراضي");
    await expect(page.getByTestId("wz-edit-apply")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wz-edit-apply").click();
    await expect.poll(async () => storedPrices(offerId), { timeout: 15_000 }).toEqual({ BLACK: ["130"], BEIGE: ["130"], WHITE: ["125"] });
  });

  test("the quick price screen (PUT .../price) changes the default only - white keeps its own 125; the database refuses a version that drifts from its colour's price", async () => {
    const r = await call(`/vendors/${vendorId}/offers/${offerId}/price`, { method: "PUT", token: fixtures.ownerToken, body: { base_price: 140 } });
    expect(r.status).toBe(200);
    expect(await storedPrices(offerId)).toEqual({ BLACK: ["140"], BEIGE: ["140"], WHITE: ["125"] });
    // the rule is the database's too: one white version at another price is refused at commit
    const white = await prisma.offerVariant.findFirstOrThrow({ where: { vendorOfferId: offerId, colorCode: "WHITE" } });
    await expect(prisma.offerVariant.update({ where: { id: white.id }, data: { basePrice: 99 } })).rejects.toThrow(/OFFER_COLOR_PRICE_MISMATCH/);
    expect(await storedPrices(offerId)).toEqual({ BLACK: ["140"], BEIGE: ["140"], WHITE: ["125"] });
  });
});
