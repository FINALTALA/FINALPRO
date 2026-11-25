"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import { exactTime } from "@/lib/branchOrders";
import { fillSk } from "@/lib/branchStockText";
import { LOG_REASONS, downloadLogCsv, fetchLog, type LogFilters, type LogRow, type LogScope } from "@/lib/stockTools";
import { fillSt } from "@/lib/stockToolsText";
import type { Lang } from "@/lib/i18n";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";

const EMPTY: LogFilters = { from: "", to: "", reason: "", q: "" };

/**
 * «سجل الحركات» of the stock (2026-11-26): every movement of this branch -
 * or, for the owner, of every branch or another one - with the period, the
 * reason and a search, newest first, and «تصدير CSV» of exactly these
 * filters (the server builds the file; quantities only). An employee has no
 * scope choice: her branch, and the server refuses anything else.
 */
export default function StockLogView({
  vendorId,
  branchId,
  isOwner,
  branches,
}: {
  vendorId: string;
  branchId: string;
  isOwner: boolean;
  branches: { id: string; name: string }[];
}) {
  const t = useT();
  const lang = useLang();
  const onExpired = useSessionExpiredRedirect();
  const [draft, setDraft] = useState<LogFilters>(EMPTY);
  const [filters, setFilters] = useState<LogFilters>(EMPTY);
  /** owner: "branch" = this branch, "all" = every branch */
  const [scopeKey, setScopeKey] = useState<"branch" | "all">("branch");
  /** the last answer, with the query it answers (loading = a different query) */
  const [res, setRes] = useState<{ key: string; rows: LogRow[]; cursor: string | null; error: string | null } | null>(null);
  const [extraError, setExtraError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const scope: LogScope = isOwner && scopeKey === "all" ? { kind: "store", branch: null } : { kind: "branch" };
  const key = JSON.stringify([filters, scopeKey, isOwner]);
  const rows = res?.key === key ? res.rows : null;
  const cursor = res?.key === key ? res.cursor : null;
  const error = extraError ?? (res?.key === key ? res.error : null);

  const errKey = (err: unknown) => {
    if (err instanceof ApiError && (err.code === "INVALID_DATE_RANGE" || err.code === "INVALID_DATE")) return "st.err.dates";
    if (err instanceof ApiError && err.status === 403) return "st.err.forbidden";
    return "st.err.load";
  };
  useEffect(() => {
    let live = true;
    const s: LogScope = isOwner && scopeKey === "all" ? { kind: "store", branch: null } : { kind: "branch" };
    fetchLog(vendorId, branchId, s, filters).then(
      (r) => live && setRes({ key, rows: r.items, cursor: r.next_cursor, error: null }),
      (err: unknown) => {
        if (!live) return;
        if (isUnauthorized(err)) return onExpired();
        setRes({ key, rows: [], cursor: null, error: errKey(err) });
      },
    );
    return () => {
      live = false;
    };
  }, [vendorId, branchId, filters, scopeKey, isOwner, key, onExpired]);

  async function more() {
    if (!cursor) return;
    setBusy(true);
    try {
      const r = await fetchLog(vendorId, branchId, scope, filters, cursor);
      setRes((x) => (x && x.key === key ? { ...x, rows: [...x.rows, ...r.items], cursor: r.next_cursor } : x));
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setExtraError(errKey(err));
    } finally {
      setBusy(false);
    }
  }
  async function exportCsv() {
    setExporting(true);
    setExtraError(null);
    try {
      await downloadLogCsv(vendorId, branchId, scope, filters, lang);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "401") return onExpired();
      setExtraError(code === "EXPORT_TOO_LARGE" ? "st.export_too_large" : code.startsWith("INVALID_DATE") ? "st.err.dates" : "st.export_failed");
    } finally {
      setExporting(false);
    }
  }
  function apply(e?: React.FormEvent) {
    e?.preventDefault();
    if (draft.from && draft.to && draft.from > draft.to) return setExtraError("st.err.dates");
    setExtraError(null);
    setFilters({ ...draft });
  }

  return (
    <section className="st-view" aria-labelledby="st-log-title" data-testid="stock-log">
      <h2 id="st-log-title" className="st-title">{t("st.view.log")}</h2>
      <form className="st-filters" onSubmit={apply} data-testid="stock-log-filters">
        {isOwner && (
          <fieldset className="st-seg">
            <legend className="visually-hidden">{t("st.scope")}</legend>
            {(["branch", "all"] as const).map((k) => (
              <label key={k} className={`st-seg-opt${scopeKey === k ? " is-on" : ""}`}>
                <input type="radio" name="st-log-scope" checked={scopeKey === k} onChange={() => setScopeKey(k)} data-testid={`stock-log-scope-${k}`} />
                {t(`st.scope.${k}`)}
              </label>
            ))}
          </fieldset>
        )}
        <label className="st-field">
          <span>{t("st.from")}</span>
          <input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} data-testid="stock-log-from" />
        </label>
        <label className="st-field">
          <span>{t("st.to")}</span>
          <input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} data-testid="stock-log-to" />
        </label>
        <label className="st-field">
          <span>{t("st.reason")}</span>
          <select value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} data-testid="stock-log-reason">
            <option value="">{t("st.reason.all")}</option>
            {LOG_REASONS.map((r) => (
              <option key={r} value={r}>{t(`sk.reason.${r}`)}</option>
            ))}
          </select>
        </label>
        <label className="st-field st-field-grow">
          <span>{t("st.search")}</span>
          <input type="search" value={draft.q} maxLength={60} placeholder={t("st.search_ph")} onChange={(e) => setDraft({ ...draft, q: e.target.value })} data-testid="stock-log-q" />
        </label>
        <div className="st-filter-actions">
          <button type="submit" className="sk-btn sk-btn-quiet" data-testid="stock-log-apply">{t("st.search")}</button>
          <button type="button" className="sk-btn sk-btn-primary" disabled={exporting} aria-busy={exporting} onClick={() => void exportCsv()} data-testid="stock-log-export">
            {exporting ? t("st.exporting") : t("st.export")}
          </button>
        </div>
      </form>
      <p className="st-hint">{t("st.export_hint")}</p>
      {error && <p className="sk-error" role="alert">{t(error)}</p>}
      {!rows && <div className="skeleton" style={{ height: 200, width: "100%" }} />}
      {rows && rows.length === 0 && !error && <p className="st-note" data-testid="stock-log-empty">{t("st.log.empty")}</p>}
      {rows && rows.length > 0 && (
        <ol className="st-log" data-testid="stock-log-list">
          {rows.map((m) => (
            <LogItem key={m.id} m={m} vendorId={vendorId} showBranch={scope.kind === "store" || branches.length > 1} lang={lang} t={t} />
          ))}
        </ol>
      )}
      {cursor && (
        <button type="button" className="sk-btn sk-btn-quiet" disabled={busy} aria-busy={busy} onClick={() => void more()} data-testid="stock-log-more">
          {t("st.more")}
        </button>
      )}
    </section>
  );
}

