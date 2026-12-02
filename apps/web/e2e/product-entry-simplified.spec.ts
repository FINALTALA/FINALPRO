import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { call, createVendorWithBranch, unique } from "./helpers/api";
import { makeVendorEligible, prisma } from "./helpers/db";
import { expectNoHorizontalOverflow } from "./helpers/layout";
import { enterWorkspace, loginAs } from "./helpers/session";
import { loadSharedFixtures } from "./helpers/shared-fixtures";
import { openMore } from "./helpers/wizard";

// Simplified product entry, as a seller adds one jacket: four screens; only
// the essential fields open by default (audience, a searchable category, the
// Arabic name, the brand with one-click «بدون علامة تجارية»; colours and
// images; sizes, ONE price and the stock grid; review); every optional field
// in a closed section that opens by itself when it holds something or has a
// problem to fix; «نفس المقاسات لكل الألوان» in one tap. Saved as a draft,
// reopened, published, then edited - the stored data and the business rules
// (one price per product, stock per colour x size x branch) unchanged.

const IMG = (name: string) => path.join(__dirname, "fixtures", "tb25", name);

test.describe("Simplified product entry (four screens)", () => {
  test.describe.configure({ mode: "serial" });
  const fixtures = loadSharedFixtures();
  let vendorId = "";
  let branchA = "";
  let branchB = "";
  let jacketTitle = "";
  let draftId = "";
  let offerId = "";

  test.beforeAll(async () => {
    ({ vendorId, branchId: branchA } = await createVendorWithBranch(fixtures.ownerToken));
    branchB = (await prisma.storeBranch.create({ data: { vendorId, name: unique("فرع رام الله"), isPhysical: true } })).id;
    await makeVendorEligible(vendorId);
  });

  async function open(page: Page, url: string) {
    await loginAs(page, fixtures.ownerToken);
    await enterWorkspace(page, fixtures.ownerToken, { type: "vendor", vendor_id: vendorId });
    await page.goto(url);
  }
  const saved = (page: Page) => expect(page.getByTestId("wz-save-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
  const isOpen = (page: Page, id: string) => page.getByTestId(id).evaluate((el) => (el as HTMLDetailsElement).open);

  test("a jacket: only the essentials are open; «جاكيت» + Enter chooses «جكيتات»; same sizes for every colour in one tap; saved as a draft and reopened exactly as entered", async ({ page }) => {
    await open(page, `/vendor/${vendorId}/offers/new`);
    await page.getByTestId("wz-start-new").click();
    await expect(page.getByTestId("wz-panel")).toBeVisible();
    await expect(page.getByRole("heading", { level: 2 }).filter({ hasText: "الخطوة 1 من 4" })).toHaveCount(1);
    for (const n of [1, 2, 3, 4]) await expect(page.getByTestId(`wz-step-${n}`)).toHaveCount(1);
    await expect(page.getByTestId("wz-step-5")).toHaveCount(0);

    // Screen 1: the essentials; the optional fields wait closed.
    expect(await isOpen(page, "wz-more-details")).toBe(false);
    await expect(page.getByTestId("wz-title-en")).toBeHidden();
    await expect(page.getByTestId("wz-composition")).toBeHidden();
    await expect(page.getByTestId("wz-category-audience-first")).toBeVisible();
    await page.getByRole("radio", { name: "نساء" }).check();
    // Searching: loose Arabic finds the category; nothing else that does not match stays.
    const search = page.getByTestId("wz-type-search");
    await search.fill("جاكيت");
    await expect(page.getByTestId("wz-type-option-JACKET")).toBeVisible();
    await expect(page.getByTestId("wz-type-option-DRESS")).toHaveCount(0);
    await search.fill("zzz");
    await expect(page.getByTestId("wz-type-no-match")).toBeVisible();
    await search.fill("jacket");
    await search.press("Enter");
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "JACKETS");
    await expect(page.getByTestId("wz-type-chosen")).toContainText("جاكيت");
    await expect(page.getByTestId("wz-context")).toHaveText("نساء › جاكيت");
    // «تغيير الفئة» then keeping it changes nothing.
    await page.getByTestId("wz-type-change").click();
    await page.getByTestId("wz-type-keep").click();
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "JACKETS");
    jacketTitle = `جاكيت بومبر ساتان ${unique("j").slice(-5)}`;
    await page.getByTestId("wz-title-ar").fill(jacketTitle);
    await page.getByTestId("wz-brand-none").click();
    await expect(page.getByTestId("wz-brand-chosen")).toContainText("بدون علامة تجارية");
    // An optional spec, entered: the section says so («مضاف: 1»).
    await openMore(page, "wz-more-details");
    await page.getByTestId("wz-spec-closure_type").selectOption("سحّاب");
    await expect(page.getByTestId("wz-more-details")).toHaveAttribute("data-filled", "1");
    await expectNoHorizontalOverflow(page);
    await page.getByTestId("wz-next").click();

    // Screen 2: colours and images.
    await expect(page.getByTestId("wz-step-2")).toHaveAttribute("aria-current", "step");
    for (const c of ["BLACK", "OLIVE"]) await page.getByTestId(`wz-color-${c}`).click();
    await page.getByTestId("wz-upload-BLACK").setInputFiles([IMG("blue-1.png")]);
    await page.getByTestId("wz-upload-OLIVE").setInputFiles([IMG("green-1.png")]);
    await expect(page.getByTestId("wz-images-BLACK").locator("img")).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByTestId("wz-images-OLIVE").locator("img")).toHaveCount(1, { timeout: 30_000 });
    await page.getByTestId("wz-next").click();

    // Screen 3: sizes, then ONE price and the stock grid - the optional parts closed.
    await expect(page.getByTestId("wz-step-3")).toHaveAttribute("aria-current", "step");
    await expect(page.getByRole("heading", { level: 2 }).filter({ hasText: "المقاسات والمخزون والسعر" })).toHaveCount(1);
    await page.getByTestId("wz-size-system-LETTER").click();
    for (const s of ["S", "M", "L"]) await page.getByTestId(`wz-size-BLACK-${s}`).click();
    await expect(page.getByTestId("wz-sizes-same-all")).toBeEnabled();
    await page.getByTestId("wz-sizes-same-all").click();
    for (const s of ["S", "M", "L"]) await expect(page.getByTestId(`wz-size-OLIVE-${s}`)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("wz-sizes-same-all")).toBeDisabled();
    await expect(page.getByTestId("wz-sizes-same-all")).toHaveAttribute("aria-pressed", "true");
    for (const id of ["wz-more-discount", "wz-more-measure", "wz-more-model"]) expect(await isOpen(page, id)).toBe(false);
    await expect(page.getByTestId("discount-fields")).toBeHidden();
    await expect(page.getByTestId("wz-price")).toBeVisible();
    await page.getByTestId("wz-price").fill("189");
    await page.getByTestId(`wz-branch-${branchA}`).click();
    await page.getByTestId("wz-grid-fill-value").fill("2");
    await page.getByTestId("wz-grid-fill-all").click();
    await page.getByTestId(`wz-branch-${branchB}`).click();
    await page.getByTestId("wz-qty-OLIVE-M").fill("4");
    await expect(page.getByTestId("wz-grid-state")).toHaveAttribute("data-state", "saved", { timeout: 15_000 });
    await expectNoHorizontalOverflow(page);

    // «حفظ كمسودة»: saved, closed, listed at «الخطوة 3 من 4».
    await saved(page);
    await page.getByTestId("wz-save-later").click();
    await expect(page.getByTestId("wz-panel")).toHaveCount(0);
    const item = page.getByTestId("wz-draft-item").filter({ hasText: jacketTitle });
    await expect(item).toContainText("الخطوة 3 من 4");
    const draft = await prisma.offerDraft.findFirstOrThrow({ where: { vendorId, status: "OPEN" }, orderBy: { createdAt: "desc" } });
    draftId = draft.id;
    // The stored draft is the same shape as before - the API's five-step numbering, one price, stock per branch.
    expect(draft.payload).toMatchObject({
      layout: 5,
      step: 3,
      audience: "WOMEN",
      category: "JACKETS",
      title_ar: jacketTitle,
      brand: { mode: "none" },
      specs: { closure_type: "سحّاب" },
      size_system: "LETTER",
      sizes: { BLACK: ["S", "M", "L"], OLIVE: ["S", "M", "L"] },
      price: 189,
      stock: { [branchA]: { "BLACK|S": 2, "BLACK|M": 2, "BLACK|L": 2, "OLIVE|S": 2, "OLIVE|M": 2, "OLIVE|L": 2 }, [branchB]: { "OLIVE|M": 4 } },
    });

    // Reopened: the same screen and values; the filled optional section opens by itself.
    await item.getByTestId("wz-draft-continue").click();
    await expect(page.getByTestId("wz-panel")).toBeVisible();
    await expect(page.getByTestId("wz-step-3")).toHaveAttribute("aria-current", "step");
    await expect(page.getByTestId("wz-price")).toHaveValue("189");
    await page.getByTestId("wz-step-1").click();
    await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", "JACKETS");
    await expect(page.getByTestId("wz-title-ar")).toHaveValue(jacketTitle);
    expect(await isOpen(page, "wz-more-details")).toBe(true);
    await expect(page.getByTestId("wz-spec-closure_type")).toHaveValue("سحّاب");
    await page.getByTestId("wz-panel-close").click();
    await expect(page.getByTestId("wz-panel")).toHaveCount(0);
  });

  test("validation: a problem inside a closed section opens it, and «اذهبي إليه» goes to the merged screen 3 (price, discount); publishing stays off until fixed", async ({ page }) => {
    // An invalid sale price (not below the price) - the discount section is closed by default.
    const d = await prisma.offerDraft.findUniqueOrThrow({ where: { id: draftId } });
    const r = await call(`/vendors/${vendorId}/offer-drafts/${draftId}`, {
      method: "PATCH",
      token: fixtures.ownerToken,
      body: { expected_revision: d.revision, payload: { ...(d.payload as object), step: 5, discount: { mode: "sale", sale_price: 250 } } },
    });
    expect(r.status).toBe(200);
    await open(page, `/vendor/${vendorId}/offers/drafts/${draftId}`);
    await expect(page.getByTestId("wz-step-4")).toHaveAttribute("aria-current", "step");
    const missing = page.getByTestId("wz-missing");
    await expect(missing.locator("li")).toHaveCount(1, { timeout: 15_000 });
    await expect(page.getByTestId("wz-publish")).toBeDisabled();
    await expect(page.getByTestId("wz-step-3")).toHaveAttribute("data-status", "warn");
    await missing.getByTestId("wz-go-3").click();
    await expect(page.getByTestId("wz-step-3")).toHaveAttribute("aria-current", "step");
    expect(await isOpen(page, "wz-more-discount")).toBe(true);
    await expect(page.getByTestId("discount-fields")).toBeVisible();
    await page.getByTestId("discount-sale-price").fill("159");
    await saved(page);
    await page.getByTestId("wz-step-4").click();
    await expect(page.getByTestId("wz-ready")).toBeVisible({ timeout: 15_000 });
    // The description waits closed on the review; the publish check passes without it.
    expect(await isOpen(page, "wz-more-description")).toBe(false);
    await expect(page.getByTestId("wz-publish")).toBeEnabled();
  });

  test("published once: the offer has the chosen category, ONE price on every version, stock per colour x size x branch exactly as entered", async ({ page }) => {
    await open(page, `/vendor/${vendorId}/offers/drafts/${draftId}`);
    await expect(page.getByTestId("wz-publish")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wz-publish").click();
    await expect(page).toHaveURL(new RegExp(`/vendor/${vendorId}/offers/[0-9a-f-]{36}$`), { timeout: 30_000 });
    offerId = page.url().split("/").pop()!;
    const offer = await prisma.vendorOffer.findUniqueOrThrow({
      where: { id: offerId },
      include: { categories: true, audiences: true, variants: { include: { branchStocks: true } } },
    });
    expect(offer.status).toBe("ACTIVE");
    expect(offer.titleAr).toBe(jacketTitle);
    expect(offer.categories.map((c) => c.categoryCode)).toEqual(["JACKETS"]);
    expect(offer.audiences.map((a) => a.audience)).toEqual(["WOMEN"]);
    expect(offer.categoryTemplate).toBe("COATS_JACKETS");
    expect(offer.templateAttributes).toMatchObject({ closure_type: "سحّاب" });
    expect(offer.variants).toHaveLength(6);
    expect(new Set(offer.variants.map((v) => String(v.basePrice)))).toEqual(new Set(["189"]));
    expect(new Set(offer.variants.map((v) => String(v.salePrice)))).toEqual(new Set(["159"]));
    const qty = (color: string, size: string, branch: string) =>
      offer.variants.find((v) => v.colorCode === color && v.sizeCode === size)!.branchStocks.find((b) => b.branchId === branch)?.quantity ?? 0;
    for (const c of ["BLACK", "OLIVE"]) for (const s of ["S", "M", "L"]) expect(qty(c, s, branchA)).toBe(2);
    expect(qty("OLIVE", "M", branchB)).toBe(4);
    expect(qty("BLACK", "M", branchB)).toBe(0);
  });

  test("edited after publishing: the same four screens, category locked (chosen chip, no search), the one price changed for every version, nothing else touched", async ({ page }) => {
    const edit = await call<{ id: string }>(`/vendors/${vendorId}/offer-drafts/edit-of/${offerId}`, { method: "POST", token: fixtures.ownerToken });
    expect(edit.status).toBe(201);
    await open(page, `/vendor/${vendorId}/offers/drafts/${edit.body.id}`);
    await page.getByTestId("wz-step-1").click();
    await expect(page.getByTestId("wz-type-chosen")).toContainText("جاكيت");
    await expect(page.getByTestId("wz-type-change")).toHaveCount(0);
    await expect(page.getByTestId("wz-type-search")).toHaveCount(0);
    await page.getByTestId("wz-step-3").click();
    await expect(page.getByTestId("wz-cell-BLACK-S")).toHaveAttribute("data-state", "existing");
    await page.getByTestId("wz-price").fill("199");
    await saved(page);
    await page.getByTestId("wz-step-4").click();
    await expect(page.getByTestId("wz-step-4")).toContainText("مراجعة التعديلات");
    await expect(page.getByTestId("wz-edit-line-price")).toHaveText("السعر: 189 ← 199");
    // the sale price 159 stays below the new price - the edit applies
    await expect(page.getByTestId("wz-edit-apply")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wz-edit-apply").click();
    await expect
      .poll(async () => new Set((await prisma.offerVariant.findMany({ where: { vendorOfferId: offerId } })).map((v) => String(v.basePrice))), { timeout: 15_000 })
      .toEqual(new Set(["199"]));
    const after = await prisma.vendorOffer.findUniqueOrThrow({ where: { id: offerId }, include: { categories: true, variants: { include: { branchStocks: true } } } });
    expect(after.categories.map((c) => c.categoryCode)).toEqual(["JACKETS"]);
    expect(after.variants).toHaveLength(6);
    expect(after.variants.flatMap((v) => v.branchStocks).reduce((n, b) => n + b.quantity, 0)).toBe(16);
  });

  test("English and phone: the four screens and the closed sections read left-to-right with no sideways scroll", async ({ page }) => {
    const owner = (await call<{ id: string }>("/customers/me", { token: fixtures.ownerToken })).body;
    await prisma.user.update({ where: { id: owner.id }, data: { languagePref: "en" } });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => localStorage.setItem("finalpro_lang_pref", "en"));
      await open(page, `/vendor/${vendorId}/offers/new`);
      await page.getByTestId("wz-start-new").click();
      await expect(page.getByTestId("wz-panel")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
      await expect(page.getByTestId("wz-more-details-toggle")).toContainText("More details");
      await page.getByRole("radio", { name: "Women" }).check();
      await page.getByTestId("wz-type-search").fill("jack");
      await expect(page.getByTestId("wz-type-option-JACKET")).toContainText("Jacket");
      await expectNoHorizontalOverflow(page);
      await page.getByTestId("wz-panel-close").click();
    } finally {
      await prisma.user.update({ where: { id: owner.id }, data: { languagePref: "ar" } });
    }
  });
});
