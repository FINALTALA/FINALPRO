"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import StockModal from "@/components/branch-stock/StockModal";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import { exactTime } from "@/lib/branchOrders";
import "@/lib/branchStockText";
import {
  cancelCount,
  commitCount,
  fetchCount,
  fetchCountCurrent,
  recountLine,
  scanCount,
  setCountLine,
  startCount,
  type CountCurrent,
  type CountLine,
  type CountSession,
  type ScanChoice,
} from "@/lib/stockTools";
import { fillSt } from "@/lib/stockToolsText";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { lineName } from "./StockLogView";

type Flash = { kind: "ok" | "error"; text: string } | null;

/**
 * «جرد شامل بالمسح» (2026-11-26): one draft count of this branch (all of it,
 * or one category of the store's products). A keyboard-wedge scanner types
 * the code and Enter into the field (or a person types it); each scan adds
 * one piece IN THE DRAFT only - a product barcode with several colours x
 * sizes asks which. Lines can be typed or recounted. «مراجعة واعتماد» shows
 * the system / counted / difference, the lines never scanned (they become
 * 0) and the lines whose pieces changed meanwhile (they must be recounted);
 * the commit needs the explicit «اكتمل الجرد». «إلغاء الجرد» leaves the
 * stock untouched. The server enforces every rule again.
 */
