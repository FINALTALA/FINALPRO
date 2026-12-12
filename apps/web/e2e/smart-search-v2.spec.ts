import { expect, test, type Page } from "@playwright/test";
import { sortSizeLabels } from "../src/lib/sizeOrder";

// Smart search, package 1 (the screen): the recent-searches panel, the phone
// width, the order of the sizes, and the «عرض نتائج لـ» line. Read-only: the
// API's answers are stubbed, so it needs no product of its own.

const RECENT = "آخر عمليات البحث";

function card(sizes: string[], stores: number) {
  return {
    card_kind: "CANONICAL", card_id: "c1", canonical_product_id: "c1",
    canonical_name_ar: "فستان بنات", canonical_name_en: "Girls dress",
    lowest_price: "50.00", highest_price: "50.00", lowest_price_availability: "in_stock", lowest_price_discounted: false,
    image_url: null, brand_name: null, category_name: null, category_name_en: null, store_count: stores,
    has_discount: false, discounted_store_count: 0, rating: null, rating_count: 0, colors: [], color_codes: [], sizes,
    cheapest_offer: { vendor_id: "v", vendor_slug: "s", offer_id: "o" }, store_logos: [], bestseller: null,
  };
}

async function stub(
  page: Page, corrected: string | null = null, sizes = ["10–11 سنة", "2–3 سنوات", "6–9 أشهر"], stores = 1,
) {
  await page.addInitScript(() => localStorage.setItem("via.search.recent", JSON.stringify(["فستان"])));
  await page.route("**/api/v1/search/products?**", (route) =>
    route.fulfill({
      json: {
        total: 1, page: 1, page_size: 24, has_more: false, sort: "newest", corrected_query: corrected,
        items: [card(sizes, stores)],
        category_counts: { GIRLS_DRESSES: 1 }, audience_counts: { WOMEN: 0, MEN: 0, KIDS: 1 }, category_intent: [],
      },
    }),
  );
}

test.describe("sizes: one explicit order (pure)", () => {
  test("numbers, then ages from the youngest, then letters, then One Size, then the rest", () => {
    expect(sortSizeLabels(["XL", "10–11 سنة", "One Size", "S", "40", "2–3 سنوات", "غير ذلك", "9–12 شهرًا", "2XL", "36", "0–3 أشهر", "M"])).toEqual(
      ["36", "40", "0–3 أشهر", "9–12 شهرًا", "2–3 سنوات", "10–11 سنة", "S", "M", "XL", "2XL", "One Size", "غير ذلك"],
    );
  });
});

test("recent searches never open by themselves, and open only in the empty focused field", async ({ page }) => {
  await stub(page);
  const input = page.getByTestId("search-input");
  const recent = page.getByRole("heading", { name: RECENT });

  await page.goto("/search?audience=KIDS");
  await expect(page.getByTestId("product-card")).toBeVisible();
  await expect(recent).toHaveCount(0);
  await expect(input).not.toBeFocused();

  await input.click();
  await expect(recent).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(recent).toHaveCount(0);

  await input.click();
  await expect(recent).toBeVisible();
  await input.fill("ج");
  await expect(recent).toHaveCount(0);
  await input.fill("");
  await expect(recent).toBeVisible();
  await input.fill("جاكيت");
  await input.press("Enter");
  await expect(page).toHaveURL(/q=/);
  await expect(recent).toHaveCount(0);

  // a navigation closes it
  await page.goBack();
  await input.click();
  await expect(recent).toBeVisible();
  await page.goForward();
  await expect(recent).toHaveCount(0);

  // the portal focuses the field itself: still closed until asked for
  await page.goto("/search");
  await expect(input).toBeFocused();
  await expect(recent).toHaveCount(0);
  await input.press("ArrowDown");
  await expect(recent).toBeVisible();
});

for (const width of [320, 360, 390]) {
  test(`results are never wider than a ${width}px phone`, async ({ page }) => {
    await stub(page);
    await page.setViewportSize({ width, height: 844 });
    // with words the field also holds its clear button
    for (const query of ["audience=KIDS", `q=${encodeURIComponent("فستان")}`]) {
      await page.goto(`/search?${query}`);
      await expect(page.getByTestId("product-card")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    }
  });
}

test("a kids' card shows its two youngest ages and how many more, right to left", async ({ page }) => {
  await stub(page);
  await page.goto("/search?audience=KIDS");
  const sizes = page.locator(".women-product-card-sizes").first();
  await expect(sizes).toHaveText("6–9 أشهر · 2–3 سنوات +مقاس آخر");
  await expect(sizes).toHaveAttribute("dir", "rtl");
});

for (const width of [320, 390, 1440]) {
  test(`a kids' card never cuts its sizes (${width}px)`, async ({ page }) => {
    await stub(page, null, ["4–5 سنوات", "10–11 سنة", "2–3 سنوات", "8–9 سنوات", "6–7 سنوات"], 2);
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/search?audience=KIDS");
    const sizes = page.locator(".women-product-card-sizes").first();
    await expect(sizes).toHaveText("2–3 سنوات · 4–5 سنوات +3 مقاسات");
    await expect(page.getByTestId("product-card-compare").first()).toBeVisible();
    // every piece of the line is inside the card
    const inside = await sizes.evaluate((el) => {
      const c = el.closest("article")!.getBoundingClientRect();
      return [...el.querySelectorAll("bdi")].every((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5 && r.bottom <= c.bottom + 0.5;
      });
    });
    expect(inside).toBe(true);
  });
}

test("letters keep their list as it was", async ({ page }) => {
  await stub(page, null, ["XL", "S", "M", "L"]);
  await page.goto("/search?audience=WOMEN");
  await expect(page.locator(".women-product-card-sizes").first()).toHaveText("S · M · L · XL");
});

test("a corrected search says what it shows results for", async ({ page }) => {
  await stub(page, "فستان");
  await page.goto(`/search?q=${encodeURIComponent("فسطان")}`);
  await expect(page.getByRole("heading", { name: "عرض نتائج لـ «فستان»" })).toBeVisible();
  await expect(page.getByTestId("search-corrected")).toHaveText("بدلًا من «فسطان»");
});

test("an uncorrected search has no such line", async ({ page }) => {
  await stub(page);
  await page.goto(`/search?q=${encodeURIComponent("زبنقل")}`);
  await expect(page.getByRole("heading", { name: "نتائج «زبنقل»" })).toBeVisible();
  await expect(page.getByTestId("search-corrected")).toHaveCount(0);
});
