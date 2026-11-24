import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";
import { call, createVendorWithBranch, unique, uniquePhone } from "./helpers/api";
import { createOfferWithStock, makeVendorEligible, prisma } from "./helpers/db";
import { expectNoHorizontalOverflow } from "./helpers/layout";
import { enterWorkspace, loginAs } from "./helpers/session";
import { loadSharedFixtures } from "./helpers/shared-fixtures";

// «التأخر وسبب التأخير في الطلبات» (2026-11-25) in a real browser: the quiet
// «متأخر» badge and the «متأخر الآن» filter (the branch, and the owner's «كل
// الفروع»), the delay section of a late order (since when, why, the latest
// reason), «تسجيل سبب التأخير» with the keyboard (required, 10+ characters,
// Escape closes), append-only reasons in the history, the employee's own
// order, English / LTR, a phone, and axe (WCAG 2 A/AA). The orders are put in
// the test database directly (back in time - the clock cannot be waited for).

const localRequire = createRequire(__filename);
const PASSWORD_HASH = "$2a$10$PAr1SNMRMrv30BZ3vjW1Oe6wDOdYZAZeu9bQ/wPNm1VRt0okkanAq";
async function account(name: string) {
  const phone = uniquePhone();
  const user = await prisma.user.create({ data: { phone, passwordHash: PASSWORD_HASH, phoneVerifiedAt: new Date(), languagePref: "ar" } });
  const profile = await prisma.customerProfile.create({ data: { userId: user.id, displayName: name } });
  const res = await call<{ session_token: string }>("/auth/login", { method: "POST", body: { phone, password: "a-strong-password" } });
  if (!res.body.session_token) throw new Error(`login failed (status ${res.status})`);
  return { id: user.id, token: res.body.session_token, profileId: profile.id, phone };
}
const HOUR = 3600_000;
/** The Palestine (Asia/Hebron) calendar date and minute of an instant. */
function hebron(at: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hebron", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return { date: new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))), minute: Number(p.hour) * 60 + Number(p.minute) };
}