export function lineName(m: { title_ar: string; title_en: string; color_name_ar: string | null; color_name_en: string | null; size_label: string | null }, lang: Lang) {
  const title = lang === "en" && m.title_en ? m.title_en : m.title_ar;
  const colour = lang === "en" ? (m.color_name_en ?? m.color_name_ar) : m.color_name_ar;
  return { title, variant: [colour, m.size_label].filter(Boolean).join(" · ") };
}

export function LogItem({ m, vendorId, showBranch, lang, t }: { m: LogRow; vendorId: string; showBranch: boolean; lang: Lang; t: (k: string) => string }) {
  const { title, variant } = lineName(m, lang);
  const signed = m.delta > 0 ? `+${m.delta}` : String(m.delta);
  const ref = m.reference;
  const actor =
    m.actor.kind === "system" ? t("sk.actor.system") : m.actor.kind === "customer" ? t("sk.actor.customer") : [m.actor.name, m.actor.role ? t(`sk.actor.${m.actor.role}`) : null].filter(Boolean).join(" · ") || "—";
  return (
    <li className="st-log-row" data-testid="stock-log-row" data-reason={m.reason}>
      <span className={`sk-delta ${m.delta > 0 ? "is-in" : "is-out"}`} dir="ltr">{signed}</span>
      <div className="st-log-body">
        <p className="st-log-what">
          <Link href={`/vendor/${vendorId}/branches/${m.branch.id}/stock?variant=${m.offer_variant_id}`} className="sk-link" title={t("st.open_line")}>
            <bdi>{title}</bdi>
          </Link>
          {variant && <span className="sk-muted" dir="auto"> · {variant}</span>}
          {showBranch && <span className="st-branch"> · {m.branch.name}</span>}
        </p>
        <p className="st-log-meta">
          <strong>{t(`sk.reason.${m.reason}`)}</strong>
          {m.out_category && <span> · {t(`sk.out.${m.out_category}`)}</span>}
          <span className="sk-muted"> · {t("st.after")}: <bdi>{m.resulting_quantity}</bdi></span>
          {(m.shortage_after ?? 0) > 0 && <span className="sk-ledger-short"> · {fillSt(t("st.short_after"), { n: m.shortage_after ?? 0 })}</span>}
        </p>
        <p className="sk-muted st-log-who">
          <span dir="auto">{actor}</span>
          {ref && (
            <>
              {" · "}
              <bdi>{fillSk(t(`st.ref.${ref.kind}`), { n: ref.number })}</bdi>
            </>
          )}
          {" · "}
          <bdi>
            <time dateTime={m.at}>{exactTime(m.at, lang)}</time>
          </bdi>
        </p>
        {m.note && <p className="sk-ledger-note" dir="auto">{m.note}</p>}
      </div>
    </li>
  );
}
