"use client";

import { useT } from "@/lib/useLang";
import "@/lib/stockToolsText";

export type StockView = "board" | "log" | "loss" | "count";
export const STOCK_VIEWS: StockView[] = ["board", "log", "loss", "count"];

/**
 * «أدوات المخزون» (2026-11-26): one quiet row of views above the stock page -
 * the board itself, the movement log, the loss report (owner only) and the
 * full count (with «جرد مفتوح» while a draft exists). The view lives in the
 * URL (`?view=`); the board's own URL stays as it was.
 */
export default function StockToolsBar({
  view,
  isOwner,
  countOpen,
  onView,
}: {
  view: StockView;
  isOwner: boolean;
  countOpen: boolean;
  onView: (v: StockView) => void;
}) {
  const t = useT();
  const views = STOCK_VIEWS.filter((v) => v !== "loss" || isOwner);
  return (
    <nav className="st-bar" aria-label={t("st.tools")} data-testid="stock-tools-bar">
      {views.map((v) => (
        <button
          key={v}
          type="button"
          className={`st-bar-btn${view === v ? " is-on" : ""}`}
          aria-current={view === v ? "page" : undefined}
          onClick={() => onView(v)}
          data-testid={`stock-view-${v}`}
        >
          {t(`st.view.${v}`)}
          {v === "count" && countOpen && <span className="st-dot" data-testid="stock-count-open">{t("st.count_open")}</span>}
        </button>
      ))}
    </nav>
  );
}
