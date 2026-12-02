# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: admin-collections-pd5b.spec.ts >> PD-5b.3: platform collections admin >> Arabic and English, desktop and phone: no sideways scroll
- Location: ..\..\FINALPRO-v1-local\apps\web\e2e\admin-collections-pd5b.spec.ts:149:7

# Error details

```
Error: sideways overflow on /admin/collections/d7993520-1d95-4182-816f-9dc3ea118257 (rtl, 360x760)

expect(received).toEqual(expected) // deep equality

- Expected  -  1
+ Received  + 16

- Array []
+ Array [
+   "the layout was widened: innerWidth 399px on a 360px screen",
+   "html scrolls sideways: scrollWidth 399px > 360px",
+   "body scrolls sideways: scrollWidth 399px > 360px",
+   "header.admin-topbar-module__btZUMq__topbar is outside the screen: left 39px, right 399px (screen 0-360px, position sticky)",
+   "div.admin-topbar-module__btZUMq__topbarInner is outside the screen: left 39px, right 399px (screen 0-360px, position static)",
+   "a.admin-topbar-module__btZUMq__brand is outside the screen: left 299px, right 383px (screen 0-360px, position static)",
+   "img.admin-topbar-module__btZUMq__brandLogo is outside the screen: left 343px, right 383px (screen 0-360px, position static)",
+   "main.app-main.admin-topbar-module__btZUMq__main is outside the screen: left 39px, right 399px (screen 0-360px, position static)",
+   "div.admin-shell-module__5aLNIG__root.admin-shell-module__5aLNIG__framed is outside the screen: left 39px, right 399px (screen 0-360px, position static)",
+   "aside.admin-shell-module__5aLNIG__sidebar is outside the screen: left 55px, right 383px (screen 0-360px, position static)",
+   "div.admin-shell-module__5aLNIG__content is outside the screen: left 55px, right 383px (screen 0-360px, position static)",
+   "div.page-shell is outside the screen: left 55px, right 383px (screen 0-360px, position static)",
+   "div.wide-shell.admin-collections is outside the screen: left 55px, right 383px (screen 0-360px, position static)",
+   "... and 9 more element(s) outside the screen",
+ ]
```

# Test source

```ts
  1  | import { expect, type Page } from "@playwright/test";
  2  | 
  3  | /**
  4  |  * TB-10: the one sideways-overflow check for every spec, phone and desktop,
  5  |  * Arabic (RTL) and English (LTR).
  6  |  *
  7  |  * Why the old `document.documentElement.scrollWidth - window.innerWidth <= 0`
  8  |  * was not enough: in a phone context (`isMobile: true`) Chromium widens the
  9  |  * layout to fit content that is too wide, and `window.innerWidth` grows with
  10 |  * it (360 -> 540 for `body { min-width: 150vw }`), so the difference stays 0
  11 |  * and the check passes while the page really scrolls sideways. Content that
  12 |  * sticks out without widening the document (an absolutely positioned badge,
  13 |  * a fixed bar) never moves `scrollWidth` at all.
  14 |  *
  15 |  * This checks three things against the real screen width
  16 |  * (`document.documentElement.clientWidth`, which stays the device width):
  17 |  *  1. the layout was not widened or zoomed out: `innerWidth` is the
  18 |  *     viewport width and the visual viewport scale is 1;
  19 |  *  2. neither `html` nor `body` scrolls sideways;
  20 |  *  3. no visible element lies outside [0, width] on either side - except
  21 |  *     inside an ancestor that scrolls or clips sideways (`overflow-x` other
  22 |  *     than `visible`: a size-guide table in its own frame, a scrolling rail),
  23 |  *     where that is the intended design. Hidden elements (display none,
  24 |  *     visibility hidden, opacity 0) and 1px screen-reader-only elements are
  25 |  *     ignored.
  26 |  * A failure lists the offending elements and their left/right edges.
  27 |  */
  28 | export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  29 |   const viewport = page.viewportSize();
  30 |   if (!viewport) throw new Error("expectNoHorizontalOverflow needs a page with a fixed viewport");
  31 |   await page.evaluate(() => document.fonts.ready);
  32 |   const report = await page.evaluate((viewportWidth) => {
  33 |     const html = document.documentElement;
  34 |     const width = html.clientWidth;
  35 |     const problems: string[] = [];
  36 |     const scale = window.visualViewport?.scale ?? 1;
  37 |     if (Math.abs(scale - 1) > 0.001) problems.push(`the page is zoomed out (visual viewport scale ${scale.toFixed(3)})`);
  38 |     if (window.innerWidth !== viewportWidth) problems.push(`the layout was widened: innerWidth ${window.innerWidth}px on a ${viewportWidth}px screen`);
  39 |     if (width > viewportWidth) problems.push(`clientWidth ${width}px is wider than the ${viewportWidth}px screen`);
  40 |     if (html.scrollWidth > width) problems.push(`html scrolls sideways: scrollWidth ${html.scrollWidth}px > ${width}px`);
  41 |     if (document.body.scrollWidth > width) problems.push(`body scrolls sideways: scrollWidth ${document.body.scrollWidth}px > ${width}px`);
  42 | 
  43 |     const clippedByAncestor = (el: Element): boolean => {
  44 |       for (let p = el.parentElement; p && p !== document.body && p !== html; p = p.parentElement) {
  45 |         if (getComputedStyle(p).overflowX !== "visible") return true;
  46 |       }
  47 |       return false;
  48 |     };
  49 |     const describe = (el: Element): string => {
  50 |       const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join(".") : "";
  51 |       const testId = el.getAttribute("data-testid");
  52 |       return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls ? `.${cls}` : ""}${testId ? `[data-testid=${testId}]` : ""}`;
  53 |     };
  54 |     let outside = 0;
  55 |     for (const el of Array.from(document.body.querySelectorAll("*"))) {
  56 |       const style = getComputedStyle(el);
  57 |       if (style.display === "none" || style.visibility !== "visible" || Number(style.opacity) === 0) continue;
  58 |       const rect = el.getBoundingClientRect();
  59 |       if (rect.width <= 1 || rect.height <= 1) continue;
  60 |       if (rect.left >= -1 && rect.right <= width + 1) continue;
  61 |       if (clippedByAncestor(el)) continue;
  62 |       outside += 1;
  63 |       if (outside <= 10) {
  64 |         problems.push(`${describe(el)} is outside the screen: left ${Math.round(rect.left)}px, right ${Math.round(rect.right)}px (screen 0-${width}px, position ${style.position})`);
  65 |       }
  66 |     }
  67 |     if (outside > 10) problems.push(`... and ${outside - 10} more element(s) outside the screen`);
  68 |     return { problems, dir: getComputedStyle(html).direction, url: location.pathname + location.search };
  69 |   }, viewport.width);
  70 | 
  71 |   expect(
  72 |     report.problems,
  73 |     `sideways overflow on ${report.url} (${report.dir}, ${viewport.width}x${viewport.height})`,
> 74 |   ).toEqual([]);
     |     ^ Error: sideways overflow on /admin/collections/d7993520-1d95-4182-816f-9dc3ea118257 (rtl, 360x760)
  75 | }
  76 | 
```