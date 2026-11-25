"use client";

import { useEffect, useState } from "react";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import { fetchLossReport, monthRange, type LossReport } from "@/lib/stockTools";
import { fillSt } from "@/lib/stockToolsText";
import "@/lib/branchStockText";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { LogItem } from "./StockLogView";

type Period = "this" | "last" | "custom";

/**
 * «تقرير الفقد» (2026-11-26, owner only): for a chosen period and this branch
 * or every branch - damage, loss, the count differences (short / over) and
 * the non-sale taking-out by category, in PIECES only (no cost, no money),
 * corrections netted, then the movements behind them, each linking to its
 * line.
 */
export default function LossReportView({
  vendorId,
  branchId,
  branches,
}: {
  vendorId: string;
  branchId: string;
  branches: { id: string; name: string }[];
}) {
  const t = useT();
  const lang = useLang();
  const onExpired = useSessionExpiredRedirect();
  const [period, setPeriod] = useState<Period>("this");
  const [custom, setCustom] = useState(monthRange("this"));
  const [scopeKey, setScopeKey] = useState<"branch" | "all">("branch");
  const range = period === "custom" ? custom : monthRange(period);
  const badRange = Boolean(range.from && range.to && range.from > range.to);
  const key = JSON.stringify([range.from, range.to, scopeKey]);
  const [res, setRes] = useState<{ key: string; report: LossReport | null; error: string | null } | null>(null);
  const report = res?.key === key ? res.report : null;
  const error = badRange ? "st.err.dates" : res?.key === key ? res.error : null;

  useEffect(() => {
    if (badRange) return;
    let live = true;
    const [from, to] = JSON.parse(key) as [string, string, string];
    fetchLossReport(vendorId, { from, to, branch: scopeKey === "branch" ? branchId : null }).then(
      (r) => live && setRes({ key, report: r, error: null }),
      (err: unknown) => {
        if (!live) return;
        if (isUnauthorized(err)) return onExpired();
        setRes({
          key,
          report: null,
          error: err instanceof ApiError && err.status === 403 ? "st.loss.owner_only" : err instanceof ApiError && err.code?.startsWith("INVALID_DATE") ? "st.err.dates" : "st.err.load",
        });
      },
    );
    return () => {
      live = false;
    };
  }, [vendorId, branchId, scopeKey, key, badRange, onExpired]);

  const tt = report?.totals;
  const card = (key: string, value: number | undefined, testId: string, tone = "") => (
    <div className={`st-card${tone}`} data-testid={testId}>
      <b>{value ?? "–"}</b>
      <span>{t(key)}</span>
    </div>
  );
  return (
    <section className="st-view" aria-labelledby="st-loss-title" data-testid="stock-loss">
      <h2 id="st-loss-title" className="st-title">{t("st.loss.title")}</h2>
      <p className="st-hint">{t("st.loss.lead")}</p>
      <div className="st-filters">
        <fieldset className="st-seg">
          <legend className="visually-hidden">{t("st.scope")}</legend>
          {(["branch", "all"] as const).map((k) => (
            <label key={k} className={`st-seg-opt${scopeKey === k ? " is-on" : ""}`}>
              <input type="radio" name="st-loss-scope" checked={scopeKey === k} onChange={() => setScopeKey(k)} data-testid={`stock-loss-scope-${k}`} />
              {t(`st.scope.${k}`)}
            </label>
          ))}
        </fieldset>
        <fieldset className="st-seg">
          <legend className="visually-hidden">{t("st.from")}</legend>
          {(["this", "last", "custom"] as const).map((p) => (
            <label key={p} className={`st-seg-opt${period === p ? " is-on" : ""}`}>
              <input type="radio" name="st-loss-period" checked={period === p} onChange={() => setPeriod(p)} data-testid={`stock-loss-period-${p}`} />
              {t(p === "this" ? "st.loss.this_month" : p === "last" ? "st.loss.last_month" : "st.loss.custom")}
            </label>
          ))}
        </fieldset>
        {period === "custom" && (
          <>
            <label className="st-field">
              <span>{t("st.from")}</span>
              <input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} data-testid="stock-loss-from" />
            </label>
            <label className="st-field">
              <span>{t("st.to")}</span>
              <input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} data-testid="stock-loss-to" />
            </label>
          </>
        )}
        <p className="st-period" dir="ltr">{range.from} → {range.to}</p>
      </div>
      {error && <p className="sk-error" role="alert">{t(error)}</p>}
      {!report && !error && <div className="skeleton" style={{ height: 200, width: "100%" }} />}
      {report && tt && (
        <>
          <div className="st-cards" data-testid="stock-loss-totals">
            {card("st.loss.damage", tt.damage, "stock-loss-damage")}
            {card("st.loss.loss", tt.loss, "stock-loss-loss")}
            {card("st.loss.count_short", tt.count_short, "stock-loss-count-short")}
            {card("st.loss.count_over", tt.count_over, "stock-loss-count-over")}
            {card("st.loss.taken_out", tt.taken_out, "stock-loss-taken-out")}
            {card("st.loss.net", tt.net_pieces, "stock-loss-net", " is-main")}
          </div>
          <p className="st-hint">{t("st.loss.net_hint")}</p>
          <section className="st-sub" aria-labelledby="st-loss-cats">
            <h3 id="st-loss-cats" className="st-subtitle">{t("st.loss.by_category")}</h3>
            {report.taken_out_by_category.length === 0 ? (
              <p className="st-note">{t("st.loss.none")}</p>
            ) : (
              <ul className="st-cats" data-testid="stock-loss-categories">
                {report.taken_out_by_category.map((c) => (
                  <li key={c.category} data-category={c.category}>
                    <span>{c.category === "UNCLASSIFIED" ? t("st.loss.UNCLASSIFIED") : t(`sk.out.${c.category}`)}</span>
                    <b>{fillSt(t("st.loss.pieces"), { n: c.pieces })}</b>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="st-sub" aria-labelledby="st-loss-lines">
            <h3 id="st-loss-lines" className="st-subtitle">{fillSt(t("st.loss.lines"), { n: tt.lines })}</h3>
            {report.items.length === 0 ? (
              <p className="st-note" data-testid="stock-loss-empty">{t("st.loss.empty")}</p>
            ) : (
              <ol className="st-log" data-testid="stock-loss-list">
                {report.items.map((m) => (
                  <LogItem key={m.id} m={m} vendorId={vendorId} showBranch={scopeKey === "all" || branches.length > 1} lang={lang} t={t} />
                ))}
              </ol>
            )}
            {report.truncated && <p className="st-hint">{t("st.loss.truncated")}</p>}
          </section>
        </>
      )}
    </section>
  );
}
