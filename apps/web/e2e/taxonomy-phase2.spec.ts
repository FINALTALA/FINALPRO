import sharp from "sharp";
import { expect, test, type Page } from "@playwright/test";
import { call, createVendorWithBranch, unique } from "./helpers/api";
import { makeVendorEligible, prisma } from "./helpers/db";
import { expectNoHorizontalOverflow } from "./helpers/layout";
import { enterWorkspace, loginAs } from "./helpers/session";
import { loadSharedFixtures } from "./helpers/shared-fixtures";

// Phase 2 - the unified product taxonomy: ONE tree (group -> category ->
// product type) for women, men and kids; kids gender (girls / boys /
// unisex) and age groups over the existing age sizes; the merchant's
// product-type search in Arabic and English; the customer filters; full
// Arabic / English (labels from GET /taxonomy, RTL / LTR); products saved
// before Phase 2 still found.

type TypeDto = { code: string; category: string; group: string; name_ar: string; name_en: string; aliases: string[]; audiences: Record<string, string>; kids_genders: string[] };
type TaxonomyDto = {
  groups: { code: string; name_ar: string; name_en: string }[];
  product_categories: { code: string; group: string; name_ar: string; name_en: string }[];
  product_types: TypeDto[];
  kids_genders: { code: string; name_ar: string; name_en: string }[];
  age_groups: { code: string; name_ar: string; name_en: string; sizes: string[] }[];
  legacy_types: Record<string, { type: string; kids_gender: string | null }>;
};

const ARABIC = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;

