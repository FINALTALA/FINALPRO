import sharp from "sharp";
import { expect, test, type Page } from "@playwright/test";
import { call, createVendorWithBranch, unique } from "./helpers/api";
import { makeVendorEligible, prisma } from "./helpers/db";
import { expectNoHorizontalOverflow } from "./helpers/layout";
import { enterWorkspace, loginAs } from "./helpers/session";
import { loadSharedFixtures } from "./helpers/shared-fixtures";

// Phase 3 - size systems: EU shoe sizes (16-48 with every half size) for
// footwear, EU clothing sizes 32-60 (even), one size for slippers; the
// product type decides the systems; a shoe saved in EU clothing sizes is
// never converted without the merchant's confirmation; Arabic and English.

type SizeDto = { code: string; label: string; group: string; sort_order: number };
type TypeDto = { code: string; category: string; audiences: Record<string, string>; size_kind: string; allows_one_size: boolean };
type TaxonomyDto = { sizes: SizeDto[]; product_types: TypeDto[] };

const ARABIC = /[؀-ۿ]/;

test.describe("Phase 3: size systems", () => {
  test.describe.configure({ mode: "serial" });
  const fixtures = loadSharedFixtures();
  let vendorId = "";
  let branchId = "";
  let tax: TaxonomyDto;
  let image = "";
  const tag = unique("p3").slice(-6);

  test.beforeAll(async () => {
    ({ vendorId, branchId } = await createVendorWithBranch(fixtures.ownerToken));
    await makeVendorEligible(vendorId);
    tax = (await call<TaxonomyDto>("/taxonomy")).body;
    const jpeg = await sharp({ create: { width: 60, height: 80, channels: 3, background: { r: 90, g: 60, b: 40 } } }).jpeg().toBuffer();
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }), "p.jpg");
    const up = await fetch(`${process.env.PW_API_BASE_URL}/vendors/${vendorId}/uploads`, { method: "POST", headers: { Authorization: `Bearer ${fixtures.ownerToken}` }, body: form });
    image = ((await up.json()) as { url: string }).url;
  });

  test.afterAll(async () => {
    await prisma.user.updateMany({ where: { phone: fixtures.ownerPhone }, data: { languagePref: "ar" } });
  });

  const typeOf = (code: string) => tax.product_types.find((t) => t.code === code)!;
  async function draft(payload: Record<string, unknown>) {
    const r = await call<{ id: string; revision: number }>(`/vendors/${vendorId}/offer-drafts`, { method: "POST", token: fixtures.ownerToken, body: { payload } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  }
  function payloadFor(type: string, audience: "WOMEN" | "MEN" | "KIDS", sizes: string[], system: string, name: string, extra: Record<string, unknown> = {}) {
    const stock: Record<string, number> = {};
    for (const s of sizes) stock[`BLACK|${s}`] = 3;
    return {
      layout: 5,
      step: 5,
      audience,
      product_type: type,
      category: typeOf(type).audiences[audience],
      ...(audience === "KIDS" ? { kids_gender: "UNISEX" } : {}),
      title_ar: name,
      brand: { mode: "none" },
      colors: [{ key: "BLACK", family: "BLACK", name_ar: "أسود", images: [image] }],
      size_system: system,
      sizes: { BLACK: sizes },
      price: 100,
      stock: { [branchId]: stock },
      ...extra,
    };
  }
  const check = async (id: string) => {
    const r = await call<{ problems: { code: string }[]; hints: { code: string }[] }>(`/vendors/${vendorId}/offer-drafts/${id}/publish-check`, { token: fixtures.ownerToken });
    return { problems: r.body.problems.map((p) => p.code), hints: r.body.hints.map((h) => h.code) };
  };
  async function publish(payload: Record<string, unknown>) {
    const d = await draft(payload);
    expect((await check(d.id)).problems).toEqual([]);
    const pub = await call<{ offer_id: string }>(`/vendors/${vendorId}/offer-drafts/${d.id}/publish`, { method: "POST", token: fixtures.ownerToken, body: { expected_revision: d.revision } });
    expect(pub.status, JSON.stringify(pub.body)).toBe(201);
    return pub.body.offer_id;
  }
  async function open(page: Page, url: string, lang: "ar" | "en" = "ar") {
    // the owner's saved language and this browser's agree (reset to Arabic after the suite)
    await prisma.user.updateMany({ where: { phone: fixtures.ownerPhone }, data: { languagePref: lang } });
    await loginAs(page, fixtures.ownerToken);
    await enterWorkspace(page, fixtures.ownerToken, { type: "vendor", vendor_id: vendorId });
    await page.addInitScript((l) => localStorage.setItem("finalpro_lang_pref", l), lang);
    await page.goto(url);
    await expect(page.locator("html")).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  }
  const payloadOf = async (id: string) => (await prisma.offerDraft.findUniqueOrThrow({ where: { id } })).payload as Record<string, unknown>;

  test("stage 1-2: GET /taxonomy - 65 EU shoe sizes with halves, EU clothing 32-60, footwear types (slippers may be one size)", async () => {
    const shoe = tax.sizes.filter((s) => s.group === "SHOE").sort((a, b) => a.sort_order - b.sort_order);
    expect(shoe).toHaveLength(65);
    expect(shoe[0]).toMatchObject({ code: "SHOE_EU_16", label: "16" });
    expect(shoe[shoe.length - 1]).toMatchObject({ code: "SHOE_EU_48", label: "48" });
    expect(shoe.find((s) => s.code === "SHOE_EU_37_5")?.label).toBe("37.5");
    const eu = tax.sizes.filter((s) => s.code.startsWith("EU_")).sort((a, b) => a.sort_order - b.sort_order).map((s) => s.label);
    expect(eu).toEqual(["32", "34", "36", "38", "40", "42", "44", "46", "48", "50", "52", "54", "56", "58", "60"]);
    expect(new Set(tax.sizes.map((s) => s.sort_order)).size).toBe(tax.sizes.length);
    const footwear = tax.product_types.filter((t) => t.size_kind === "FOOTWEAR").map((t) => t.code).sort();
    expect(footwear).toHaveLength(7);
    expect(footwear).toEqual(expect.arrayContaining(["SNEAKER", "HEEL", "SANDAL", "SLIPPER"]));
    expect(tax.product_types.filter((t) => t.allows_one_size).map((t) => t.code)).toEqual(["SLIPPER"]);
    expect(typeOf("TSHIRT").size_kind).toBe("APPAREL");
  });

  test("stage 2: publishing checks the size system against the type (never a guess between EU clothing and shoe sizes)", async () => {
    const shirtInShoeSizes = await draft(payloadFor("SHIRT", "MEN", ["SHOE_EU_42"], "SHOE_EU", `قميص ${tag}`));
    expect((await check(shirtInShoeSizes.id)).problems).toContain("SIZE_SYSTEM_NOT_ALLOWED");
    const sneakerInClothingSizes = await draft(payloadFor("SNEAKER", "WOMEN", ["EU_38"], "EU", `حذاء ${tag}`));
    expect(await check(sneakerInClothingSizes.id)).toMatchObject({ problems: expect.arrayContaining(["SIZE_SYSTEM_NOT_ALLOWED"]), hints: expect.arrayContaining(["LEGACY_SHOE_SIZES"]) });
    const heelOneSize = await draft(payloadFor("HEEL", "WOMEN", ["ONE_SIZE"], "ONE_SIZE", `كعب ${tag}`));
    expect((await check(heelOneSize.id)).problems).toContain("SIZE_SYSTEM_NOT_ALLOWED");

    const sneaker = await publish(payloadFor("SNEAKER", "WOMEN", ["SHOE_EU_37_5", "SHOE_EU_38"], "SHOE_EU", `حذاء نسائي ${tag}`));
    const slipper = await publish(payloadFor("SLIPPER", "MEN", ["ONE_SIZE"], "ONE_SIZE", `شبشب ${tag}`));
    const kidsSandal = await publish(payloadFor("SANDAL", "KIDS", ["SHOE_EU_24", "SHOE_EU_24_5"], "SHOE_EU", `صندل ${tag}`));
    const sizes = async (offerId: string) => (await prisma.offerVariant.findMany({ where: { vendorOfferId: offerId }, select: { sizeCode: true } })).map((v) => v.sizeCode).sort();
    expect(await sizes(sneaker)).toEqual(["SHOE_EU_37_5", "SHOE_EU_38"]);
    expect(await sizes(slipper)).toEqual(["ONE_SIZE"]);
    expect(await sizes(kidsSandal)).toEqual(["SHOE_EU_24", "SHOE_EU_24_5"]);
    // apparel keeps its rules: an EU 60 dress publishes
    await publish(payloadFor("DRESS", "WOMEN", ["EU_32", "EU_60"], "EU", `فستان ${tag}`));
  });

  test("stage 3, Arabic: a sneaker offers EU shoe sizes only (suggested), with halves, search and copy; a slipper may be one size", async ({ page }) => {
    const d = await draft({ ...payloadFor("SNEAKER", "WOMEN", [], "SHOE_EU", `حذاء ${tag}`), step: 3, size_system: null, sizes: {}, stock: {}, colors: [
      { key: "BLACK", family: "BLACK", name_ar: "أسود", images: [image] },
      { key: "WHITE", family: "WHITE", name_ar: "أبيض", images: [image] },
    ] });
    await open(page, `/vendor/${vendorId}/offers/drafts/${d.id}`);
    const systems = page.getByTestId("wz-size-system");
    await expect(systems.locator("label")).toHaveCount(1);
    await expect(page.getByTestId("wz-size-system-SHOE_EU")).toContainText("مقاسات الأحذية الأوروبية");
    await expect(page.getByTestId("wz-size-system-SHOE_EU")).toContainText("مقترح");
    await expect(page.getByTestId("wz-size-BLACK-SHOE_EU_37_5")).toHaveText("37.5");
    await expect(page.getByTestId("wz-size-BLACK-EU_38")).toHaveCount(0);
    await page.getByTestId("wz-size-search").fill("37");
    await expect(page.getByTestId("wz-size-BLACK-SHOE_EU_16")).toHaveCount(0);
    await page.getByTestId("wz-size-BLACK-SHOE_EU_37_5").click();
    await page.getByTestId("wz-size-BLACK-SHOE_EU_37").click();
    await page.getByTestId("wz-size-search").fill("");
    await page.getByTestId("wz-sizes-copy-WHITE").click();
    await expect(page.getByTestId("wz-size-WHITE-SHOE_EU_37_5")).toHaveAttribute("aria-pressed", "true");
    await expectNoHorizontalOverflow(page);
    await expect.poll(async () => (await payloadOf(d.id)).sizes, { timeout: 15_000 }).toEqual({ BLACK: ["SHOE_EU_37_5", "SHOE_EU_37"], WHITE: ["SHOE_EU_37_5", "SHOE_EU_37"] });
    expect((await payloadOf(d.id)).size_system).toBe("SHOE_EU");

    const s = await draft({ ...payloadFor("SLIPPER", "WOMEN", [], "SHOE_EU", `شبشب ${tag}`), step: 3, size_system: null, sizes: {}, stock: {} });
    await page.goto(`/vendor/${vendorId}/offers/drafts/${s.id}`);
    await expect(page.getByTestId("wz-size-system").locator("label")).toHaveCount(2);
    await page.getByTestId("wz-size-system-ONE_SIZE").locator("input").check();
    await expect.poll(async () => (await payloadOf(s.id)).sizes, { timeout: 15_000 }).toEqual({ BLACK: ["ONE_SIZE"] });
    // a T-shirt keeps the clothing systems (never shoe sizes)
    const t = await draft({ ...payloadFor("TSHIRT", "MEN", [], "LETTER", `تيشيرت ${tag}`), step: 3, size_system: null, sizes: {}, stock: {} });
    await page.goto(`/vendor/${vendorId}/offers/drafts/${t.id}`);
    await expect(page.getByTestId("wz-size-system").locator("label")).toHaveCount(3);
    await expect(page.getByTestId("wz-size-system-SHOE_EU")).toHaveCount(0);
  });

  test("stage 3: a shoe draft saved in EU clothing sizes is shown, never changed, until the merchant confirms - then sizes, stock, SKUs, measurements and the model's size follow", async ({ page }) => {
    const legacy = payloadFor("SNEAKER", "MEN", ["EU_42", "EU_44"], "EU", `حذاء قديم ${tag}`, {
      step: 3,
      sku_overrides: { "BLACK|EU_42": `SKU42${tag}` },
      measurements: { keys: ["FOOT_LENGTH"], values: { EU_42: { FOOT_LENGTH: 27 }, EU_44: { FOOT_LENGTH: 28.5 } } },
      model: { height_cm: 180, size: "EU_42" },
    });
    const d = await draft(legacy);
    const before = await payloadOf(d.id);
    await open(page, `/vendor/${vendorId}/offers/drafts/${d.id}`);
    const stale = page.getByTestId("wz-size-system-stale");
    await expect(stale).toContainText("مقاسات هذا الحذاء محفوظة بالنظام الأوروبي للملابس");
    // dismissed: nothing changes
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.getByTestId("wz-legacy-shoe-convert").click();
    await page.waitForTimeout(1500);
    expect((await payloadOf(d.id)).sizes).toEqual(before.sizes);
    // confirmed: the same numbers in shoe sizes, everything that hangs on a size follows
    let message = "";
    page.once("dialog", (dialog) => { message = dialog.message(); void dialog.accept(); });
    await page.getByTestId("wz-legacy-shoe-convert").click();
    await expect(page.getByTestId("wz-size-BLACK-SHOE_EU_42")).toHaveAttribute("aria-pressed", "true");
    expect(message).toContain("42");
    await expect.poll(async () => (await payloadOf(d.id)).size_system, { timeout: 15_000 }).toBe("SHOE_EU");
    const after = await payloadOf(d.id);
    expect(after.sizes).toEqual({ BLACK: ["SHOE_EU_42", "SHOE_EU_44"] });
    expect(after.stock).toEqual({ [branchId]: { "BLACK|SHOE_EU_42": 3, "BLACK|SHOE_EU_44": 3 } });
    expect(after.sku_overrides).toEqual({ "BLACK|SHOE_EU_42": `SKU42${tag}` });
    expect(after.measurements).toMatchObject({ values: { SHOE_EU_42: { FOOT_LENGTH: 27 }, SHOE_EU_44: { FOOT_LENGTH: 28.5 } } });
    expect(after.model).toEqual({ height_cm: 180, size: "SHOE_EU_42" });
    expect((await check(d.id)).problems).not.toContain("SIZE_SYSTEM_NOT_ALLOWED");
  });

  test("stage 3, English: the shoe system and the old-sizes notice in English only, left to right", async ({ page }) => {
    const d = await draft(payloadFor("SNEAKER", "WOMEN", ["EU_38"], "EU", `shoe ${tag}`, { step: 3 }));
    await open(page, `/vendor/${vendorId}/offers/drafts/${d.id}`, "en");
    await expect(page.getByTestId("wz-size-system-SHOE_EU")).toHaveText(/EU shoe sizes \(16 – 48\)/);
    const stale = page.getByTestId("wz-size-system-stale");
    await expect(stale).toContainText("saved as EU clothing sizes");
    await expect(page.getByTestId("wz-legacy-shoe-convert")).toHaveText("Convert to shoe sizes");
    expect(await stale.innerText()).not.toMatch(ARABIC);
    await expectNoHorizontalOverflow(page);
  });
  test("stage 5: customer filters - a footwear section lists EU shoe sizes (adults and kids), other sections the department's sizes; the kids age filter stays; Arabic and English", async ({ page }) => {
    const shoes = typeOf("SNEAKER").category;
    const drawerOf = async (path: string) => {
      await page.goto(path);
      await page.locator(".women-filter-toggle").click();
      return page.locator("#women-filter-drawer");
    };
    let drawer = await drawerOf(`/women?category=${shoes}`);
    await expect(drawer.getByTestId("filter-size-SHOE_EU_37_5")).toHaveText("37.5");
    await expect(drawer.getByTestId("filter-size-SHOE_EU_16")).toBeVisible();
    await expect(drawer.getByTestId("filter-size-M")).toHaveCount(0);
    await expect(drawer.getByTestId("filter-size-EU_38")).toHaveCount(0);
    drawer = await drawerOf("/women?category=DRESSES");
    await expect(drawer.getByTestId("filter-size-M")).toBeVisible();
    await expect(drawer.getByTestId("filter-size-EU_60")).toBeVisible();
    await expect(drawer.getByTestId("filter-size-SHOE_EU_37_5")).toHaveCount(0);
    drawer = await drawerOf(`/kids?category=${shoes}`);
    await expect(drawer.getByTestId("filter-size-SHOE_EU_24_5")).toHaveText("24.5");
    await expect(drawer.getByTestId("filter-size-AGE_2_3Y")).toHaveCount(0);
    await expect(drawer.getByTestId("filter-age-group-TODDLER")).toBeVisible();
    drawer = await drawerOf("/kids");
    await expect(drawer.getByTestId("filter-size-AGE_2_3Y")).toBeVisible();
    await expect(drawer.getByTestId("filter-size-SHOE_EU_24_5")).toHaveCount(0);
    // English, left to right: the size group named in English
    await page.addInitScript(() => localStorage.setItem("finalpro_lang_pref", "en"));
    drawer = await drawerOf(`/men?category=${shoes}`);
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    await expect(drawer.getByTestId("filter-size-SHOE_EU_44_5")).toHaveText("44.5");
    expect(await drawer.getByTestId("filter-sizes").innerText()).not.toMatch(ARABIC);
    // the API filters by a shoe size on any audience
    expect((await call(`/discovery/all?audience=KIDS&size=SHOE_EU_24_5&page_size=5`)).status).toBe(200);
  });

  test("stage 5: changing the section never mixes shoe and clothing sizes (the kids age filter stays its own)", async ({ page }) => {
    const shoes = typeOf("SNEAKER").category;
    const full = (await call<{ product_categories: { code: string; name_ar: string; name_en: string }[] }>("/taxonomy")).body;
    const shoesName = full.product_categories.find((c) => c.code === shoes)!;
    const circles = page.locator("#women-categories .women-category-list");
    // shoes -> dresses: the shoe size is dropped, the other filters stay
    await page.goto(`/women?category=${shoes}&size=SHOE_EU_38&color=BLACK`);
    await circles.getByText("فساتين", { exact: true }).first().click();
    await expect(page).toHaveURL(/category=DRESSES/);
    expect(page.url()).not.toContain("SHOE_EU_38");
    expect(page.url()).toContain("color=BLACK");
    // dresses -> shoes: the clothing size is dropped
    await page.goto(`/women?category=DRESSES&size=M`);
    await page.locator(".women-filter-toggle").click();
    await expect(page.locator("#women-filter-drawer").getByTestId("filter-size-M")).toHaveAttribute("aria-pressed", "true");
    await page.goto(`/women?category=DRESSES&size=M`);
    await circles.getByText(shoesName.name_ar, { exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`category=${shoes}`));
    expect(page.url()).not.toMatch(/size=/);
    // English, left to right: the same rule
    await page.evaluate(() => localStorage.setItem("finalpro_lang_pref", "en"));
    await page.goto(`/men?category=${shoes}&size=SHOE_EU_44`);
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    await circles.getByText("Shirts", { exact: true }).first().click();
    await expect(page).not.toHaveURL(new RegExp(`category=${shoes}`));
    expect(page.url()).not.toContain("SHOE_EU_44");
    await page.evaluate(() => localStorage.setItem("finalpro_lang_pref", "ar"));
    // kids: a footwear size goes, the age group stays (its own filter)
    await page.goto(`/kids?category=${shoes}&size=SHOE_EU_24_5&age_group=TODDLER`);
    await circles.getByText("فساتين", { exact: true }).first().click();
    await expect(page).toHaveURL(/category=DRESSES/);
    expect(page.url()).not.toContain("SHOE_EU_24_5");
    expect(page.url()).toContain("age_group=TODDLER");
  });

  test("stage 6: a published shoe in EU clothing sizes - converted only on confirmation, same variant ids, carts kept, blocked by a checkout or a pending edit, size table versioned, audited", async ({ page }) => {
    // a product as sold before Phase 3: published, then put back in EU clothing sizes (test data only)
    const offerId = await publish(payloadFor("SNEAKER", "MEN", ["SHOE_EU_42", "SHOE_EU_44"], "SHOE_EU", `حذاء منشور ${tag}`, {
      model: { height_cm: 180, size: "SHOE_EU_42" },
    }));
    for (const n of ["42", "44"]) await prisma.offerVariant.updateMany({ where: { vendorOfferId: offerId, sizeCode: `SHOE_EU_${n}` }, data: { sizeCode: `EU_${n}` } });
    await prisma.vendorOffer.update({ where: { id: offerId }, data: { modelSize: "EU_42" } });
    // its size table, in those sizes, written the merchant's way (an edit applied - published versions never change)
    {
      const e = (await call<{ id: string; revision: number; payload: Record<string, unknown> }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken })).body;
      const saved = await call<{ revision: number }>(`/vendors/${vendorId}/offer-drafts/${e.id}`, { method: "PATCH", token: fixtures.ownerToken, body: { expected_revision: e.revision, payload: { ...e.payload, measurements: { keys: ["FOOT_LENGTH"], values: { EU_42: { FOOT_LENGTH: 27 }, EU_44: { FOOT_LENGTH: 28.5 } } } } } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const applied = await call(`/vendors/${vendorId}/offer-drafts/${e.id}/apply`, { method: "POST", token: fixtures.ownerToken, body: { expected_revision: saved.body.revision } });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    }
    const guide = await prisma.sizeGuide.findUniqueOrThrow({ where: { vendorOfferId: offerId } });
    const before = await prisma.offerVariant.findMany({ where: { vendorOfferId: offerId }, select: { id: true, sizeCode: true, sellerSku: true, storeInventoryBarcode: true, offerColorId: true }, orderBy: { id: "asc" } });
    const stockBefore = await prisma.branchStock.findMany({ where: { offerVariantId: { in: before.map((v) => v.id) } }, select: { offerVariantId: true, quantity: true }, orderBy: { offerVariantId: "asc" } });
    const base = `/vendors/${vendorId}/offer-drafts/shoe-sizes-of/${offerId}`;
    const preview = async () => (await call<{ mapping: { from: string; to: string }[]; blockers: string[]; open_carts: number; can_convert: boolean }>(base, { token: fixtures.ownerToken })).body;
    const convert = (body: unknown) => call<{ error?: { code: string } }>(`${base}/convert`, { method: "POST", token: fixtures.ownerToken, body });
    const mapping = { EU_42: "SHOE_EU_42", EU_44: "SHOE_EU_44" };

    // a customer's cart holds one version: kept as it is (same variant id)
    const customer = await prisma.customerProfile.findFirstOrThrow();
    const cart = await prisma.cartItem.create({ data: { customerId: customer.id, vendorId, offerVariantId: before[0].id, quantity: 1 } });
    // a checkout in progress: the conversion waits (nothing changed)
    const hold = await prisma.checkoutReservation.create({ data: { customerId: customer.id, expiresAt: new Date(Date.now() + 10 * 60_000) } });
    await prisma.checkoutReservationItem.create({ data: { reservationId: hold.id, vendorId, branchId, offerVariantId: before[0].id, quantity: 1, unitPriceAtReserve: 100, fulfilmentMethod: "PICKUP", paymentMethod: "COD" } });
    expect(await preview()).toMatchObject({ mapping: [{ from: "EU_42", to: "SHOE_EU_42" }, { from: "EU_44", to: "SHOE_EU_44" }], open_carts: 1, blockers: ["SIZE_CONVERSION_CHECKOUT_ACTIVE"], can_convert: false });
    expect((await convert({ confirm: true, mapping })).status).toBe(409);
    await prisma.checkoutReservation.update({ where: { id: hold.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    // never without the explicit confirmation, never with a mapping other than the one shown
    expect((await convert({ confirm: false, mapping })).body.error?.code).toBe("SIZE_CONVERSION_NOT_CONFIRMED");
    expect((await convert({ confirm: true, mapping: { EU_42: "SHOE_EU_42" } })).body.error?.code).toBe("SIZE_CONVERSION_STALE");
    // an edit with changes waits too
    const edit = (await call<{ id: string; revision: number; payload: Record<string, unknown> }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken })).body;
    await call(`/vendors/${vendorId}/offer-drafts/${edit.id}`, { method: "PATCH", token: fixtures.ownerToken, body: { expected_revision: edit.revision, payload: { ...edit.payload, title_ar: `تغيير ${tag}` } } });
    expect((await preview()).blockers).toEqual(["SIZE_CONVERSION_EDIT_PENDING"]);
    await call(`/vendors/${vendorId}/offer-drafts/${edit.id}?expected_revision=${edit.revision + 1}`, { method: "DELETE", token: fixtures.ownerToken });
    expect(await prisma.offerVariant.findMany({ where: { vendorOfferId: offerId }, select: { sizeCode: true }, orderBy: { id: "asc" } })).toEqual(before.map((v) => ({ sizeCode: v.sizeCode })));

    // the merchant: the edit wizard says it stays as it is; dismissing changes nothing; confirming converts
    const fresh = (await call<{ id: string }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken })).body;
    await prisma.offerDraft.update({ where: { id: fresh.id }, data: { payload: { ...((await payloadOf(fresh.id)) as object), step: 3 } } });
    await open(page, `/vendor/${vendorId}/offers/drafts/${fresh.id}`);
    await expect(page.getByTestId("wz-legacy-shoe-edit")).toContainText("يبقى كما هو ولا يتحول إلا إذا أكدت التحويل");
    page.once("dialog", (d) => void d.dismiss());
    await page.getByTestId("wz-legacy-shoe-convert-published").click();
    await page.waitForTimeout(1000);
    expect((await prisma.offerVariant.findFirstOrThrow({ where: { id: before[0].id } })).sizeCode).toBe(before[0].sizeCode);
    let message = "";
    page.once("dialog", (d) => { message = d.message(); void d.accept(); });
    await page.getByTestId("wz-legacy-shoe-convert-published").click();
    await expect(page).not.toHaveURL(new RegExp(fresh.id), { timeout: 20_000 });
    expect(message).toContain("42");
    expect(message).toContain("سلة");
    // the edit continues in shoe sizes
    await page.getByTestId("wz-step-3").click();
    await expect(page.getByTestId("wz-size-BLACK-SHOE_EU_42")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("wz-legacy-shoe-edit")).toHaveCount(0);

    // same versions: ids, SKUs, barcodes, colours, stock; the cart line; the model; the table; the audit
    const after = await prisma.offerVariant.findMany({ where: { vendorOfferId: offerId }, select: { id: true, sizeCode: true, sellerSku: true, storeInventoryBarcode: true, offerColorId: true }, orderBy: { id: "asc" } });
    expect(after).toEqual(before.map((v) => ({ ...v, sizeCode: `SHOE_${v.sizeCode}` })));
    expect(await prisma.branchStock.findMany({ where: { offerVariantId: { in: before.map((v) => v.id) } }, select: { offerVariantId: true, quantity: true }, orderBy: { offerVariantId: "asc" } })).toEqual(stockBefore);
    expect(await prisma.cartItem.findUniqueOrThrow({ where: { id: cart.id } })).toMatchObject({ offerVariantId: before[0].id, quantity: 1 });
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: offerId } })).modelSize).toBe("SHOE_EU_42");
    const versions = await prisma.sizeGuideVersion.findMany({ where: { guideId: guide.id }, include: { rows: { select: { sizeCode: true } } }, orderBy: { version: "asc" } });
    const last = versions[versions.length - 1];
    expect(last.status).toBe("PUBLISHED");
    expect(last.rows.map((r) => r.sizeCode).sort()).toEqual(["SHOE_EU_42", "SHOE_EU_44"]);
    expect(versions.slice(0, -1).every((v) => v.status !== "PUBLISHED")).toBe(true);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: offerId, action: "vendor_offer.shoe_sizes_converted" } });
    expect(audit.afterState).toMatchObject({ size_system: "SHOE_EU", sizes: ["SHOE_EU_42", "SHOE_EU_44"], variant_ids: before.map((v) => v.id), open_carts_kept: 1 });
    // done once: the product is no longer in clothing sizes
    expect((await preview()).blockers).toEqual(["NOT_LEGACY_SHOE_SIZES"]);
    await prisma.cartItem.delete({ where: { id: cart.id } });
  });
});
