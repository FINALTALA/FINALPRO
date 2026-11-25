"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import SafeImage from "@/components/SafeImage";
import { cameraPossible, startCameraReader } from "@/components/pos/BarcodeScanner";
import {
  actionErrorKey,
  DELAY_REASON_MAX,
  DELAY_REASON_MIN,
  exactTime,
  hasPrepSheet,
  lateBy,
  money,
  prepSheetHref,
  recordDelayReason,
  relativeTime,
  runOrderAction,
  saveInternalNote,
  setPrepCheck,
  statusKey,
  windowLabel,
  type ActionKey,
  type OrderDetail,
  type PrepItemKey,
  type PrepPerson,
  type QueueAction,
  type TimelineEvent,
} from "@/lib/branchOrders";
import { isUnauthorized } from "@/lib/apiErrors";
import { fillBo } from "@/lib/branchOrdersText";
import { CANCEL_REASON_CODES, cancelReasonLabel, cancelShopperMessage, type CancelReasonCode } from "@/lib/cancelReasons";
import type { Lang } from "@/lib/i18n";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import OrderTimeline from "./OrderTimeline";

const noSubscribe = () => () => {};

/** A real modal (native <dialog>): focus stays inside, Escape closes, the page behind is inert. */
function Modal({
  title,
  onClose,
  busy,
  children,
  testId,
}: {
  title: string;
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
  testId: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (d?.open) d.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="bo-dialog"
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2 id={titleId} className="bo-dialog-title">{title}</h2>
      {children}
    </dialog>
  );
}

/**
 * The pickup code: typed, read by a store scanner (it types and presses
 * Enter) or by the camera. Six digits only; nothing here ever shows the
 * order's own code - the server compares it at hand-over.
 */
function PickupCodeField({
  value,
  onChange,
  onEnter,
  disabled,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  onEnter: () => void;
  disabled: boolean;
  t: (k: string) => string;
}) {
  const id = useId();
  const canCamera = useSyncExternalStore(noSubscribe, cameraPossible, () => false);
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stopper = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => stopper.current?.stop(), []);
  async function start() {
    setCameraError(false);
    setCamera(true);
    await new Promise((r) => window.setTimeout(r, 0));
    if (!videoRef.current) return;
    try {
      stopper.current = await startCameraReader(videoRef.current, (code) => {
        const digits = code.replace(/\D/g, "").slice(0, 6);
        stopper.current?.stop();
        stopper.current = null;
        setCamera(false);
        onChange(digits);
      });
    } catch {
      setCamera(false);
      setCameraError(true);
    }
  }
  function stop() {
    stopper.current?.stop();
    stopper.current = null;
    setCamera(false);
  }
  return (
    <div className="bo-code">
      <label htmlFor={id} className="bo-label">{t("bo.handover.code")}</label>
      <div className="bo-code-row">
        <input
          id={id}
          className="bo-input bo-code-input"
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          maxLength={6}
          pattern="\d{6}"
          dir="ltr"
          value={value}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onEnter();
            }
          }}
          autoFocus
          data-testid="bo-code-input"
        />
        {canCamera && (
          <button type="button" className="bo-btn bo-btn-quiet" onClick={() => (camera ? stop() : void start())} disabled={disabled}>
            {camera ? t("bo.handover.camera_stop") : t("bo.handover.camera")}
          </button>
        )}
      </div>
      <p id={`${id}-hint`} className="bo-muted">{t("bo.handover.code_hint")}</p>
      {camera && <video ref={videoRef} className="bo-camera" muted playsInline aria-hidden="true" />}
      {cameraError && <p className="bo-muted" role="status">{t("bo.handover.camera_error")}</p>}
    </div>
  );
}

type Dialog = null | "pickup_handover" | "cancel" | "mark_delivered" | "mark_delivery_failed" | "approve_refund" | "owner_required" | "restock_uncollected";
const DIALOG_ACTIONS: ActionKey[] = ["pickup_handover", "cancel", "mark_delivered", "mark_delivery_failed", "approve_refund", "restock_uncollected"];