export default function CountSessionView({ vendorId, branchId, onChanged }: { vendorId: string; branchId: string; onChanged: () => void }) {
  const t = useT();
  const lang = useLang();
  const onExpired = useSessionExpiredRedirect();
  const [current, setCurrent] = useState<CountCurrent | null>(null);
  const [session, setSession] = useState<CountSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState("");
  const [code, setCode] = useState("");
  const [flash, setFlash] = useState<Flash>(null);
  const [choice, setChoice] = useState<{ title: string; choices: ScanChoice[] } | null>(null);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [dialog, setDialog] = useState<null | "review" | "cancel">(null);
  const [confirmed, setConfirmed] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const fail = useCallback(
    (err: unknown, fallback = "st.count.err.action") => {
      if (isUnauthorized(err)) {
        onExpired();
        return;
      }
      const code = err instanceof ApiError ? err.code : "";
      setError(
        code === "COUNT_SESSION_ALREADY_OPEN"
          ? "st.count.already_open"
          : code === "COUNT_LINES_CHANGED"
            ? "st.count.changed_refused"
            : code === "COUNT_SESSION_NOT_OPEN"
              ? "st.count.closed"
              : err instanceof ApiError && err.status === 403
                ? "st.err.forbidden"
                : fallback,
      );
    },
    [onExpired],
  );

  const reload = useCallback(async () => {
    try {
      const c = await fetchCountCurrent(vendorId, branchId);
      setCurrent(c);
      setSession(c.session);
      onChanged();
    } catch (err) {
      fail(err, "st.err.load");
    }
  }, [vendorId, branchId, onChanged, fail]);
  const reloadSession = useCallback(async () => {
    if (!session) return reload();
    try {
      setSession(await fetchCount(vendorId, branchId, session.id));
    } catch (err) {
      fail(err, "st.err.load");
    }
  }, [vendorId, branchId, session, reload, fail]);
  useEffect(() => {
    let live = true;
    fetchCountCurrent(vendorId, branchId).then(
      (c) => {
        if (!live) return;
        setCurrent(c);
        setSession(c.session);
      },
      (err: unknown) => live && fail(err, "st.err.load"),
    );
    return () => {
      live = false;
    };
  }, [vendorId, branchId, fail]);

  async function start() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      await startCount(vendorId, branchId, category || null);
      await reload();
      setTimeout(() => scanRef.current?.focus(), 50);
    } catch (err) {
      fail(err);
      if (err instanceof ApiError && err.code === "COUNT_SESSION_ALREADY_OPEN") await reload();
    } finally {
      setBusy(false);
    }
  }

  /** Scans run one after another (a fast scanner never races itself). */
  function submitScan(body: { code?: string; offer_variant_id?: string }) {
    if (!session) return;
    const id = session.id;
    queue.current = queue.current.then(async () => {
      try {
        const r = await scanCount(vendorId, branchId, id, body);
        if (r.needs_choice) {
          setChoice({ title: lang === "en" && r.offer.title_en ? r.offer.title_en : r.offer.title_ar, choices: r.choices });
          return;
        }
        setChoice(null);
        const n = lineName(r.line, lang);
        setFlash({ kind: "ok", text: fillSt(t("st.count.scanned"), { name: [n.title, n.variant].filter(Boolean).join(" · "), n: r.line.counted }) });
        setSession(await fetchCount(vendorId, branchId, id));
      } catch (err) {
        if (isUnauthorized(err)) return onExpired();
        const c = err instanceof ApiError ? err.code : "";
        setFlash({
          kind: "error",
          text: t(c === "BARCODE_NOT_FOUND" || c === "BARCODE_REQUIRED" ? "st.count.not_found" : c === "OUTSIDE_COUNT_SCOPE" ? "st.count.outside" : c === "COUNT_SESSION_NOT_OPEN" ? "st.count.closed" : "st.count.err.action"),
        });
      } finally {
        scanRef.current?.focus();
      }
    });
  }
  function onScanSubmit(e: React.FormEvent) {
    e.preventDefault();
    const c = code.trim();
    setCode("");
    if (c) submitScan({ code: c });
  }

  async function saveLine(l: CountLine) {
    const raw = (edits[l.offer_variant_id] ?? "").trim();
    if (!session || !/^\d{1,6}$/.test(raw)) return;
    setBusy(true);
    try {
      await setCountLine(vendorId, branchId, session.id, l.offer_variant_id, Number(raw));
      setEdits((x) => {
        const next = { ...x };
        delete next[l.offer_variant_id];
        return next;
      });
      await reloadSession();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  async function recount(l: CountLine) {
    if (!session) return;
    setBusy(true);
    try {
      await recountLine(vendorId, branchId, session.id, l.offer_variant_id);
      await reloadSession();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  async function openReview() {
    setError(null);
    setConfirmed(false);
    await reloadSession();
    setDialog("review");
  }
  async function commit() {
    if (!session || !confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const r = await commitCount(vendorId, branchId, session.id);
      setDialog(null);
      setResult(fillSt(t("st.count.committed"), { changed: r.summary.changed_lines, inc: r.summary.increased, dec: r.summary.decreased, short: r.summary.short_lines }));
      await reload();
    } catch (err) {
      setDialog(null);
      fail(err);
      await reloadSession();
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    if (!session) return;
    setBusy(true);
    try {
      await cancelCount(vendorId, branchId, session.id, cancelReason);
      setDialog(null);
      setCancelReason("");
      setResult(t("st.count.cancelled"));
      await reload();
    } catch (err) {
      setDialog(null);
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const rows = useMemo(() => {
    if (!session) return [];
    const rank = (l: CountLine) => (l.changed_during_session ? 0 : l.difference !== 0 ? 1 : !l.is_counted && l.physical_now > 0 ? 2 : 3);
    const list = [...session.items].sort((a, b) => rank(a) - rank(b));
    return onlyDiffs ? list.filter((l) => rank(l) < 3) : list;
  }, [session, onlyDiffs]);

  if (!current) return error ? <p className="sk-error" role="alert">{t(error)}</p> : <div className="skeleton" style={{ height: 240, width: "100%" }} />;

  // ---- no open count: start one ----
  if (!session) {
    return (
      <section className="st-view" aria-labelledby="st-count-title" data-testid="stock-count">
        <h2 id="st-count-title" className="st-title">{t("st.count.title")}</h2>
        <p className="st-hint">{t("st.count.lead")}</p>
        {result && <p className="st-result" role="status" data-testid="stock-count-result">{result}</p>}
        {error && <p className="sk-error" role="alert">{t(error)}</p>}
        <div className="st-filters">
          <label className="st-field">
            <span>{t("st.count.category")}</span>
            <select value={category} onChange={(e) => setCategory(e.target.value)} data-testid="stock-count-category">
              <option value="">{t("st.count.category_all")}</option>
              {current.categories.map((c) => (
                <option key={c.code} value={c.code}>{lang === "en" ? c.name_en : c.name_ar}</option>
              ))}
            </select>
          </label>
          <div className="st-filter-actions">
            <button type="button" className="sk-btn sk-btn-primary" disabled={busy} aria-busy={busy} onClick={() => void start()} data-testid="stock-count-start">
              {busy ? t("st.count.starting") : t("st.count.start")}
            </button>
          </div>
        </div>
        {current.recent.length > 0 && (
          <section className="st-sub" aria-labelledby="st-count-recent">
            <h3 id="st-count-recent" className="st-subtitle">{t("st.count.recent")}</h3>
            <ul className="st-cats">
              {current.recent.map((r) => (
                <li key={r.id} data-testid="stock-count-recent">
                  <span>{fillSt(t("st.count.head"), { n: r.number })} · <time dateTime={r.started_at}>{exactTime(r.started_at, lang)}</time></span>
                  <b>{t(`st.count.status.${r.status}`)}</b>
                </li>
              ))}
            </ul>
          </section>
        )}
      </section>
    );
  }

  // ---- the open draft ----
  const s = session.summary;
  return (
    <section className="st-view" aria-labelledby="st-count-title" data-testid="stock-count" data-session-id={session.id}>
      <h2 id="st-count-title" className="st-title">
        {fillSt(t("st.count.head"), { n: session.number })}
        {session.category && <span className="st-chip">{lang === "en" ? session.category.name_en : session.category.name_ar}</span>}
      </h2>
      <p className="st-hint">
        {fillSt(t("st.count.started"), { who: session.started_by.name ?? t(`sk.actor.${session.started_by.role}`), when: exactTime(session.started_at, lang) })}
      </p>
      {error && <p className="sk-error" role="alert" data-testid="stock-count-error">{t(error)}</p>}

      <form className="st-scan" onSubmit={onScanSubmit} data-testid="stock-count-scan">
        <label htmlFor="st-scan-input" className="st-scan-label">{t("st.count.scan_label")}</label>
        <div className="st-scan-row">
          <input
            id="st-scan-input"
            ref={scanRef}
            className="sk-input"
            dir="ltr"
            autoComplete="off"
            autoFocus
            inputMode="text"
            value={code}
            maxLength={64}
            placeholder={t("st.count.scan_ph")}
            onChange={(e) => setCode(e.target.value)}
            data-testid="stock-count-input"
          />
          <button type="submit" className="sk-btn sk-btn-primary" data-testid="stock-count-add">{t("st.count.scan_btn")}</button>
        </div>
        <p className={`st-flash${flash ? ` is-${flash.kind}` : ""}`} role="status" aria-live="polite" data-testid="stock-count-flash">{flash?.text ?? ""}</p>
        {choice && (
          <div className="st-choice" role="group" aria-label={fillSt(t("st.count.choose"), { name: choice.title })} data-testid="stock-count-choice">
            <p>{fillSt(t("st.count.choose"), { name: choice.title })}</p>
            <div className="st-choice-list">
              {choice.choices.map((c) => (
                <button key={c.offer_variant_id} type="button" className="sk-btn sk-btn-quiet" onClick={() => submitScan({ offer_variant_id: c.offer_variant_id })} data-testid="stock-count-choice-btn">
                  {c.colour_hex && <span className="sk-swatch" style={{ background: c.colour_hex }} aria-hidden="true" />}
                  <span dir="auto">{[lang === "en" ? (c.colour_en ?? c.colour_ar) : c.colour_ar, c.size].filter(Boolean).join(" · ")}</span>
                  <small className="sk-muted"> {fillSt(t("st.count.choice_counted"), { n: c.counted })}</small>
                </button>
              ))}
            </div>
          </div>
        )}
      </form>

      <div className="st-cards st-cards-small" data-testid="stock-count-summary">
        <div className="st-card"><b>{s.lines}</b><span>{t("st.count.sum.lines")}</span></div>
        <div className="st-card"><b>{s.counted_lines}</b><span>{t("st.count.sum.counted")}</span></div>
        <div className="st-card"><b>{s.counted_pieces}</b><span>{t("st.count.sum.pieces")}</span></div>
        <div className="st-card"><b>{s.differences}</b><span>{t("st.count.sum.diffs")}</span></div>
        <div className={`st-card${s.changed ? " is-alert" : ""}`}><b>{s.changed}</b><span>{t("st.count.sum.changed")}</span></div>
      </div>

      <div className="st-count-tools">
        <label className="sk-radio">
          <input type="checkbox" checked={onlyDiffs} onChange={(e) => setOnlyDiffs(e.target.checked)} data-testid="stock-count-only-diffs" />
          {t("st.count.only_diffs")}
        </label>
      </div>

      {rows.length === 0 ? (
        <p className="st-note">{t("st.count.no_lines")}</p>
      ) : (
        <ol className="st-count-list" data-testid="stock-count-lines">
          {rows.map((l) => {
            const n = lineName(l, lang);
            const edit = edits[l.offer_variant_id];
            return (
              <li
                key={l.offer_variant_id}
                className={`st-count-row${l.changed_during_session ? " is-changed" : l.difference !== 0 ? " is-diff" : ""}`}
                data-testid="stock-count-line"
                data-variant-id={l.offer_variant_id}
              >
                <div className="st-count-name">
                  <bdi className="st-count-title">{n.title}</bdi>
                  <span className="sk-muted" dir="auto">
                    {l.color_hex && <span className="sk-swatch" style={{ background: l.color_hex }} aria-hidden="true" />}
                    {n.variant || "—"}
                  </span>
                  {!l.is_counted && l.physical_now > 0 && <span className="sk-badge is-stale">{t("st.count.not_counted")}</span>}
                  {l.changed_during_session && <span className="sk-badge is-short" data-testid="stock-count-changed">{t("st.count.changed")}</span>}
                </div>
                <dl className="st-count-nums">
                  <div><dt>{t("st.count.col.system")}</dt><dd>{l.physical_now}</dd></div>
                  <div>
                    <dt><label htmlFor={`st-c-${l.offer_variant_id}`}>{t("st.count.col.counted")}</label></dt>
                    <dd>
                      <input
                        id={`st-c-${l.offer_variant_id}`}
                        className="sk-input sk-input-num st-count-input"
                        inputMode="numeric"
                        dir="ltr"
                        value={edit ?? String(l.counted)}
                        onChange={(e) => setEdits((x) => ({ ...x, [l.offer_variant_id]: e.target.value.replace(/\D/g, "").slice(0, 6) }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void saveLine(l);
                          }
                        }}
                        data-testid="stock-count-line-input"
                      />
                    </dd>
                  </div>
                  <div><dt>{t("st.count.col.diff")}</dt><dd className={l.difference > 0 ? "is-in" : l.difference < 0 ? "is-out" : ""} dir="ltr">{l.difference > 0 ? `+${l.difference}` : l.difference}</dd></div>
                </dl>
                <div className="st-count-actions">
                  {edit !== undefined && edit !== String(l.counted) && (
                    <button type="button" className="sk-btn sk-btn-quiet sk-btn-small" disabled={busy} onClick={() => void saveLine(l)} data-testid="stock-count-line-save">{t("st.count.set")}</button>
                  )}
                  {l.changed_during_session && (
                    <button type="button" className="sk-btn sk-btn-quiet sk-btn-small" disabled={busy} onClick={() => void recount(l)} data-testid="stock-count-recount">{t("st.count.recount")}</button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="sk-actionbar st-count-bar" role="group" aria-label={t("st.count.title")}>
        <button type="button" className="sk-btn sk-btn-primary" disabled={busy} onClick={() => void openReview()} data-testid="stock-count-review">{t("st.count.review")}</button>
        <button type="button" className="sk-btn sk-btn-quiet" disabled={busy} onClick={() => setDialog("cancel")} data-testid="stock-count-cancel">{t("st.count.cancel")}</button>
      </div>

      {dialog === "review" && (
        <StockModal title={t("st.count.review_title")} busy={busy} onClose={() => setDialog(null)} testId="stock-count-review-dialog">
          <ul className="st-review">
            <li>{fillSt(t("st.count.review_lines"), { n: s.differences })}</li>
            {s.not_counted_with_stock > 0 && <li className="is-warn">{fillSt(t("st.count.review_zero"), { n: s.not_counted_with_stock })}</li>}
            {s.changed > 0 && <li className="is-alert" data-testid="stock-count-review-changed">{fillSt(t("st.count.review_changed"), { n: s.changed })}</li>}
            {s.differences === 0 && <li>{t("st.count.review_ok")}</li>}
            <li className="sk-muted">{t("st.count.review_short")}</li>
          </ul>
          <label className="sk-radio st-confirm">
            <input type="checkbox" checked={confirmed} disabled={s.changed > 0} onChange={(e) => setConfirmed(e.target.checked)} data-testid="stock-count-confirm" />
            {t("st.count.confirm")}
          </label>
          <div className="sk-row sk-dialog-actions">
            <button type="button" className="sk-btn sk-btn-primary" disabled={busy || !confirmed || s.changed > 0} aria-busy={busy} onClick={() => void commit()} data-testid="stock-count-commit">
              {busy ? t("st.count.committing") : t("st.count.commit")}
            </button>
            <button type="button" className="sk-btn sk-btn-quiet" disabled={busy} onClick={() => setDialog(null)}>{t("st.count.back")}</button>
          </div>
        </StockModal>
      )}
      {dialog === "cancel" && (
        <StockModal title={t("st.count.cancel_title")} busy={busy} onClose={() => setDialog(null)} testId="stock-count-cancel-dialog">
          <p>{t("st.count.cancel_lead")}</p>
          <label htmlFor="st-cancel-reason" className="sk-label">{t("st.count.cancel_reason")}</label>
          <textarea id="st-cancel-reason" className="sk-input" rows={2} maxLength={300} dir="auto" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
          <div className="sk-row sk-dialog-actions">
            <button type="button" className="sk-btn sk-btn-danger" disabled={busy} onClick={() => void cancel()} data-testid="stock-count-cancel-yes">{t("st.count.cancel_yes")}</button>
            <button type="button" className="sk-btn sk-btn-quiet" disabled={busy} onClick={() => setDialog(null)}>{t("st.count.back")}</button>
          </div>
        </StockModal>
      )}
    </section>
  );
}