test.describe("Order delays", () => {
  test.describe.configure({ mode: "serial" });
  const fixtures = loadSharedFixtures();
  let vendorId = "";
  let branchA = "";
  let branchB = "";
  let variant = "";
  let emp: Awaited<ReturnType<typeof account>>;
  const orders: Record<string, { id: string; code: string | null }> = {};

  async function order(opts: {
    name: string;
    buyer?: { profileId: string };
    status: "PLACED" | "PREPARING";
    startedHoursAgo?: number;
    ready?: boolean;
    windowStartsAt?: Date;
    branch?: string;
  }) {
    const buyer = opts.buyer ?? (await account(opts.name));
    const co = await prisma.customerOrder.create({ data: { customerId: buyer.profileId } });
    const branchId = opts.branch ?? branchA;
    let windowId: string | null = null;
    let date: Date | null = null;
    if (opts.windowStartsAt) {
      const h = hebron(opts.windowStartsAt);
      date = h.date;
      const w = await prisma.deliveryWindow.create({
        data: { vendorId, branchId, dayOfWeek: date.getUTCDay(), startMinute: h.minute, endMinute: h.minute + 1, capacity: 10 },
      });
      windowId = w.id;
    }
    const code = opts.windowStartsAt ? null : String(100000 + Math.floor(Math.random() * 900000));
    const started = opts.startedHoursAgo !== undefined ? new Date(Date.now() - opts.startedHoursAgo * HOUR) : null;
    const bo = await prisma.branchOrder.create({
      data: {
        customerOrderId: co.id,
        vendorId,
        branchId,
        fulfilmentMethod: opts.windowStartsAt ? "DELIVERY" : "PICKUP",
        paymentMethod: "COD",
        status: opts.status,
        subtotal: 120,
        total: 120,
        pickupCode: code,
        deliveryWindowId: windowId,
        scheduledDate: date,
        preparationStartedAt: started,
        preparationStartedByRole: started ? "OWNER" : null,
        readyAt: opts.ready ? new Date() : null,
        readyByRole: opts.ready ? "OWNER" : null,
      },
    });
    await prisma.branchOrderItem.create({
      data: { vendorId, branchOrderId: bo.id, offerVariantId: variant, quantity: 1, unitPrice: 120, titleArSnapshot: "فستان سهرة", titleEnSnapshot: "Evening dress", sizeLabelSnapshot: "M" },
    });
    return { id: bo.id, code };
  }

  const axePath = localRequire.resolve("axe-core/axe.min.js");
  const axe = async (p: Page, sel = '[data-testid="branch-orders"]') => {
    await p.addScriptTag({ content: readFileSync(axePath, "utf8") });
    return p.evaluate(async (s) => {
      const a = (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; nodes: unknown[] }[] }> } }).axe;
      const r = await a.run({ include: [[s]] }, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
      return r.violations.map((v) => `${v.id} (${v.nodes.length})`);
    }, sel);
  };
  const url = (branch: string, qs = "") => `/vendor/${vendorId}/branches/${branch}/orders${qs}`;
  async function as(page: Page, token: string, viewport = { width: 1360, height: 1000 }) {
    await page.setViewportSize(viewport);
    await loginAs(page, token);
    await enterWorkspace(page, token, { type: "vendor", vendor_id: vendorId });
  }

  test.beforeAll(async () => {
    ({ vendorId, branchId: branchA } = await createVendorWithBranch(fixtures.ownerToken, undefined, "فرع البيرة"));
    await makeVendorEligible(vendorId);
    const added = await call<{ id: string }>(`/vendors/${vendorId}/branches`, { method: "POST", token: fixtures.ownerToken, idempotencyKey: unique("branch"), body: { name: "فرع جنين" } });
    expect(added.status).toBe(201);
    branchB = added.body.id;
    variant = await createOfferWithStock(vendorId, branchA, 120, 50);
    emp = await account("سدرة موظفة");
    await prisma.vendorUser.create({ data: { userId: emp.id, vendorId, role: "BRANCH_EMPLOYEE", branchId: branchA } });
    orders.prepLate = await order({ name: "ليلى محمود", status: "PREPARING", startedHoursAgo: 3 });
    orders.windowLate = await order({ name: "منى سعيد", status: "PLACED", windowStartsAt: new Date(Date.now() - HOUR) });
    orders.fresh = await order({ name: "هالة يوسف", status: "PREPARING", startedHoursAgo: 0.5 });
    orders.ready = await order({ name: "رنا", status: "PREPARING", startedHoursAgo: 4, ready: true });
    orders.otherBranch = await order({ name: "جود", status: "PREPARING", startedHoursAgo: 5, branch: branchB });
    orders.own = await order({ name: "سدرة", buyer: emp, status: "PREPARING", startedHoursAgo: 3 });
  });

  test("the queue: a quiet «متأخر» badge on late orders only; «متأخر الآن» filters the branch - and every branch for the owner", async ({ page }) => {
    await as(page, fixtures.ownerToken);
    await page.goto(url(branchA, "?tab=active"));
    const row = (id: string) => page.getByTestId(`branch-order-${id}`);
    await expect(row(orders.prepLate.id).getByTestId("bo-row-late")).toContainText("متأخر", { timeout: 30_000 });
    await expect(row(orders.windowLate.id).getByTestId("bo-row-late")).toBeVisible();
    for (const k of ["fresh", "ready"]) await expect(row(orders[k].id).getByTestId("bo-row-late")).toHaveCount(0);
    // the badge stays inside its row
    const badge = (await row(orders.prepLate.id).getByTestId("bo-row-late").boundingBox())!;
    const rb = (await row(orders.prepLate.id).boundingBox())!;
    expect(badge.x).toBeGreaterThanOrEqual(rb.x - 1);
    expect(badge.x + badge.width).toBeLessThanOrEqual(rb.x + rb.width + 1);

    const late = page.getByTestId("bo-late");
    await expect(late.locator("xpath=..")).toContainText("متأخر الآن (");
    await late.check();
    await expect(page).toHaveURL(/late=1/);
    await expect(row(orders.prepLate.id)).toBeVisible({ timeout: 30_000 });
    await expect(row(orders.windowLate.id)).toBeVisible();
    await expect(row(orders.own.id)).toBeVisible();
    for (const k of ["fresh", "ready"]) await expect(row(orders[k].id)).toHaveCount(0);
    await expect(row(orders.otherBranch.id)).toHaveCount(0);
    expect(await axe(page)).toEqual([]);

    // the owner, «كل الفروع»: branch B's late order too
    await page.goto(url(branchA, "?scope=all&late=1"));
    await expect(row(orders.otherBranch.id)).toBeVisible({ timeout: 30_000 });
    await expect(row(orders.prepLate.id)).toBeVisible();
    await expect(row(orders.fresh.id)).toHaveCount(0);
  });

  test("the employee records a delay reason with the keyboard: since when and why, required and 10+ characters, Escape closes; then the owner adds one - the latest shows, every reason stays in the history", async ({ page }) => {
    await as(page, emp.token);
    await page.goto(url(branchA, `?order=${orders.prepLate.id}`));
    const sec = page.getByTestId("bo-delay");
    await expect(sec.getByTestId("bo-detail-late")).toContainText("متأخر منذ", { timeout: 30_000 });
    await expect(sec.getByTestId("bo-delay-causes")).toHaveText("قيد التجهيز منذ أكثر من ساعتين ولم يُعلَن جاهزاً.");
    await expect(sec.getByTestId("bo-delay-latest")).toContainText("لم يُسجَّل سبب للتأخير بعد.");
    // only here - not in «إجراءات أخرى»
    const more = page.getByTestId("bo-more");
    if (await more.count()) {
      await more.click();
      await expect(page.locator("#bo-more-menu")).toBeVisible();
      await expect(page.locator("#bo-more-menu").getByText("تسجيل سبب التأخير")).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    const open = sec.getByTestId("bo-delay-open");
    await open.focus();
    await page.keyboard.press("Enter");
    const input = sec.getByTestId("bo-delay-input");
    await expect(input).toBeFocused();
    await expect(sec.getByLabel("سبب التأخير")).toBeVisible();
    expect(await axe(page)).toEqual([]);
    // Escape closes and gives the focus back
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    // too short
    await page.keyboard.type("تأخير");
    await sec.getByTestId("bo-delay-save").click();
    await expect(sec.getByTestId("bo-delay-error")).toHaveText("السبب قصير: 10 أحرف على الأقل.");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toBeFocused();
    await input.fill("نفد المقاس M ونجلبه من فرع جنين");
    await sec.getByTestId("bo-delay-save").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("bo-notice")).toHaveText("سُجّل سبب التأخير.", { timeout: 30_000 });
    await expect(sec.getByTestId("bo-delay-latest-text")).toHaveText("نفد المقاس M ونجلبه من فرع جنين");
    await expect(sec.getByTestId("bo-delay-latest")).toContainText("سدرة موظفة · موظفة");
    const tl = page.getByTestId("bo-timeline");
    await expect(tl.locator('[data-kind="delay_reason"]')).toHaveCount(1);
    await expect(tl.locator('[data-kind="delay_reason"]')).toContainText("السبب: نفد المقاس M ونجلبه من فرع جنين");
    expect(await page.locator("body").innerText()).not.toContain(orders.prepLate.code!);

    // the owner adds a second: the latest is hers, both stay in the history
    await as(page, fixtures.ownerToken);
    await page.goto(url(branchA, `?order=${orders.prepLate.id}`));
    await page.getByTestId("bo-delay-open").click({ timeout: 30_000 });
    await page.getByTestId("bo-delay-input").fill("وصلت القطعة، يُجهَّز الطلب الآن");
    await page.getByTestId("bo-delay-save").click();
    await expect(page.getByTestId("bo-delay-latest-text")).toHaveText("وصلت القطعة، يُجهَّز الطلب الآن", { timeout: 30_000 });
    await expect(page.getByTestId("bo-delay-latest")).toContainText("المالكة");
    await expect(page.getByTestId("bo-delay-count")).toHaveText("2 أسباب مسجّلة - كلها في السجل أدناه.");
    await expect(page.getByTestId("bo-timeline").locator('[data-kind="delay_reason"]')).toHaveCount(2);
    expect(await axe(page)).toEqual([]);
  });

  test("her own late order: the badge, but no delay button and no action - a colleague or the owner records it", async ({ page }) => {
    await as(page, emp.token);
    await page.goto(url(branchA, `?order=${orders.own.id}`));
    await expect(page.getByTestId("bo-detail-late")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("bo-delay-open")).toHaveCount(0);
    await expect(page.getByTestId("bo-own-blocked")).toBeVisible();
    // the window cause, on a new order
    await page.goto(url(branchA, `?order=${orders.windowLate.id}`));
    await expect(page.getByTestId("bo-delay-causes")).toHaveText("بدأت نافذة التوصيل والطلب غير جاهز بعد.", { timeout: 30_000 });
    await expect(page.getByTestId("bo-delay-open")).toBeVisible();
    // a ready order: no delay section at all
    await page.goto(url(branchA, `?order=${orders.ready.id}`));
    await expect(page.getByTestId("bo-detail-status")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("bo-delay")).toHaveCount(0);
  });

  test("a phone: the badge and the delay form fit, no sideways scroll; English / LTR; axe", async ({ page }) => {
    await as(page, emp.token, { width: 390, height: 844 });
    await page.goto(url(branchA, "?late=1"));
    await expect(page.getByTestId(`branch-order-${orders.windowLate.id}`).getByTestId("bo-row-late")).toBeVisible({ timeout: 30_000 });
    await expectNoHorizontalOverflow(page);
    await page.getByTestId(`branch-order-${orders.windowLate.id}`).click();
    await page.getByTestId("bo-delay-open").click({ timeout: 30_000 });
    await expect(page.getByTestId("bo-delay-input")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const box = (await page.getByTestId("bo-delay-form").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(await axe(page)).toEqual([]);

    await prisma.user.update({ where: { id: emp.id }, data: { languagePref: "en" } });
    try {
      await page.setViewportSize({ width: 1360, height: 1000 });
      await page.evaluate(() => localStorage.setItem("finalpro_lang_pref", "en"));
      await page.goto(url(branchA, `?order=${orders.prepLate.id}`));
      await expect(page.locator("html")).toHaveAttribute("dir", "ltr", { timeout: 30_000 });
      await expect(page.getByTestId("bo-detail-late")).toContainText("Running late for");
      await expect(page.getByTestId("bo-delay-causes")).toHaveText("Preparing for over two hours and not marked ready.");
      await expect(page.getByTestId("bo-delay-open")).toHaveText("Record delay reason");
      await expect(page.getByTestId("bo-late").locator("xpath=..")).toContainText("Late now (");
      await expect(page.getByTestId(`branch-order-${orders.prepLate.id}`).getByTestId("bo-row-late")).toContainText("Late ·");
      await expectNoHorizontalOverflow(page);
      expect(await axe(page)).toEqual([]);
    } finally {
      await prisma.user.update({ where: { id: emp.id }, data: { languagePref: "ar" } });
      await page.evaluate(() => localStorage.setItem("finalpro_lang_pref", "ar"));
    }
  });
});
