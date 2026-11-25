"use client";

import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { LabelBarcode } from "@/components/pos/BarcodeVisual";
import { isUnauthorized } from "@/lib/apiErrors";
import { fetchLine, type StockLineDetail } from "@/lib/branchStock";
import { fillSt } from "@/lib/stockToolsText";
import "@/lib/stockToolsText";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import "@/components/branch-stock/branchStock.css";
import "@/components/branch-stock/tools/stockTools.css";

const MAX_LABELS = 500;
/** An A4 sheet: 4 columns x 9 rows of 50 x 30 mm labels (36 a page) - the store's existing label sheet. */
const A4_PER_PAGE = 36;
type Size = "a4" | "thermal";
const noSubscribe = () => () => {};

/**
 * «ملصقات الاستلام» (2026-11-26): the labels of ONE colour x size just
 * received, `?n=` copies (the received quantity by default, editable here).
 * Each label: the product's existing barcode (the store's own barcode
 * system - never a new one), the line's name, colour, size and the store's
 * name. Never a price, a cost, an order or any pickup code. The same 50 x 30
 * mm label and A4 / thermal sheet as «طباعة ملصقات»; a bare page (AppShell
 * renders /print/* without the store header), opened in the same tab (the
 * store workspace lives in this tab only); the system's print dialog only.
 */
export default function StockLabelsPage() {
  const { vendorId, branchId, variantId } = useParams<{ vendorId: string; branchId: string; variantId: string }>();
  const sp = useSearchParams();
  const router = useRouter();
  const t = useT();
  const lang = useLang();
  const onExpired = useSessionExpiredRedirect();
  const [line, setLine] = useState<StockLineDetail | null>(null);
  const [error, setError] = useState(false);
  const initial = Math.min(MAX_LABELS, Math.max(1, Number(sp.get("n")) || 1));
  const [copies, setCopies] = useState(String(initial));
  const [size, setSize] = useState<Size>("a4");
  const canPortal = useSyncExternalStore(noSubscribe, () => true, () => false);

  useEffect(() => {
    let live = true;
    fetchLine(vendorId, branchId, variantId).then(
      (l) => live && setLine(l),
      (err: unknown) => {
        if (!live) return;
        if (isUnauthorized(err)) return onExpired();
        setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [vendorId, branchId, variantId, onExpired]);

  const n = Math.min(MAX_LABELS, Math.max(0, Number(copies) || 0));
  const name = line ? (lang === "en" && line.title_en ? line.title_en : line.title_ar) : "";
  const variant = line ? [lang === "en" ? (line.color_name_en ?? line.color_name_ar) : line.color_name_ar, line.size_label].filter(Boolean).join(" · ") : "";
  const pages = useMemo(() => {
    const per = size === "a4" ? A4_PER_PAGE : 1;
    const out: number[][] = [];
    for (let i = 0; i < n; i += per) out.push(Array.from({ length: Math.min(per, n - i) }, (_, k) => i + k));
    return out;
  }, [n, size]);
  const stockHref = `/vendor/${encodeURIComponent(vendorId)}/branches/${encodeURIComponent(branchId)}/stock?variant=${encodeURIComponent(variantId)}`;
  function back() {
    if (window.history.length > 1) router.back();
    else router.replace(stockHref);
  }

  const label = (key: string, testId: string) =>
    line?.label ? (
      <article key={key} className="lb-label st-lb" data-testid={testId}>
        {line.store_name && <span className="st-lb-store" dir="auto">{line.store_name}</span>}
        <span className="lb-name" dir="auto">{name}</span>
        {variant && <span className="st-lb-variant" dir="auto">{variant}</span>}
        <LabelBarcode code={line.label.display_code} format={line.label.format} heightMm={9} />
        <span className="lb-digits" dir="ltr">{line.label.display_code}</span>
      </article>
    ) : null;
  const sheet = (testId: string, labelTestId: string) => (
    <div className={`lb-sheet lb-sheet-${size}`} data-testid={testId}>
      {pages.map((page, p) => (
        <div key={p} className={`lb-page lb-page-${size}`}>
          {page.map((i) => label(`${p}-${i}`, labelTestId))}
        </div>
      ))}
    </div>
  );

  return (
    <div className="st-print" data-testid="stock-labels-page">
      <style>{`@media print { @page { ${size === "thermal" ? "size: 50mm 30mm; margin: 0;" : "size: A4; margin: 0;"} } }`}</style>
      <div className="st-print-bar lb-noprint" role="group" aria-label={t("st.labels.title")}>
        <button type="button" className="sk-btn sk-btn-quiet" onClick={back} data-testid="stock-labels-back">
          <span aria-hidden="true">‹</span> {t("st.labels.back")}
        </button>
        <h1 className="st-title">{t("st.labels.title")}</h1>
      </div>
      {error && <p className="sk-error" role="alert">{t("st.labels.error")}</p>}
      {!line && !error && <div className="skeleton" style={{ height: 160, width: "100%" }} />}
      {line && !line.label && <p className="st-note" role="status" data-testid="stock-labels-no-barcode">{t("st.labels.no_barcode")}</p>}
      {line?.label && (
        <>
          <div className="st-filters lb-noprint">
            <label className="st-field">
              <span>{t("st.labels.count")}</span>
              <input inputMode="numeric" dir="ltr" value={copies} onChange={(e) => setCopies(e.target.value.replace(/\D/g, "").slice(0, 3))} data-testid="stock-labels-count" />
            </label>
            <fieldset className="st-seg">
              <legend className="visually-hidden">{t("st.labels.size")}</legend>
              {(["a4", "thermal"] as const).map((s) => (
                <label key={s} className={`st-seg-opt${size === s ? " is-on" : ""}`}>
                  <input type="radio" name="st-lb-size" checked={size === s} onChange={() => setSize(s)} data-testid={`stock-labels-size-${s}`} />
                  {t(`st.labels.${s}`)}
                </label>
              ))}
            </fieldset>
            <button type="button" className="sk-btn sk-btn-primary" disabled={n === 0} onClick={() => window.print()} data-testid="stock-labels-print">
              {fillSt(t("st.labels.print_n"), { n })}
            </button>
          </div>
          <p className="st-hint lb-noprint">{t("st.labels.note")}</p>
          <section className="lb-preview-pages lb-noprint" data-testid="stock-labels-preview">{sheet("stock-labels-preview-sheet", "stock-label-preview")}</section>
          {canPortal && createPortal(<div className="lb-print-root" aria-hidden="true">{sheet("stock-labels-sheet", "stock-label")}</div>, document.body)}
        </>
      )}
    </div>
  );
}
