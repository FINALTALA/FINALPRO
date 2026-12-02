import { expect, type Page } from "@playwright/test";

// Simplified product entry: the four screens, the product-type picker
// (Phase 2) and the optional sections that are closed by default. Shared by
// the wizard specs.

/** Chooses a product type in «نوع المنتج» («تغيير النوع» first when one is chosen). */
export async function chooseType(page: Page, type: string) {
  const change = page.getByTestId("wz-type-change");
  if (await change.isVisible()) await change.click();
  await page.getByTestId(`wz-type-option-${type}`).click();
  await expect(page.getByTestId("wz-category")).toHaveAttribute("data-type", type);
}

/** The product type a legacy category stands for in these specs. */
const TYPE_OF_LEGACY: Record<string, string> = {
  DRESSES_WOMEN: "DRESS",
  GIRLS_DRESSES: "DRESS",
  SHIRTS: "SHIRT",
  JACKETS: "JACKET",
  TSHIRTS: "TSHIRT",
};

/**
 * Chooses the product stored under a legacy category (the specs written
 * before Phase 2): its product type is chosen, and the legacy category -
 * still the stored one - is checked.
 */
export async function chooseCategory(page: Page, legacyCode: string) {
  const type = TYPE_OF_LEGACY[legacyCode];
  if (!type) throw new Error(`no product type mapped for ${legacyCode}`);
  await chooseType(page, type);
  await expect(page.getByTestId("wz-category")).toHaveAttribute("data-value", legacyCode);
}

/** Opens an optional section (wz-more-details, -measure, -model, -discount, -description) when it is closed. */
export async function openMore(page: Page, id: string) {
  const section = page.getByTestId(id);
  await expect(section).toBeVisible();
  if (!(await section.evaluate((el) => (el as HTMLDetailsElement).open))) await page.getByTestId(`${id}-toggle`).click();
  await expect(section).toHaveJSProperty("open", true);
}