export default function OrderDetailView({
  vendorId,
  branchId,
  order,
  events,
  truncated,
  isOwner,
  lang,
  t,
  onChanged,
  onNotice,
  headingRef,
  backButton,
}: {
  vendorId: string;
  branchId: string;
  order: OrderDetail;
  events: TimelineEvent[] | null;
  truncated: boolean;
  isOwner: boolean;
  lang: Lang;
  t: (k: string) => string;
  /** reload the order, its timeline and the queue */
  onChanged: () => Promise<void> | void;
  onNotice: (text: string) => void;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  backButton: ReactNode;
}) {
  const onExpired = useSessionExpiredRedirect();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<ActionKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [code, setCode] = useState("");
  const [reason, setReason] = useState("");
  const [editingNote, setEditingNote] = useState(false);
  const [note, setNote] = useState(order.internal_store_note ?? "");
  const menuRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  /** phase 2: the checklist item being saved, and the value it shows meanwhile (the server's answer then replaces it) */
  const [savingItem, setSavingItem] = useState<PrepItemKey | null>(null);
  const [pendingDone, setPendingDone] = useState<boolean | null>(null);
  /** 2026-11-25: «تسجيل سبب التأخير» (an inline form in the delay section) */
  const [editingDelay, setEditingDelay] = useState(false);
  const [delayText, setDelayText] = useState("");
  const [delayError, setDelayError] = useState<string | null>(null);
  const delayRef = useRef<HTMLTextAreaElement>(null);
  const delayOpenRef = useRef<HTMLButtonElement>(null);
  /** 2026-11-25: the clearer cancel dialog - 1 = the reason, 2 = what will happen + confirm */
  const [cancelStep, setCancelStep] = useState<1 | 2>(1);
  const [cancelCode, setCancelCode] = useState<CancelReasonCode | null>(null);
  /** package C: «تحققتُ من وجود القطع» before «إعادة القطع للمخزون» */
  const [piecesChecked, setPiecesChecked] = useState(false);

  // (a different order mounts a new view - the parent keys it by the order id)
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [menuOpen]);

  const primary = order.actions.find((a) => a.primary) ?? null;
  // the delay reason lives in its own section (not in «المزيد»)
  const delayAction = order.actions.find((a) => a.key === "record_delay_reason") ?? null;
  const secondary = order.actions.filter((a) => !a.primary && a.key !== "record_delay_reason");
  const delay = order.delay ?? null;
  const cancelAction = order.actions.find((a) => a.key === "cancel") ?? null;
  const failedAction = order.actions.find((a) => a.key === "mark_delivery_failed") ?? null;
  const due = windowLabel(order.scheduled_date, order.window, lang);
  const n = order.number;
  // phase 2: «جاهز» is a sub-state of «قيد التجهيز»
  const prep = order.preparation ?? null;
  const ready = prep?.is_ready === true;
  const statusText = ready ? t(`bo.ready.${order.fulfilment_method}`) : t(statusKey(order.status));
  const person = (p: PrepPerson | null, at: string | null) => {
    if (!p || !at) return null;
    const role = p.role === "OWNER" ? t("bo.actor.owner") : p.role === "BRANCH_EMPLOYEE" ? t("bo.actor.employee") : null;
    const who = [p.name, role].filter(Boolean).join(" · ") || t("bo.actor.unrecorded");
    return fillBo(t("bo.prep.by"), { who, when: exactTime(at, lang) });
  };
  const readyAction = primary?.key === "mark_ready" ? primary : null;
  const readyMissing = readyAction?.missing ?? [];

  async function toggleCheck(item: PrepItemKey, done: boolean) {
    setSavingItem(item);
    setPendingDone(done);
    setError(null);
    try {
      await setPrepCheck(vendorId, branchId, order.id, item, done);
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      const k = actionErrorKey(err);
      setError(t(k));
      if (k === "bo.err.changed") await onChanged();
    } finally {
      setSavingItem(null);
      setPendingDone(null);
    }
  }

  async function run(key: ActionKey, body: Record<string, unknown> = {}) {
    setBusy(key);
    setError(null);
    try {
      await runOrderAction(vendorId, branchId, order.id, key, body);
      setDialog(null);
      setCode("");
      setReason("");
      onNotice(t(`bo.done.${key}`));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      const k = actionErrorKey(err);
      setError(t(k));
      if (key === "pickup_handover" && k === "bo.err.wrong_code") setCode("");
      if (k === "bo.err.changed" || k === "bo.err.already_started") await onChanged();
    } finally {
      setBusy(null);
    }
  }

  function choose(a: QueueAction) {
    setMenuOpen(false);
    setError(null);
    if (a.key === "internal_note") {
      setNote(order.internal_store_note ?? "");
      setEditingNote(true);
      window.setTimeout(() => noteRef.current?.focus(), 0);
      return;
    }
    // package B: an online refund is the owner's - say so instead
    if (a.owner_required) {
      setDialog("owner_required");
      return;
    }
    // package B: «قطعة غير متوفرة» / «قطعة تالفة» - straight to the confirmation, reason set
    if (a.key === "item_unavailable" || a.key === "item_damaged") {
      setCancelCode((a.codes?.[0] as CancelReasonCode | undefined) ?? null);
      setReason("");
      setCancelStep(2);
      setDialog("cancel");
      return;
    }
    if (DIALOG_ACTIONS.includes(a.key)) {
      if (a.key === "restock_uncollected") setPiecesChecked(false);
      if (a.key === "cancel") {
        setCancelStep(1);
        setCancelCode(null);
        setReason("");
      }
      setDialog(a.key as Dialog);
      return;
    }
    void run(a.key);
  }

  function openDelay() {
    setDelayText("");
    setDelayError(null);
    setEditingDelay(true);
    window.setTimeout(() => delayRef.current?.focus(), 0);
  }
  function closeDelay() {
    setEditingDelay(false);
    setDelayError(null);
    window.setTimeout(() => delayOpenRef.current?.focus(), 0);
  }
  async function submitDelay() {
    const text = delayText.trim();
    if (Array.from(text).length < DELAY_REASON_MIN) {
      setDelayError(t("bo.err.reason_short"));
      delayRef.current?.focus();
      return;
    }
    setBusy("record_delay_reason");
    setDelayError(null);
    try {
      await recordDelayReason(vendorId, branchId, order.id, text);
      setEditingDelay(false);
      setDelayText("");
      onNotice(t("bo.done.record_delay_reason"));
      await onChanged();
      // the keyboard stays in the delay section (the button is back while still late)
      window.setTimeout(() => delayOpenRef.current?.focus(), 0);
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      const k = actionErrorKey(err);
      setDelayError(t(k));
      if (k === "bo.err.not_delayed" || k === "bo.err.changed") await onChanged();
    } finally {
      setBusy(null);
    }
  }

  async function submitNote() {
    const text = note.trim();
    if (!text) {
      setError(t("bo.note.required"));
      return;
    }
    setBusy("internal_note");
    setError(null);
    try {
      await saveInternalNote(vendorId, branchId, order.id, text);
      setEditingNote(false);
      onNotice(t("bo.done.internal_note"));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setError(t(actionErrorKey(err)));
    } finally {
      setBusy(null);
    }
  }

  const reasonValid = (required: boolean) => {
    const r = reason.trim();
    return required ? r.length >= 10 : r.length === 0 || r.length >= 10;
  };
  const dialogError = dialog && error ? <p className="bo-error" role="alert">{error}</p> : null;

  return (
    <article className="bo-detail" aria-labelledby="bo-detail-title" data-testid="bo-detail" data-order-id={order.id}>
      <div className="bo-detail-scroll">
        {backButton}
        {/* الملخص */}
        <section className="bo-sec" aria-labelledby="bo-detail-title">
          <div className="bo-detail-head">
            <h2 id="bo-detail-title" ref={headingRef} tabIndex={-1} className="bo-detail-title">
              {fillBo(t("bo.order_n"), { n })}
            </h2>
            <span className={`bo-chip ${ready ? "is-ready" : `is-${order.status.toLowerCase()}`}`} data-testid="bo-detail-status">{statusText}</span>
          </div>
          <dl className="bo-facts">
            <div>
              <dt>{t("bo.filter.method")}</dt>
              <dd>
                <MethodIcon method={order.fulfilment_method} /> {t(`bo.method.${order.fulfilment_method}`)}
              </dd>
            </div>
            <div>
              <dt>{t("bo.created")}</dt>
              <dd>
                <time dateTime={order.created_at} title={exactTime(order.created_at, lang)}>{exactTime(order.created_at, lang)}</time>
                <span className="bo-muted"> · {relativeTime(order.created_at, lang)}</span>
              </dd>
            </div>
            <div>
              <dt>{t("bo.due")}</dt>
              <dd data-testid="bo-detail-slot">{due ?? t("bo.no_slot")}</dd>
            </div>
          </dl>
          {/* 2026-11-25: «متأخر الآن», why, and the team's latest delay reason (store only) */}
          {delay && (delay.late || delay.latest_reason) && (
            <div className={`bo-delay${delay.late ? " is-late" : ""}`} data-testid="bo-delay">
              {delay.late && delay.since && (
                <>
                  <p className="bo-delay-title" data-testid="bo-detail-late">{fillBo(t("bo.delay.title"), { t: lateBy(delay.since, lang) })}</p>
                  <ul className="bo-delay-causes" data-testid="bo-delay-causes">
                    {delay.causes.map((c) => (
                      <li key={c}>{t(`bo.delay.cause.${c}`)}</li>
                    ))}
                  </ul>
                </>
              )}
              <div className="bo-delay-reason" data-testid="bo-delay-latest">
                <p className="bo-label">{t("bo.delay.latest")}</p>
                {delay.latest_reason ? (
                  <>
                    <blockquote className="bo-delay-quote" dir="auto" data-testid="bo-delay-latest-text">{delay.latest_reason.reason}</blockquote>
                    <p className="bo-muted bo-delay-by" dir="auto">
                      {fillBo(t("bo.prep.by"), {
                        who: [delay.latest_reason.by_name, delay.latest_reason.by_role === "OWNER" ? t("bo.actor.owner") : t("bo.actor.employee")].filter(Boolean).join(" · "),
                        when: exactTime(delay.latest_reason.at, lang),
                      })}
                    </p>
                    {delay.reasons_count > 1 && <p className="bo-muted" data-testid="bo-delay-count">{fillBo(t("bo.delay.count"), { n: delay.reasons_count })}</p>}
                  </>
                ) : (
                  <p className="bo-muted">{t("bo.delay.none")}</p>
                )}
              </div>
              {delayAction && !editingDelay && (
                <button ref={delayOpenRef} type="button" className="bo-btn bo-btn-quiet bo-delay-open" disabled={busy !== null} onClick={openDelay} data-testid="bo-delay-open">
                  {t("bo.a.record_delay_reason")}
                </button>
              )}
              {delayAction && editingDelay && (
                <div className="bo-note-edit" data-testid="bo-delay-form">
                  <label htmlFor="bo-delay-input" className="bo-label">{t("bo.delay.label")}</label>
                  <textarea
                    id="bo-delay-input"
                    ref={delayRef}
                    className="bo-input"
                    rows={3}
                    maxLength={DELAY_REASON_MAX}
                    dir="auto"
                    value={delayText}
                    required
                    aria-required="true"
                    aria-invalid={delayError ? true : undefined}
                    aria-describedby="bo-delay-hint bo-delay-count"
                    onChange={(e) => setDelayText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") closeDelay();
                    }}
                    data-testid="bo-delay-input"
                  />
                  <p id="bo-delay-hint" className="bo-muted">{t("bo.delay.hint")}</p>
                  <p id="bo-delay-count" className="bo-muted bo-delay-chars" aria-live="polite">
                    <bdi>{fillBo(t("bo.delay.chars"), { n: Array.from(delayText.trim()).length, max: DELAY_REASON_MAX })}</bdi>
                  </p>
                  {delayError && <p className="bo-error" role="alert" data-testid="bo-delay-error">{delayError}</p>}
                  <div className="bo-row">
                    <button type="button" className="bo-btn bo-btn-primary" disabled={busy !== null} aria-busy={busy === "record_delay_reason"} onClick={() => void submitDelay()} data-testid="bo-delay-save">
                      {t("bo.delay.save")}
                    </button>
                    <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={closeDelay}>
                      {t("bo.cancel_edit")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* package C: the pickup hold */}
          {order.pickup_expired_at ? (
            <div className="bo-warn" role="status" data-testid="bo-pickup-expired">
              <strong>{t("bo.pickup.expired")}</strong>
              <p className="bo-pickup-lead">{fillBo(t("bo.pickup.expired_lead"), { date: exactTime(order.pickup_expired_at, lang) })}</p>
            </div>
          ) : (
            order.pickup_hold_until && <p className="bo-muted" data-testid="bo-pickup-hold">{fillBo(t("bo.pickup.hold"), { date: exactTime(order.pickup_hold_until, lang) })}</p>
          )}
          {order.not_received.open && (
            <p className="bo-warn">
              {t("bo.not_received")}
              {order.not_received.reason ? ` - ${fillBo(t("bo.not_received_reason"), { r: order.not_received.reason })}` : ""}
            </p>
          )}
          {order.status === "DELIVERY_FAILED" && <p className="bo-warn">{t("bo.failed_wait")}</p>}
          {order.delivery_attempt_count > 0 && <p className="bo-muted">{fillBo(t("bo.attempts"), { n: order.delivery_attempt_count })}</p>}
          {order.cancellation_reason_code && (
            <p className="bo-muted" data-testid="bo-cancel-code">{fillBo(t("bo.cancellation_reason"), { r: cancelReasonLabel(order.cancellation_reason_code, lang) ?? "" })}</p>
          )}
          {order.cancellation_reason && <p className="bo-muted" dir="auto">{fillBo(t(order.cancellation_reason_code ? "bo.cancellation_note" : "bo.cancellation_reason"), { r: order.cancellation_reason })}</p>}
          {/* the owner's own order: no cancel / refund (TB-27); an employee's own order: the action bar says she can do nothing */}
          {order.is_own_order && isOwner && <p className="bo-muted">{t("bo.own_order")}</p>}
        </section>

        {/* التجهيز (phase 2): who started, the saved checklist, «جاهز» */}
        {prep && (prep.started_at || ready || order.status === "PREPARING") && (
          <section className="bo-sec" aria-labelledby="bo-sec-prep" data-testid="bo-prep">
            <h3 id="bo-sec-prep" className="bo-sec-title">{t("bo.sec.prep")}</h3>
            {prep.started_by && (
              <p className="bo-prep-meta" data-testid="bo-prep-started">
                <span className="bo-muted">{t("bo.prep.started")}: </span>
                <span dir="auto">{person(prep.started_by, prep.started_at)}</span>
              </p>
            )}
            {prep.requires_ready ? (
              <fieldset className="bo-prep-list" disabled={!prep.can_edit || savingItem !== null || busy !== null} data-testid="bo-prep-list">
                <legend className="bo-label">{t("bo.prep.list")}</legend>
                {prep.checklist.map((c) => {
                  const by = c.done ? person(c.done_by, c.done_at) : null;
                  return (
                    <div key={c.key} className={`bo-prep-item${c.done ? " is-done" : ""}`} data-testid={`bo-prep-item-${c.key}`}>
                      <label className="bo-prep-check">
                        <input
                          type="checkbox"
                          checked={savingItem === c.key && pendingDone !== null ? pendingDone : c.done}
                          aria-busy={savingItem === c.key}
                          aria-describedby={by ? `bo-prep-by-${c.key}` : undefined}
                          onChange={(e) => void toggleCheck(c.key, e.target.checked)}
                          data-testid={`bo-prep-${c.key}`}
                        />
                        <span>{t(`bo.prep.item.${c.key}`)}</span>
                        <span className={`bo-prep-tag${c.required ? " is-required" : ""}`}>{t(c.required ? "bo.prep.required" : "bo.prep.optional")}</span>
                      </label>
                      {by && (
                        <p id={`bo-prep-by-${c.key}`} className="bo-prep-by bo-muted" dir="auto" data-testid={`bo-prep-by-${c.key}`}>
                          {by}
                        </p>
                      )}
                    </div>
                  );
                })}
              </fieldset>
            ) : (
              !ready && order.status === "PREPARING" && <p className="bo-muted" data-testid="bo-prep-legacy">{t("bo.prep.legacy")}</p>
            )}
            {savingItem && <p className="visually-hidden" role="status">{t("bo.prep.saving")}</p>}
            {prep.own_order_blocked && <p className="bo-warn" data-testid="bo-prep-own">{t("bo.prep.own_blocked")}</p>}
            {ready && prep.ready_by && (
              <p className="bo-prep-ready" data-testid="bo-prep-ready">
                {t(`bo.ready.${order.fulfilment_method}`)} · <span dir="auto">{person(prep.ready_by, prep.ready_at)}</span>
              </p>
            )}
            {ready && prep.requires_ready && <p className="bo-muted">{t("bo.prep.locked")}</p>}
          </section>
        )}

        {/* العناصر */}
        <section className="bo-sec" aria-labelledby="bo-sec-items">
          <div className="bo-sec-head">
            <h3 id="bo-sec-items" className="bo-sec-title">
              {t("bo.sec.items")} <span className="bo-muted">({order.item_count === 1 ? t("bo.item_one") : fillBo(t("bo.items_n"), { n: order.item_count })})</span>
            </h3>
            {/* the internal prep sheet: only while the order is new or being prepared */}
            {hasPrepSheet(order.status) && (
              // the same tab (and the same frame): the store workspace lives in this
              // tab's session storage only - a new tab would not be in the workspace
              <Link href={prepSheetHref(vendorId, branchId, order.id)} className="bo-btn bo-btn-quiet bo-print" data-testid="bo-prep-print">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 9V3h10v6M7 18H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <path d="M7 14h10v7H7z" />
                </svg>
                {t("bo.prep.print")}
              </Link>
            )}
          </div>
          <ul className="bo-items" data-testid="bo-items">
            {order.items.map((i) => {
              const title = lang === "en" && i.title_en ? i.title_en : i.title_ar;
              const colour = lang === "en" ? (i.color_name_en ?? i.color_name_ar) : (i.color_name_ar ?? i.color_name_en);
              return (
                <li key={i.id} className={`bo-item${i.cancelled ? " is-cancelled" : ""}`} data-testid="bo-item">
                  <span className="bo-item-img">
                    <SafeImage src={i.image_url} alt={title} width={56} height={56} loading="lazy" />
                  </span>
                  <span className="bo-item-text">
                    <strong dir="auto">{title}</strong>
                    <span className="bo-item-meta">
                      {colour && (
                        <span>
                          {i.color_hex && <span className="bo-swatch" style={{ background: i.color_hex }} aria-hidden="true" />}
                          {t("bo.color")}: <span dir="auto">{colour}</span>
                        </span>
                      )}
                      {i.size_label && (
                        <span>
                          {t("bo.size")}: <bdi>{i.size_label}</bdi>
                        </span>
                      )}
                      {i.cancelled && <span className="bo-chip is-cancelled">{t("bo.cancelled_item")}</span>}
                    </span>
                  </span>
                  <span className="bo-item-qty">
                    <span className="visually-hidden">{t("bo.qty")}: </span>×{i.quantity}
                    {isOwner && i.unit_price !== undefined && <span className="bo-muted bo-item-price">{money(i.line_total, lang)}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>

        {/* العميلة والدفع */}
        <section className="bo-sec" aria-labelledby="bo-sec-customer">
          <h3 id="bo-sec-customer" className="bo-sec-title">{t("bo.sec.customer")}</h3>
          <dl className="bo-facts">
            <div>
              <dt>{t("bo.customer")}</dt>
              <dd dir="auto" data-testid="bo-customer-name">{order.customer.name ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("bo.phone")}</dt>
              <dd>
                <a href={`tel:${order.customer.phone}`} dir="ltr" className="bo-link">{order.customer.phone}</a>
              </dd>
            </div>
            <div>
              <dt>{t("bo.payment")}</dt>
              <dd>{order.payment.method === "COD" ? t("bo.pay.cod") : t("bo.pay.online")}</dd>
            </div>
            {isOwner && order.payment.total !== undefined && (
              <>
                <div>
                  <dt>{t("bo.subtotal")}</dt>
                  <dd>{money(order.payment.subtotal, lang)}</dd>
                </div>
                {order.payment.delivery_fee !== null && order.payment.delivery_fee !== undefined && (
                  <div>
                    <dt>{t("bo.delivery_fee")}</dt>
                    <dd>{money(order.payment.delivery_fee, lang)}</dd>
                  </div>
                )}
                <div>
                  <dt>{t("bo.total")}</dt>
                  <dd data-testid="bo-total">{money(order.payment.total, lang)}</dd>
                </div>
                {(order.payment.refunded ?? 0) > 0 && (
                  <div>
                    <dt>{t("bo.refunded")}</dt>
                    <dd>{money(order.payment.refunded, lang)}</dd>
                  </div>
                )}
              </>
            )}
            {order.payment.amount_due !== null && order.payment.cod_collected_amount === null && order.bucket !== "done" && (
              <div className="is-strong">
                <dt>{t("bo.amount_due")}</dt>
                <dd data-testid="bo-amount-due">{money(order.payment.amount_due, lang)}</dd>
              </div>
            )}
            {order.payment.cod_collected_amount !== null && (
              <div>
                <dt>{t("bo.collected")}</dt>
                <dd>{money(order.payment.cod_collected_amount, lang)}</dd>
              </div>
            )}
          </dl>
        </section>

        {/* الملاحظات */}
        <section className="bo-sec" aria-labelledby="bo-sec-notes">
          <h3 id="bo-sec-notes" className="bo-sec-title">{t("bo.sec.notes")}</h3>
          <p className="bo-label">{t("bo.customer_note")}</p>
          <p className="bo-note" dir="auto">{order.customer_note || <span className="bo-muted">{t("bo.no_note")}</span>}</p>
          <p className="bo-label">{t("bo.internal_note")}</p>
          {editingNote ? (
            <div className="bo-note-edit">
              <label htmlFor="bo-note-input" className="visually-hidden">{t("bo.internal_note")}</label>
              <textarea
                id="bo-note-input"
                ref={noteRef}
                className="bo-input"
                rows={3}
                maxLength={1000}
                dir="auto"
                value={note}
                placeholder={t("bo.note.placeholder")}
                onChange={(e) => setNote(e.target.value)}
                data-testid="bo-note-input"
              />
              {!dialog && error && busy === null && <p className="bo-error" role="alert">{error}</p>}
              <div className="bo-row">
                <button type="button" className="bo-btn bo-btn-primary" disabled={busy !== null} aria-busy={busy === "internal_note"} onClick={() => void submitNote()} data-testid="bo-note-save">
                  {t("bo.save")}
                </button>
                <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setEditingNote(false); setNote(order.internal_store_note ?? ""); setError(null); }}>
                  {t("bo.cancel_edit")}
                </button>
              </div>
            </div>
          ) : (
            <p className="bo-note" dir="auto" data-testid="bo-internal-note">{order.internal_store_note || <span className="bo-muted">{t("bo.no_note")}</span>}</p>
          )}
        </section>

        {/* السجل */}
        <section className="bo-sec" aria-labelledby="bo-sec-timeline">
          <h3 id="bo-sec-timeline" className="bo-sec-title">{t("bo.sec.timeline")}</h3>
          <OrderTimeline events={events} truncated={truncated} lang={lang} t={t} />
        </section>
      </div>

      {/* شريط الإجراءات: خطوة واحدة أساسية، والباقي في قائمة */}
      <div className="bo-actionbar" role="group" aria-label={t("bo.actions")} data-testid="bo-actionbar">
        {!dialog && !editingNote && error && <p className="bo-error" role="alert">{error}</p>}
        {/* phase 2: what «جاهز» still needs, said plainly (the server checks again) */}
        {readyAction && (
          <p id="bo-ready-hint" className={`bo-ready-hint${readyMissing.length === 0 ? " is-ok" : ""}`} data-testid="bo-ready-hint">
            {readyMissing.length > 0
              ? fillBo(t("bo.prep.missing"), { items: readyMissing.map((k) => t(`bo.prep.item.${k}`)).join(lang === "en" ? ", " : "، ") })
              : t("bo.prep.all_set")}
          </p>
        )}
        <div className="bo-actionbar-row">
          {primary ? (
            <button
              type="button"
              className="bo-btn bo-btn-primary bo-btn-wide"
              disabled={busy !== null || savingItem !== null || readyMissing.length > 0}
              aria-describedby={readyAction ? "bo-ready-hint" : undefined}
              aria-busy={busy === primary.key}
              onClick={() => choose(primary)}
              data-testid={`bo-action-${primary.key}`}
            >
              {t(`bo.a.${primary.key}`)}
            </button>
          ) : order.is_own_order && !isOwner ? (
            // 2026-11-24 policy: an employee runs no action on her own order (the server refuses every one)
            <p className="bo-warn bo-no-action" data-testid="bo-own-blocked">{t("bo.own_blocked")}</p>
          ) : (
            <p className="bo-muted bo-no-action">{t("bo.no_action")}</p>
          )}
          {secondary.length > 0 && (
            <div className="bo-menu" ref={menuRef}>
              <button
                type="button"
                className="bo-btn bo-btn-quiet"
                aria-expanded={menuOpen}
                aria-controls="bo-more-menu"
                disabled={busy !== null}
                onClick={() => setMenuOpen((o) => !o)}
                data-testid="bo-more"
              >
                {t("bo.more_actions")} <span aria-hidden="true">▾</span>
              </button>
              {menuOpen && (
                <ul id="bo-more-menu" className="bo-menu-list">
                  {secondary.map((a) => (
                    <li key={a.key}>
                      <button
                        type="button"
                        className={`bo-menu-item${a.key === "cancel" ? " is-danger" : ""}`}
                        onClick={() => choose(a)}
                        data-testid={`bo-action-${a.key}`}
                      >
                        {t(`bo.a.${a.key}`)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>

      {dialog === "pickup_handover" && (
        <Modal title={fillBo(t("bo.handover.title"), { n })} busy={busy !== null} onClose={() => { setDialog(null); setError(null); setCode(""); }} testId="bo-handover">
          <p>{t("bo.handover.lead")}</p>
          <dl className="bo-facts bo-facts-tight">
            <div>
              <dt>{t("bo.customer")}</dt>
              <dd dir="auto">{order.customer.name ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("bo.sec.items")}</dt>
              <dd>{order.item_count === 1 ? t("bo.item_one") : fillBo(t("bo.items_n"), { n: order.item_count })}</dd>
            </div>
          </dl>
          <p className={order.payment.amount_due !== null ? "bo-collect" : "bo-muted"} data-testid="bo-handover-collect">
            {order.payment.amount_due !== null ? fillBo(t("bo.handover.collect"), { amount: money(order.payment.amount_due, lang) }) : t("bo.handover.paid")}
          </p>
          <PickupCodeField
            value={code}
            onChange={(v) => { setCode(v); setError(null); }}
            onEnter={() => { if (code.length === 6) void run("pickup_handover", { pickup_code: code }); }}
            disabled={busy !== null}
            t={t}
          />
          {dialogError}
          <div className="bo-row bo-dialog-actions">
            <button type="button" className="bo-btn bo-btn-primary" disabled={code.length !== 6 || busy !== null} aria-busy={busy === "pickup_handover"} onClick={() => void run("pickup_handover", { pickup_code: code })} data-testid="bo-handover-submit">
              {t("bo.handover.submit")}
            </button>
            <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setDialog(null); setError(null); setCode(""); }}>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}

      {dialog === "cancel" && cancelAction && (() => {
        const close = () => { setDialog(null); setError(null); };
        const other = cancelCode === "OTHER";
        const noteOk = other ? reason.trim().length >= 10 : reason.trim().length === 0 || reason.trim().length >= 10;
        const online = order.payment.method === "ONLINE";
        const refund = isOwner && order.payment.total !== undefined ? (order.payment.total ?? 0) - (order.payment.refunded ?? 0) : null;
        return (
          <Modal title={fillBo(t("bo.cancel.title"), { n })} busy={busy !== null} onClose={close} testId="bo-cancel">
            {cancelStep === 1 ? (
              <>
                <p className="bo-muted" data-testid="bo-cancel-step">{t("bo.cancel.step1")}</p>
                <fieldset className="bo-cancel-reasons" data-testid="bo-cancel-reasons">
                  <legend className="bo-label">{t("bo.cancel.why")}</legend>
                  {CANCEL_REASON_CODES.filter((c) => !cancelAction.codes || cancelAction.codes.includes(c)).map((c, i) => (
                    <label key={c} className={`bo-cancel-opt${cancelCode === c ? " is-on" : ""}`}>
                      <input type="radio" name="bo-cancel-code" value={c} checked={cancelCode === c} onChange={() => { setCancelCode(c); setError(null); }} autoFocus={i === 0} data-testid={`bo-cancel-code-${c}`} />
                      <span>{cancelReasonLabel(c, lang)}</span>
                    </label>
                  ))}
                </fieldset>
                <label htmlFor="bo-cancel-reason" className="bo-label">{t(other ? "bo.cancel.note_required" : "bo.cancel.note_optional")}</label>
                <textarea id="bo-cancel-reason" className="bo-input" rows={3} maxLength={1000} dir="auto" value={reason} required={other} aria-required={other} aria-describedby="bo-cancel-hint" onChange={(e) => setReason(e.target.value)} data-testid="bo-cancel-reason" />
                <p id="bo-cancel-hint" className="bo-muted">{t("bo.cancel.note_hint")}</p>
                {dialogError}
                <div className="bo-row bo-dialog-actions">
                  <button
                    type="button"
                    className="bo-btn bo-btn-primary"
                    onClick={() => {
                      if (!cancelCode) return setError(t("bo.cancel.pick_reason"));
                      if (!noteOk) return setError(t(other ? "bo.cancel.note_needed" : "bo.err.reason_short"));
                      setError(null);
                      setCancelStep(2);
                    }}
                    data-testid="bo-cancel-next"
                  >
                    {t("bo.cancel.next")}
                  </button>
                  <button type="button" className="bo-btn bo-btn-quiet" onClick={close}>{t("bo.close")}</button>
                </div>
              </>
            ) : (
              <>
                <p className="bo-muted" data-testid="bo-cancel-step">{t("bo.cancel.step2")}</p>
                <dl className="bo-cancel-effects" data-testid="bo-cancel-effects">
                  <div>
                    <dt>{t("bo.cancel.e.reason")}</dt>
                    <dd>
                      {cancelReasonLabel(cancelCode, lang)}
                      {reason.trim() && <span className="bo-muted" dir="auto"> - {reason.trim()}</span>}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("bo.cancel.e.stock")}</dt>
                    <dd data-testid="bo-cancel-stock">{order.item_count === 1 ? t("bo.cancel.stock_one") : fillBo(t("bo.cancel.stock_n"), { n: order.item_count })}</dd>
                  </div>
                  <div>
                    <dt>{t("bo.cancel.e.payment")}</dt>
                    <dd data-testid="bo-cancel-payment">
                      {!online
                        ? t("bo.cancel.pay_cod")
                        : refund !== null
                          ? fillBo(t("bo.cancel.pay_online_amount"), { amount: money(refund, lang) })
                          : t("bo.cancel.pay_online")}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("bo.cancel.e.customer")}</dt>
                    <dd data-testid="bo-cancel-shopper">{fillBo(t("bo.cancel.shopper"), { m: cancelShopperMessage(cancelCode, lang) ?? "" })}</dd>
                  </div>
                </dl>
                <p className="bo-muted" data-testid="bo-cancel-whole">{t("bo.cancel.whole_only")}</p>
                <p className="bo-warn">{t("bo.cancel.final")}</p>
                {dialogError}
                <div className="bo-row bo-dialog-actions">
                  <button
                    type="button"
                    className="bo-btn bo-btn-danger"
                    disabled={busy !== null}
                    aria-busy={busy === "cancel"}
                    autoFocus
                    onClick={() => void run("cancel", { reason_code: cancelCode, ...(reason.trim() ? { reason: reason.trim() } : {}) })}
                    data-testid="bo-cancel-submit"
                  >
                    {t("bo.cancel.confirm")}
                  </button>
                  <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setCancelStep(1); setError(null); }} data-testid="bo-cancel-back">
                    {t("bo.cancel.back")}
                  </button>
                </div>
              </>
            )}
          </Modal>
        );
      })()}

      {dialog === "restock_uncollected" && (
        <Modal title={fillBo(t("bo.restock.title"), { n })} busy={busy !== null} onClose={() => { setDialog(null); setError(null); }} testId="bo-restock">
          <p>{t("bo.restock.lead")}</p>
          <dl className="bo-cancel-effects" data-testid="bo-restock-effects">
            <div>
              <dt>{t("bo.cancel.e.stock")}</dt>
              <dd>{order.item_count === 1 ? t("bo.cancel.stock_one") : fillBo(t("bo.cancel.stock_n"), { n: order.item_count })}</dd>
            </div>
            <div>
              <dt>{t("bo.cancel.e.payment")}</dt>
              <dd>
                {order.payment.method !== "ONLINE"
                  ? t("bo.cancel.pay_cod")
                  : isOwner && order.payment.total !== undefined
                    ? fillBo(t("bo.cancel.pay_online_amount"), { amount: money((order.payment.total ?? 0) - (order.payment.refunded ?? 0), lang) })
                    : t("bo.cancel.pay_online")}
              </dd>
            </div>
            <div>
              <dt>{t("bo.cancel.e.customer")}</dt>
              <dd>{fillBo(t("bo.restock.shopper"), { m: cancelShopperMessage("NOT_COLLECTED", lang) ?? "" })}</dd>
            </div>
          </dl>
          <label className="bo-cancel-opt">
            <input type="checkbox" checked={piecesChecked} onChange={(e) => { setPiecesChecked(e.target.checked); setError(null); }} data-testid="bo-restock-checked" />
            <span>{t("bo.restock.checked")}</span>
          </label>
          {dialogError}
          <div className="bo-row bo-dialog-actions">
            <button
              type="button"
              className="bo-btn bo-btn-danger"
              disabled={busy !== null}
              aria-busy={busy === "restock_uncollected"}
              onClick={() => {
                if (!piecesChecked) return setError(t("bo.restock.need_check"));
                void run("restock_uncollected");
              }}
              data-testid="bo-restock-submit"
            >
              {t("bo.restock.confirm")}
            </button>
            <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setDialog(null); setError(null); }}>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}

      {dialog === "owner_required" && (
        <Modal title={t("bo.owner_required.title")} busy={false} onClose={() => setDialog(null)} testId="bo-owner-required">
          <p>{fillBo(t("bo.owner_required.lead"), { n })}</p>
          <div className="bo-row bo-dialog-actions">
            <button type="button" className="bo-btn bo-btn-primary" onClick={() => setDialog(null)} autoFocus>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}

      {dialog === "mark_delivered" && (
        <Modal title={fillBo(t("bo.delivered.title"), { n })} busy={busy !== null} onClose={() => { setDialog(null); setError(null); }} testId="bo-delivered">
          <p>{t("bo.delivered.lead")}</p>
          {order.payment.amount_due !== null && (
            <p className="bo-collect">{fillBo(t("bo.delivered.collect"), { amount: money(order.payment.amount_due, lang) })}</p>
          )}
          {dialogError}
          <div className="bo-row bo-dialog-actions">
            <button type="button" className="bo-btn bo-btn-primary" disabled={busy !== null} aria-busy={busy === "mark_delivered"} onClick={() => void run("mark_delivered")} data-testid="bo-delivered-submit" autoFocus>
              {t("bo.confirm")}
            </button>
            <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setDialog(null); setError(null); }}>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}

      {dialog === "mark_delivery_failed" && failedAction && (
        <Modal title={fillBo(t("bo.failed.title"), { n })} busy={busy !== null} onClose={() => { setDialog(null); setError(null); }} testId="bo-failed">
          <p>{t("bo.failed.lead")}</p>
          {failedAction.closes_order && <p className="bo-warn">{t("bo.failed.closes")}</p>}
          <label htmlFor="bo-failed-reason" className="bo-label">{t("bo.failed.reason")}</label>
          <textarea id="bo-failed-reason" className="bo-input" rows={2} maxLength={1000} dir="auto" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
          {dialogError}
          <div className="bo-row bo-dialog-actions">
            <button
              type="button"
              className="bo-btn bo-btn-danger"
              disabled={busy !== null}
              aria-busy={busy === "mark_delivery_failed"}
              onClick={() => {
                if (!reasonValid(false)) {
                  setError(t("bo.err.reason_short"));
                  return;
                }
                void run("mark_delivery_failed", reason.trim() ? { reason: reason.trim() } : {});
              }}
              data-testid="bo-failed-submit"
            >
              {t("bo.confirm")}
            </button>
            <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setDialog(null); setError(null); }}>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}

      {dialog === "approve_refund" && (
        <Modal title={fillBo(t("bo.refund.title"), { n })} busy={busy !== null} onClose={() => { setDialog(null); setError(null); }} testId="bo-refund">
          <p>{t("bo.refund.lead")}</p>
          {dialogError}
          <div className="bo-row bo-dialog-actions">
            <button type="button" className="bo-btn bo-btn-primary" disabled={busy !== null} aria-busy={busy === "approve_refund"} onClick={() => void run("approve_refund")} data-testid="bo-refund-submit" autoFocus>
              {t("bo.confirm")}
            </button>
            <button type="button" className="bo-btn bo-btn-quiet" disabled={busy !== null} onClick={() => { setDialog(null); setError(null); }}>
              {t("bo.close")}
            </button>
          </div>
        </Modal>
      )}
    </article>
  );
}

export function MethodIcon({ method }: { method: "PICKUP" | "DELIVERY" }) {
  return (
    <svg className="bo-method" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {method === "PICKUP" ? (
        <>
          <path d="M4 9h16l-1.2 10.2a1 1 0 0 1-1 .8H6.2a1 1 0 0 1-1-.8z" />
          <path d="M8.5 9V7a3.5 3.5 0 0 1 7 0v2" />
        </>
      ) : (
        <>
          <path d="M3 6h11v10H3zM14 9h4l3 3v4h-7" />
          <circle cx="7" cy="17.5" r="1.8" />
          <circle cx="17" cy="17.5" r="1.8" />
        </>
      )}
    </svg>
  );
}
