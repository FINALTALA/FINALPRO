"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isUnauthorized } from "@/lib/apiErrors";
import {
  durationLabel,
  exactTime,
  fetchHistory,
  relativeTime,
  type HistoryRow,
  type HistoryStep,
  type HistoryWho,
} from "@/lib/branchOrders";
import { fillBo } from "@/lib/branchOrdersText";
import { cancelReasonLabel } from "@/lib/cancelReasons";
import type { Lang } from "@/lib/i18n";
import { orderListLoadError } from "@/lib/orders";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { MethodIcon } from "./OrderDetailView";

/**
 * «سجل الإنجاز» (2026-11-25) - the OWNER's record of finished orders
 * (completed / cancelled) inside «إدارة الطلبات»: this branch by default,
 * «كل الفروع» on request. Every step and «who» is what the system recorded
 * (the server leaves a missing step null - «غير مسجّل» here); durations only
 * between two recorded steps. The shopper as a short name; never a phone or
 * the pickup code. A branch employee never gets here (the board shows a note;
 * the API answers 403).
 */
const NARROW = 760;

export default function OrderHistoryBoard({
  vendorId,
  branchId,
  branchName,
  lang,
  t,
}: {
  vendorId: string;
  branchId: string;
  branchName: string | null;
  lang: Lang;
  t: (k: string) => string;
}) {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const onExpired = useSessionExpiredRedirect();
  const all = sp.get("scope") === "all";
  // the scope radios answer at once; the URL (the real state) follows a moment later
  const [pendingAll, setPendingAll] = useState<boolean | null>(null);
  if (pendingAll !== null && pendingAll === all) setPendingAll(null);
  const shownAll = pendingAll ?? all;
  const selected = sp.get("h");
  // what was loaded, and for which scope (another scope = not loaded yet)
  const loadKey = `${all ? "all" : branchId}`;
  const [data, setData] = useState<{ key: string; rows: HistoryRow[]; cursor: string | null } | null>(null);
  const [failed, setFailed] = useState<{ key: string; text: string } | null>(null);
  const rows = data?.key === loadKey ? data.rows : null;
  const cursor = data?.key === loadKey ? data.cursor : null;
  const error = failed?.key === loadKey ? failed.text : null;
  const [loadingMore, setLoadingMore] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const detailHeadRef = useRef<HTMLHeadingElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < NARROW));
    ro.observe(el);
    setNarrow(el.clientWidth < NARROW);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const mine = ++seq.current;
    const key = all ? "all" : branchId;
    fetchHistory(vendorId, all ? null : branchId)
      .then((p) => {
        if (mine !== seq.current) return;
        setData({ key, rows: p.items, cursor: p.next_cursor });
      })
      .catch((err) => {
        if (mine !== seq.current) return;
        if (isUnauthorized(err)) return onExpired();
        setFailed({ key, text: orderListLoadError(err, lang) });
      });
  }, [vendorId, branchId, all, lang, onExpired]);

  const go = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) p.delete(k);
      else p.set(k, v);
    }
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  const more = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const p = await fetchHistory(vendorId, all ? null : branchId, cursor);
      setData((d) => ({ key: loadKey, rows: [...(d?.key === loadKey ? d.rows : []), ...p.items], cursor: p.next_cursor }));
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setFailed({ key: loadKey, text: orderListLoadError(err, lang) });
    } finally {
      setLoadingMore(false);
    }
  };

  const row = rows?.find((r) => r.id === selected) ?? null;
  useEffect(() => {
    if (row) detailHeadRef.current?.focus();
  }, [row]);
  const detailOnly = narrow && Boolean(row);

  const who = (w: HistoryWho | null): string | null => {
    if (!w) return null;
    if (w.kind === "owner" || w.kind === "employee") {
      const role = t(w.kind === "owner" ? "bo.actor.owner" : "bo.actor.employee");
      return [w.name, role, w.kind === "employee" && all ? w.branch_name : null].filter(Boolean).join(" · ");
    }
    if (w.kind === "unrecorded") return t("bo.actor.unrecorded");
    return t(`bo.hist.who.${w.kind}`);
  };
  const stepLine = (s: HistoryStep | null | undefined) => {
    if (!s?.at) return <span className="bo-muted">{t("bo.hist.not_recorded")}</span>;
    const by = who(s.by);
    return (
      <>
        <time dateTime={s.at}>{exactTime(s.at, lang)}</time>
        {by && <span className="bo-muted" dir="auto"> · {by}</span>}
      </>
    );
  };

  const list = (
    <section className="bo-hist-list" aria-labelledby="bo-hist-title" hidden={detailOnly}>
      <div className="bo-pane-head-row bo-queue-title-row">
        <h2 id="bo-hist-title" className="bo-pane-title">{t("bo.hist.title")}</h2>
        <fieldset className="bo-scope" data-testid="bo-hist-scope">
          <legend className="visually-hidden">{t("bo.scope")}</legend>
          <label className={`bo-scope-opt${!shownAll ? " is-on" : ""}`}>
            <input type="radio" name="bo-hist-scope" checked={!shownAll} onChange={() => { setPendingAll(false); go({ scope: null, h: null }); }} data-testid="bo-hist-scope-branch" />
            <span>{t("bo.scope.branch")}</span>
            {branchName && <span className="bo-scope-name" dir="auto">{branchName}</span>}
          </label>
          <label className={`bo-scope-opt${shownAll ? " is-on" : ""}`}>
            <input type="radio" name="bo-hist-scope" checked={shownAll} onChange={() => { setPendingAll(true); go({ scope: "all", h: null }); }} data-testid="bo-hist-scope-all" />
            <span>{t("bo.scope.all")}</span>
          </label>
        </fieldset>
      </div>
      <p className="bo-muted bo-hist-lead">{t("bo.hist.lead")}</p>
      {error && <div className="error-banner" role="alert">{error}</div>}
      {!rows && !error && <div className="skeleton" style={{ height: 240, width: "100%" }} />}
      {rows && rows.length === 0 && <p className="bo-muted" data-testid="bo-hist-empty">{t("bo.hist.empty")}</p>}
      {rows && rows.length > 0 && (
        <ul className="bo-hist-rows" data-testid="bo-hist-rows">
          {rows.map((r) => {
            const end = r.steps.finished?.at ?? null;
            return (
              <li key={r.id}>
                <button
                  type="button"
                  className={`bo-hist-row${r.id === selected ? " is-selected" : ""}`}
                  aria-current={r.id === selected ? "true" : undefined}
                  onClick={() => go({ h: r.id })}
                  data-testid={`bo-hist-row-${r.id}`}
                >
                  <span className="bo-hist-row-top">
                    <strong>#{r.number}</strong>
                    <span className={`bo-chip is-${r.status.toLowerCase()}`}>{t(`bo.hist.status.${r.status}`)}</span>
                    <span className="bo-row-method"><MethodIcon method={r.fulfilment_method} /><span>{r.fulfilment_method === "PICKUP" ? t("bo.filter.pickup") : t("bo.filter.delivery")}</span></span>
                    {all && <span className="bo-branch" dir="auto">{r.branch_name}</span>}
                  </span>
                  <span className="bo-hist-row-bottom">
                    <span dir="auto">{r.customer_short ?? "—"}</span>
                    {end && <time dateTime={end}>{relativeTime(end, lang)}</time>}
                    {r.durations.total !== null && <span className="bo-muted">{fillBo(t("bo.hist.total"), { d: durationLabel(r.durations.total, lang) })}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {cursor && (
        <button type="button" className="bo-btn bo-btn-quiet" disabled={loadingMore} aria-busy={loadingMore} onClick={() => void more()} data-testid="bo-hist-more">
          {t("bo.hist.more")}
        </button>
      )}
    </section>
  );

  const detail = (
    <section className="bo-hist-detail" aria-labelledby="bo-hist-detail-title" hidden={narrow && !row} data-testid="bo-hist-detail">
      {narrow && row && (
        <button type="button" className="bo-btn bo-btn-quiet bo-back" onClick={() => go({ h: null })} data-testid="bo-hist-back">
          ‹ {t("bo.hist.title")}
        </button>
      )}
      {!row ? (
        <p className="bo-muted">{t("bo.hist.select")}</p>
      ) : (
        <>
          <h3 id="bo-hist-detail-title" ref={detailHeadRef} tabIndex={-1} className="bo-detail-title">
            {fillBo(t("bo.order_n"), { n: row.number })}{" "}
            <span className={`bo-chip is-${row.status.toLowerCase()}`}>{t(`bo.hist.status.${row.status}`)}</span>
          </h3>
          <p className="bo-muted">
            <span dir="auto">{row.branch_name}</span> · {row.fulfilment_method === "PICKUP" ? t("bo.filter.pickup") : t("bo.filter.delivery")} · {row.payment_method === "COD" ? t("bo.pay.cod") : t("bo.pay.online")} · <span dir="auto">{row.customer_short ?? "—"}</span>
          </p>
          <h4 className="bo-label">{t("bo.hist.steps")}</h4>
          <ol className="bo-hist-steps" data-testid="bo-hist-steps">
            <li><span className="bo-hist-step-name">{t("bo.hist.step.created")}</span><span>{stepLine(row.steps.created)}</span></li>
            <li><span className="bo-hist-step-name">{t("bo.hist.step.preparation_started")}</span><span>{stepLine(row.steps.preparation_started)}</span></li>
            <li><span className="bo-hist-step-name">{t("bo.hist.step.ready")}</span><span>{stepLine(row.steps.ready)}</span></li>
            {row.fulfilment_method === "DELIVERY" && (
              <li><span className="bo-hist-step-name">{t("bo.hist.step.sent")}</span><span>{stepLine(row.steps.sent)}</span></li>
            )}
            {row.outcome === "completed" && (
              <li><span className="bo-hist-step-name">{t(`bo.hist.step.handed_over.${row.fulfilment_method}`)}</span><span>{stepLine(row.steps.handed_over)}</span></li>
            )}
            <li data-testid="bo-hist-finished"><span className="bo-hist-step-name">{t(`bo.hist.step.finished.${row.outcome}`)}</span><span>{stepLine(row.steps.finished)}</span></li>
          </ol>
          <h4 className="bo-label">{t("bo.hist.durations")}</h4>
          <dl className="bo-hist-durations" data-testid="bo-hist-durations">
            {(["to_preparation", "preparation_to_ready", "ready_to_finished", "total"] as const).map((k) => (
              <div key={k}>
                <dt>{t(`bo.hist.d.${k}`)}</dt>
                <dd>{row.durations[k] !== null ? durationLabel(row.durations[k]!, lang) : <span className="bo-muted">{t("bo.hist.d.none")}</span>}</dd>
              </div>
            ))}
          </dl>
          {row.cancellation && (row.cancellation.reason_code || row.cancellation.reason_note) && (
            <>
              <h4 className="bo-label">{t("bo.hist.cancel")}</h4>
              <p data-testid="bo-hist-cancel">
                {cancelReasonLabel(row.cancellation.reason_code, lang)}
                {row.cancellation.reason_note && (
                  <span className="bo-muted" dir="auto">
                    {cancelReasonLabel(row.cancellation.reason_code, lang) ? " - " : ""}
                    {row.cancellation.reason_note}
                  </span>
                )}
              </p>
            </>
          )}
          <Link className="bo-link" href={`/vendor/${vendorId}/branches/${row.branch_id}/orders?order=${encodeURIComponent(row.id)}`} data-testid="bo-hist-open">
            {t("bo.hist.open")}
          </Link>
        </>
      )}
    </section>
  );

  return (
    <div ref={rootRef} className={`bo bo-history${narrow ? " is-narrow" : ""}`} data-testid="bo-history">
      <div className="bo-hist-split">
        {list}
        {detail}
      </div>
    </div>
  );
}