test.describe("Phase 2: unified product taxonomy", () => {
  test.describe.configure({ mode: "serial" });
  const fixtures = loadSharedFixtures();
  let vendorId = "";
  let branchId = "";
  let tax: TaxonomyDto;
  const tag = unique("p2").slice(-6);
  /** our products: key -> { offerId, canonicalProductId, name } */
  const made: Record<string, { offerId: string; productId: string; name: string }> = {};
  let image = "";

  test.beforeAll(async () => {
    ({ vendorId, branchId } = await createVendorWithBranch(fixtures.ownerToken));
    await makeVendorEligible(vendorId);
    tax = (await call<TaxonomyDto>("/taxonomy")).body;
    const jpeg = await sharp({ create: { width: 60, height: 80, channels: 3, background: { r: 120, g: 90, b: 60 } } }).jpeg().toBuffer();
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }), "p.jpg");
    const up = await fetch(`${process.env.PW_API_BASE_URL}/vendors/${vendorId}/uploads`, { method: "POST", headers: { Authorization: `Bearer ${fixtures.ownerToken}` }, body: form });
    image = ((await up.json()) as { url: string }).url;
  });

  const typeOf = (code: string) => tax.product_types.find((t) => t.code === code)!;

  async function draft(payload: Record<string, unknown>) {
    const r = await call<{ id: string; revision: number }>(`/vendors/${vendorId}/offer-drafts`, { method: "POST", token: fixtures.ownerToken, body: { payload } });
    expect(r.status).toBe(201);
    return r.body;
  }
  /** A complete draft for a type + audience (+ kids gender), stored under the type's legacy category. */
  function payloadFor(type: string, audience: "WOMEN" | "MEN" | "KIDS", sizes: string[], system: string, name: string, kidsGender?: string | null) {
    const stock: Record<string, number> = {};
    for (const s of sizes) stock[`BLACK|${s}`] = 3;
    return {
      layout: 5,
      step: 5,
      audience,
      product_type: type,
      category: typeOf(type).audiences[audience] ?? "TOPS",
      ...(kidsGender !== undefined ? { kids_gender: kidsGender } : {}),
      title_ar: name,
      brand: { mode: "none" },
      colors: [{ key: "BLACK", family: "BLACK", name_ar: "أسود", images: [image] }],
      size_system: system,
      sizes: { BLACK: sizes },
      price: 100,
      stock: { [branchId]: stock },
    };
  }
  const problemsOf = async (id: string) =>
    (await call<{ problems: { code: string }[] }>(`/vendors/${vendorId}/offer-drafts/${id}/publish-check`, { token: fixtures.ownerToken })).body.problems.map((p) => p.code);

  /** Published, then matched to its own canonical product (the listings show matched products). */
  async function publishAndMatch(key: string, payload: Record<string, unknown>) {
    const d = await draft(payload);
    expect(await problemsOf(d.id)).toEqual([]);
    const pub = await call<{ offer_id: string }>(`/vendors/${vendorId}/offer-drafts/${d.id}/publish`, { method: "POST", token: fixtures.ownerToken, body: { expected_revision: d.revision } });
    expect(pub.status).toBe(201);
    const offerId = pub.body.offer_id;
    const name = String(payload.title_ar);
    const brand = await prisma.brand.create({ data: { name: unique("P2 brand"), normalizedName: unique("p2-brand") } });
    const category = await prisma.category.create({ data: { nameAr: "فئة", nameEn: unique("P2 cat") } });
    const product = await prisma.canonicalProduct.create({
      data: { brandId: brand.id, categoryId: category.id, modelName: unique("P2"), canonicalNameAr: name, canonicalNameEn: name, status: "PUBLISHED" },
    });
    const cv = await prisma.canonicalProductVariant.create({ data: { canonicalProductId: product.id, structuralAttributes: { k: key }, platformProductBarcode: unique("p2pb") } });
    await prisma.vendorOffer.update({ where: { id: offerId }, data: { canonicalProductId: product.id } });
    await prisma.offerVariant.updateMany({ where: { vendorOfferId: offerId }, data: { canonicalVariantId: cv.id, matchProposalStatus: "CONFIRMED" } });
    made[key] = { offerId, productId: product.id, name };
    return offerId;
  }
  /** Our products a browse request returns (other specs' products are ignored). */
  async function browse(qs: string) {
    const r = await call<{ items: { canonical_product_id: string }[]; type_counts?: Record<string, number> }>(`/discovery/all?${qs}&facets=categories&page_size=100`);
    expect(r.status).toBe(200);
    const ids = new Set(r.body.items.map((i) => i.canonical_product_id));
    return { keys: Object.entries(made).filter(([, m]) => ids.has(m.productId)).map(([k]) => k).sort(), counts: r.body.type_counts ?? {} };
  }

  test("GET /taxonomy: one bilingual tree - 13 groups, 43 categories, 81 types; every label in Arabic AND English; kids genders and age groups over the existing age sizes", async () => {
    expect(tax.groups).toHaveLength(13);
    expect(tax.product_categories).toHaveLength(43);
    expect(tax.product_types).toHaveLength(81);
    for (const n of [...tax.groups, ...tax.product_categories, ...tax.product_types, ...tax.kids_genders, ...tax.age_groups]) {
      expect(n.name_ar, n.name_en).toMatch(ARABIC);
      expect(n.name_en, n.name_ar).toMatch(LATIN);
      expect(n.name_en).not.toMatch(ARABIC);
    }
    // ONE dress type for women and girls (no duplicated tree), stored under the legacy category of each
    expect(typeOf("DRESS").audiences).toEqual({ WOMEN: "DRESSES_WOMEN", KIDS: "GIRLS_DRESSES" });
    expect(typeOf("DRESS").kids_genders).toEqual(["GIRLS"]);
    expect(typeOf("TSHIRT").kids_genders).toEqual(["GIRLS", "BOYS", "UNISEX"]);
    expect(typeOf("JACKET").aliases).toEqual(expect.arrayContaining(["بومبر", "bomber"]));
    expect(tax.kids_genders.map((g) => g.code)).toEqual(["GIRLS", "BOYS", "UNISEX"]);
    expect(tax.age_groups.map((a) => [a.code, a.sizes.length])).toEqual([["NEWBORN", 1], ["BABY", 5], ["TODDLER", 2], ["CHILDREN", 8], ["TEENS", 2]]);
    // the 49 legacy categories are all still there
    expect((await call<{ categories: unknown[] }>("/taxonomy")).body.categories).toHaveLength(49);
  });

  test("publishing: the type decides the stored legacy category; kids need a gender that fits the type (named problems, never a guess)", async () => {
    // a kids T-shirt can be for girls, boys or both: the seller must say
    const noGender = await draft(payloadFor("TSHIRT", "KIDS", ["AGE_8_9Y"], "KIDS_AGE", `تيشيرت ${tag}`, null));
    expect(await problemsOf(noGender.id)).toContain("KIDS_GENDER_REQUIRED");
    const boysDress = await draft(payloadFor("DRESS", "KIDS", ["AGE_4_5Y"], "KIDS_AGE", `فستان ${tag}`, "BOYS"));
    expect(await problemsOf(boysDress.id)).toContain("KIDS_GENDER_NOT_ALLOWED");
    const kidsHeels = await draft({ ...payloadFor("HEEL", "KIDS", ["AGE_8_9Y"], "KIDS_AGE", `كعب ${tag}`, "GIRLS"), category: "SHOES" });
    expect(await problemsOf(kidsHeels.id)).toContain("PRODUCT_TYPE_NOT_IN_AUDIENCE");

    await publishAndMatch("womenJacket", payloadFor("JACKET", "WOMEN", ["S", "M"], "LETTER", `جاكيت نسائي ${tag}`));
    await publishAndMatch("womenDress", payloadFor("DRESS", "WOMEN", ["EU_38"], "EU", `فستان نسائي ${tag}`));
    await publishAndMatch("menShirt", payloadFor("SHIRT", "MEN", ["L"], "LETTER", `قميص رجالي ${tag}`));
    // a girls' dress: the type has one gender - taken by itself
    await publishAndMatch("girlsDress", payloadFor("DRESS", "KIDS", ["AGE_4_5Y", "AGE_5_6Y"], "KIDS_AGE", `فستان بنات ${tag}`));
    await publishAndMatch("boysTee", payloadFor("TSHIRT", "KIDS", ["AGE_8_9Y"], "KIDS_AGE", `تيشيرت أولاد ${tag}`, "BOYS"));
    await publishAndMatch("unisexHoodie", payloadFor("HOODIE", "KIDS", ["AGE_2_3Y"], "KIDS_AGE", `هودي أطفال ${tag}`, "UNISEX"));
    await publishAndMatch("newbornBody", payloadFor("BABY_BODYSUIT", "KIDS", ["AGE_0_3M"], "KIDS_AGE", `بودي مواليد ${tag}`, "UNISEX"));
    await publishAndMatch("womenShoes", payloadFor("SNEAKER", "WOMEN", ["SHOE_EU_38"], "SHOE_EU", `حذاء نسائي ${tag}`));
    await publishAndMatch("kidsShoes", payloadFor("SANDAL", "KIDS", ["SHOE_EU_30"], "SHOE_EU", `صندل أطفال ${tag}`, "GIRLS"));

    const stored = async (key: string) =>
      prisma.vendorOffer.findUniqueOrThrow({ where: { id: made[key].offerId }, select: { productTypeCode: true, kidsGender: true, categories: { select: { categoryCode: true } }, categoryTemplate: true } });
    expect(await stored("girlsDress")).toMatchObject({ productTypeCode: "DRESS", kidsGender: "GIRLS", categories: [{ categoryCode: "GIRLS_DRESSES" }], categoryTemplate: "DRESSES" });
    expect(await stored("womenDress")).toMatchObject({ productTypeCode: "DRESS", kidsGender: null, categories: [{ categoryCode: "DRESSES_WOMEN" }] });
    expect(await stored("boysTee")).toMatchObject({ productTypeCode: "TSHIRT", kidsGender: "BOYS", categories: [{ categoryCode: "TSHIRTS" }] });
    expect(await stored("newbornBody")).toMatchObject({ productTypeCode: "BABY_BODYSUIT", kidsGender: "UNISEX", categories: [{ categoryCode: "BABY_BODYSUITS" }] });
    expect(await stored("menShirt")).toMatchObject({ productTypeCode: "SHIRT", kidsGender: null, categories: [{ categoryCode: "SHIRTS" }] });
    expect(await stored("kidsShoes")).toMatchObject({ productTypeCode: "SANDAL", kidsGender: "GIRLS", categories: [{ categoryCode: "SHOES" }] });

    // compatibility: a product saved before Phase 2 (legacy category only, no type) is still found by type
    const legacy = await draft({ ...payloadFor("JEANS", "WOMEN", ["M"], "LETTER", `جينز قديم ${tag}`), product_type: undefined, category: "JEANS" });
    const pub = await call<{ offer_id: string }>(`/vendors/${vendorId}/offer-drafts/${legacy.id}/publish`, { method: "POST", token: fixtures.ownerToken, body: { expected_revision: legacy.revision } });
    expect(pub.status).toBe(201);
    // the publish derived it (an Excel import does the same) ...
    expect((await prisma.vendorOffer.findUniqueOrThrow({ where: { id: pub.body.offer_id } })).productTypeCode).toBe("JEANS");
  });

  test("customer filters (API): department, category, type, kids gender, age group, price - Girls never shows boys-only, unisex shows in both", async () => {
    // an older product: its type removed, as rows saved before Phase 2 are
    await publishAndMatch("legacyJeans", { ...payloadFor("JEANS", "WOMEN", ["M"], "LETTER", `جينز سابق ${tag}`) });
    await prisma.vendorOffer.update({ where: { id: made.legacyJeans.offerId }, data: { productTypeCode: null } });

    const girls = await browse("audience=KIDS&kids_gender=GIRLS");
    expect(girls.keys).toEqual(["girlsDress", "kidsShoes", "newbornBody", "unisexHoodie"]);
    const boys = await browse("audience=KIDS&kids_gender=BOYS");
    expect(boys.keys).toEqual(["boysTee", "newbornBody", "unisexHoodie"]);
    const unisex = await browse("audience=KIDS&kids_gender=UNISEX");
    expect(unisex.keys).toEqual(["newbornBody", "unisexHoodie"]);
    expect((await browse("audience=KIDS&age_group=NEWBORN")).keys).toEqual(["newbornBody"]);
    expect((await browse("audience=KIDS&age_group=TODDLER")).keys).toEqual(["unisexHoodie"]);
    expect((await browse("audience=KIDS&age_group=CHILDREN")).keys).toEqual(["boysTee", "girlsDress", "kidsShoes"]);
    expect((await browse("audience=KIDS&kids_gender=GIRLS&age_group=CHILDREN")).keys).toEqual(["girlsDress", "kidsShoes"]);
    // one tree: DRESSES on /women and on /kids
    expect((await browse("audience=WOMEN&type=DRESSES")).keys).toEqual(["womenDress"]);
    expect((await browse("audience=KIDS&type=DRESSES")).keys).toEqual(["girlsDress"]);
    expect((await browse("audience=KIDS&type=SHOES")).keys).toEqual(["kidsShoes"]);
    expect((await browse("audience=WOMEN&type=SHOES")).keys).toEqual(["womenShoes"]);
    expect((await browse("audience=MEN&type=TOPS")).keys).toEqual(["menShirt"]);
    expect((await browse("audience=WOMEN&type=JACKET")).keys).toEqual(["womenJacket"]);
    // the product saved before Phase 2 is found through its legacy category
    expect((await browse("audience=WOMEN&type=DENIM")).keys).toEqual(["legacyJeans"]);
    // an older link with a legacy category still filters as before
    expect((await browse("audience=WOMEN&type=DRESSES_WOMEN")).keys).toEqual(["womenDress"]);
    expect((await browse("audience=WOMEN&category=DRESSES_WOMEN")).keys).toEqual(["womenDress"]);
    // price and size keep working with the new filters
    expect((await browse("audience=KIDS&kids_gender=GIRLS&min_price=150")).keys).toEqual([]);
    expect((await browse("audience=KIDS&type=DRESSES&size=AGE_5_6Y")).keys).toEqual(["girlsDress"]);
    // node counts for the circles (never narrowed by the type selected)
    const counts = (await browse("audience=KIDS&type=DRESSES")).counts;
    expect(counts.DRESSES).toBeGreaterThanOrEqual(1);
    expect(counts.JUMPSUITS).toBeGreaterThanOrEqual(1); // the newborn bodysuit: a one-piece
    // unknown codes are refused, named
    expect((await call("/discovery/all?audience=KIDS&kids_gender=TEENAGERS&facets=categories")).status).toBe(400);
    expect((await call("/discovery/all?audience=KIDS&age_group=OLD&facets=categories")).status).toBe(400);
    expect((await call("/discovery/all?audience=KIDS&type=NOPE&facets=categories")).status).toBe(400);
  });

  async function open(page: Page, url: string) {
    await loginAs(page, fixtures.ownerToken);
    await enterWorkspace(page, fixtures.ownerToken, { type: "vendor", vendor_id: vendorId });
    await page.goto(url);
  }
  const switchLang = async (page: Page, to: "ar" | "en") => {
    await page.locator(".lang-switch").click();
    await expect(page.locator("html")).toHaveAttribute("dir", to === "en" ? "ltr" : "rtl");
  };

  test("merchant: search the type in Arabic and English (aliases too), whatever the page language; Arabic -> English -> Arabic keeps the type and the entered data; no mixed labels", async ({ page }) => {
    const owner = (await call<{ id: string }>("/customers/me", { token: fixtures.ownerToken })).body;
    const name = `منتج لغة ${tag}`;
    const d = await draft({ layout: 5, step: 1, title_ar: name });
    try {
      await open(page, `/vendor/${vendorId}/offers/drafts/${d.id}`);
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
      await page.getByRole("radio", { name: "نساء" }).check();
      // with nothing typed: the women's types under their categories, Arabic only
      const list = page.getByTestId("wz-type-list");
      await expect(page.getByTestId("wz-type-cat-JACKETS")).toContainText("جاكيتات");
      expect(await list.innerText()).not.toMatch(LATIN);
      // an Arabic style alias finds the type
      await page.getByTestId("wz-type-search").fill("بومبر");
      await expect(page.getByTestId("wz-type-option-JACKET")).toBeVisible();
      await page.getByTestId("wz-type-search").press("Enter");
      await expect(page.getByTestId("wz-type-chosen")).toHaveText("✓ جاكيت");
      await expect(page.getByTestId("wz-type-path")).toHaveText("ملابس خارجية › جاكيتات");
      await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "JACKETS");
      await expect(page.getByTestId("wz-context")).toHaveText("نساء › جاكيت");

      // English: the same choice, every label in English, LTR
      await switchLang(page, "en");
      await expect(page.getByTestId("wz-type-chosen")).toHaveText("✓ Jacket");
      await expect(page.getByTestId("wz-type-path")).toHaveText("Outerwear › Jackets");
      await expect(page.getByTestId("wz-context")).toHaveText("Women › Jacket");
      await expect(page.getByTestId("wz-title-ar")).toHaveValue(name);
      await expect(page.getByRole("heading", { level: 2 }).filter({ hasText: "Step 1 of 4" })).toHaveCount(1);
      await page.getByTestId("wz-type-change").click();
      expect(await list.innerText()).not.toMatch(ARABIC);
      // Arabic typed in the English page still finds the type (English label shown)
      await page.getByTestId("wz-type-search").fill("فستان");
      await expect(page.getByTestId("wz-type-option-DRESS")).toHaveText("Dress · Dresses");
      await page.getByTestId("wz-type-search").fill("sneakers");
      await page.getByTestId("wz-type-option-SNEAKER").click();
      await expect(page.getByTestId("wz-type-chosen")).toHaveText("✓ Sneakers");
      await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "SHOES");
      await page.getByTestId("wz-type-change").click();
      await page.getByTestId("wz-type-search").fill("zzzz");
      await expect(page.getByTestId("wz-type-no-match")).toHaveText("No type by that name. Try another word in Arabic or English.");
      await page.getByTestId("wz-type-keep").click();
      await expectNoHorizontalOverflow(page);

      // back to Arabic: nothing lost
      await switchLang(page, "ar");
      await expect(page.getByTestId("wz-type-chosen")).toHaveText("✓ حذاء رياضي");
      await expect(page.getByTestId("wz-title-ar")).toHaveValue(name);
      await expect.poll(async () => (await prisma.offerDraft.findUniqueOrThrow({ where: { id: d.id } })).payload, { timeout: 15_000 }).toMatchObject({
        audience: "WOMEN",
        product_type: "SNEAKER",
        category: "SHOES",
        title_ar: name,
      });
    } finally {
      await prisma.user.update({ where: { id: owner.id }, data: { languagePref: "ar" } });
    }
  });

  test("merchant, kids: a T-shirt asks girls / boys / unisex (named in the page language); a dress is girls by itself; switching to women drops the kids gender, back to kids asks again", async ({ page }) => {
    const d = await draft({ layout: 5, step: 1, title_ar: `أطفال ${tag}` });
    await open(page, `/vendor/${vendorId}/offers/drafts/${d.id}`);
    await page.getByRole("radio", { name: "أطفال" }).check();
    await page.getByTestId("wz-type-search").fill("تيشيرت");
    await page.getByTestId("wz-type-option-TSHIRT").click();
    const gender = page.getByTestId("wz-kids-gender");
    await expect(gender).toContainText("بنات");
    await expect(gender).toContainText("أولاد");
    await expect(gender).toContainText("مشترك (للجنسين)");
    await page.getByTestId("wz-kids-gender-BOYS").locator("input").check();
    await expect(gender).toHaveAttribute("data-value", "BOYS");
    await page.getByTestId("wz-type-change").click();
    await page.getByTestId("wz-type-search").fill("dress");
    await page.getByTestId("wz-type-option-DRESS").click();
    // a dress is only for girls: no question, a plain note
    await expect(page.getByTestId("wz-kids-gender")).toHaveCount(0);
    await expect(page.getByTestId("wz-kids-gender-fixed")).toHaveText("هذا النوع: بنات.");
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "GIRLS_DRESSES");
    await expect.poll(async () => (await prisma.offerDraft.findUniqueOrThrow({ where: { id: d.id } })).payload, { timeout: 15_000 }).toMatchObject({
      audience: "KIDS",
      product_type: "DRESS",
      kids_gender: "GIRLS",
      category: "GIRLS_DRESSES",
    });
    // women: the dress stays (stored as the women's category), the kids gender goes
    await page.getByRole("radio", { name: "نساء" }).check();
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "DRESSES_WOMEN");
    await expect(page.getByTestId("wz-kids-gender-fixed")).toHaveCount(0);
    await expect.poll(async () => ((await prisma.offerDraft.findUniqueOrThrow({ where: { id: d.id } })).payload as { kids_gender?: unknown }).kids_gender ?? null, { timeout: 15_000 }).toBe(null);
    // heels are not sold for kids: back to kids clears the type
    await page.getByTestId("wz-type-change").click();
    await page.getByTestId("wz-type-search").fill("heels");
    await page.getByTestId("wz-type-option-HEEL").click();
    await page.getByRole("radio", { name: "أطفال" }).check();
    await expect(page.getByTestId("wz-type-search")).toBeVisible();
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "");
  });

  test("customer /kids: the new categories as circles; the drawer offers gender and age (not on /women); Girls hides the boys' T-shirt and keeps the unisex hoodie; English then Arabic", async ({ page }) => {
    await page.goto("/kids");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    // the circles: the ONE tree's categories that hold kids' types - no "girls' dresses" copy
    const circles = page.locator("#women-categories .women-category-list");
    await expect(circles).toContainText("فساتين", { timeout: 30_000 });
    await expect(circles).toContainText("أحذية مسطحة");
    await expect(circles).not.toContainText("ملابس الرضّع");
    await expect(circles).not.toContainText("فساتين بنات");
    expect(await circles.innerText()).not.toMatch(LATIN);
    // the drawer: gender and age, in Arabic
    await page.locator(".women-filter-toggle").click();
    const drawer = page.locator("#women-filter-drawer");
    await expect(drawer.getByTestId("filter-kids-gender")).toContainText("لمن");
    await expect(drawer.getByTestId("filter-kids-gender-GIRLS")).toHaveText("بنات");
    await expect(drawer.getByTestId("filter-age-group-NEWBORN")).toHaveText("حديثو الولادة (0–3 أشهر)");
    await drawer.getByTestId("filter-kids-gender-GIRLS").click();
    await drawer.getByRole("button", { name: "عرض النتائج" }).click();
    await expect(page).toHaveURL(/kids_gender=GIRLS/);
    await expect(page.getByText(made.girlsDress.name).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(made.unisexHoodie.name).first()).toBeVisible();
    await expect(page.getByText(made.boysTee.name)).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // English: same filters, English labels, LTR
    await switchLang(page, "en");
    await expect(page).toHaveURL(/kids_gender=GIRLS/);
    await expect(circles).toContainText("Flats");
    await expect(circles).not.toContainText("High heels");
    expect(await circles.innerText()).not.toMatch(ARABIC);
    await page.locator(".women-filter-toggle").click();
    await expect(drawer.getByTestId("filter-kids-gender-GIRLS")).toHaveText("Girls");
    await expect(drawer.getByTestId("filter-kids-gender-UNISEX")).toHaveText("Unisex");
    await expect(drawer.getByTestId("filter-age-group-NEWBORN")).toHaveText("Newborn (0–3 months)");
    await expect(drawer.getByTestId("filter-kids-gender")).toContainText("For");
    expect(await drawer.getByTestId("filter-kids-gender").innerText()).not.toMatch(ARABIC);
    await drawer.getByTestId("filter-kids-gender-GIRLS").click();
    await drawer.getByTestId("filter-kids-gender-BOYS").click();
    await drawer.getByRole("button", { name: "Show results" }).click();
    await expect(page).toHaveURL(/kids_gender=BOYS/);
    await expect(page.getByText(made.boysTee.name).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(made.girlsDress.name)).toHaveCount(0);
    await switchLang(page, "ar");

    // /women: no kids filters
    await page.goto("/women");
    await page.locator(".women-filter-toggle").click();
    await expect(page.getByTestId("filter-kids-gender")).toHaveCount(0);
    await expect(page.getByTestId("filter-age-group")).toHaveCount(0);
  });

  test("department tiles: each category is shown only where it is sold - /women, /men, /kids (with and without a kids gender), Arabic and English", async ({ page }) => {
    const tiles = page.locator("#women-categories .women-category-list");
    const tilesOf = async (path: string) => {
      await page.goto(path);
      await expect(tiles).toContainText("جوارب", { timeout: 30_000 });
      return tiles;
    };
    // women: every split category, each on its own
    const women = await tilesOf("/women");
    for (const label of ["حجابات", "أوشحة وشالات", "جوارب", "كولونات", "أحذية بكعب", "أحذية مسطحة"]) await expect(women).toContainText(label);
    // men: scarves and socks and flats - never hijabs, tights or heels
    const men = await tilesOf("/men");
    for (const label of ["أوشحة وشالات", "جوارب", "أحذية مسطحة"]) await expect(men).toContainText(label);
    for (const label of ["حجابات", "كولونات", "أحذية بكعب", "فساتين", "تنانير", "إكسسوارات الشعر", "لانجري"]) await expect(men).not.toContainText(label);
    // kids (no gender chosen): what children wear, no adult-only type, no «ملابس الرضّع» tile
    const kids = await tilesOf("/kids");
    for (const label of ["حجابات", "كولونات", "أحذية مسطحة", "أحذية رياضية", "بوت وجزمات", "إكسسوارات الشعر", "ملابس صلاة"]) await expect(kids).toContainText(label);
    for (const label of ["أحذية بكعب", "ملابس الرضّع", "لانجري", "عبايات", "محافظ"]) await expect(kids).not.toContainText(label);
    // kids, boys: no girls-only category
    await page.goto("/kids?kids_gender=BOYS");
    await expect(tiles).toContainText("جوارب", { timeout: 30_000 });
    for (const label of ["حجابات", "إكسسوارات الشعر", "كولونات", "فساتين", "تنانير", "ملابس صلاة"]) await expect(tiles).not.toContainText(label);
    await expect(tiles).toContainText("أحذية مسطحة");
    // kids, girls: the girls' categories are back
    await page.goto("/kids?kids_gender=GIRLS");
    await expect(tiles).toContainText("حجابات", { timeout: 30_000 });
    await expect(tiles).toContainText("إكسسوارات الشعر");

    // English: the same rules, English labels only
    await page.goto("/men");
    await expect(tiles).toContainText("جوارب", { timeout: 30_000 });
    await switchLang(page, "en");
    for (const label of ["Scarves & shawls", "Socks", "Flats"]) await expect(tiles).toContainText(label);
    for (const label of ["Hijabs", "Tights", "High heels"]) await expect(tiles).not.toContainText(label);
    expect(await tiles.innerText()).not.toMatch(ARABIC);
    await page.goto("/kids?kids_gender=BOYS");
    await expect(tiles).toContainText("Socks", { timeout: 30_000 });
    for (const label of ["Hijabs", "Hair accessories", "Tights", "High heels"]) await expect(tiles).not.toContainText(label);
    await page.goto("/women");
    await expect(tiles).toContainText("Socks", { timeout: 30_000 });
    for (const label of ["Hijabs", "Scarves & shawls", "Tights", "High heels", "Flats"]) await expect(tiles).toContainText(label);
    await switchLang(page, "ar");
  });
});
