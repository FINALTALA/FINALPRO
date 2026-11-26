"use client";

import { useState, type ReactNode, type RefObject } from "react";
import DwDialog from "@/components/branch-delivery/DwDialog";
import { actorLabel } from "@/components/branch-orders/OrderTimeline";
import SizeGuideSnapshotNote from "@/components/SizeGuideSnapshotNote";
import { isUnauthorized } from "@/lib/apiErrors";
import { relativeTime } from "@/lib/branchOrders";
import {
  NOTE_MAX,
  NOTE_MIN,
  OWNER_DECISIONS,
  OWNER_REASONS,
  decideReturn,
  handBackPieces,
  markRefundPaid,
  ownerDecideReturn,
  type OwnerDecision,
  type ReturnDetail,
  type ReturnEvent,
} from "@/lib/branchReturns";
import { fillRb } from "@/lib/branchReturnsText";
import type { Lang } from "@/lib/i18n";
import type { SizeGuideSnapshot } from "@/lib/sizeGuides";
import { formatDateTime, formatMoney, itemConditionLabel, returnReasonLabel, returnStatusLabel, uiErrorText, type UiError } from "@/lib/returns";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { ItemLine, moneyLine } from "./ReceiveReturnDialog";
import "../branch-delivery/deliveryBoard.css";

const safeUrl = (u: string) => /^https?:\/\//i.test(u);

/** The return's activity, newest first: what, who (role and branch AT THAT TIME), when. */
function ReturnTimeline({ events, truncated, lang, t }: { events: ReturnEvent[] | null; truncated: boolean; lang: Lang; t: (k: string) => string }) {
  if (!events) return <div className="skeleton" style={{ height: 80, width: "100%" }} />;
  if (events.length === 0) return <p className="bo-muted">{t("rb.tl.empty")}</p>;
  return (
    <>
      <ol className="bo-timeline" data-testid="rb-timeline">
        {events.map((e) => {
          const { who, extra } = actorLabel(e.actor, t);
          const detail =
            e.kind === "received"
              ? [
                  e.branch_name,
                  e.units
                    ? fillRb(t("rb.v1.result.units"), {
                        intact: e.units.intact ?? 0,
                        defect: e.units.manufacturing_defect ?? 0,
                        wrong: e.units.wrong_item ?? 0,
                        damaged: e.units.customer_damage ?? 0,
                      })
                    : e.condition
                      ? itemConditionLabel(e.condition, lang)
                      : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : e.kind === "owner_decided" && e.decision
                ? [t(`rb.v1.decide.${e.decision}`), e.reason_code ? t(`rb.v1.reason.${e.reason_code}`) : null, e.amount ? formatMoney(e.amount, lang) : null].filter(Boolean).join(" · ")
              : e.kind === "refused_at_counter" && e.reason_code
                ? t(`rb.v1.refuse.${e.reason_code}`)
              : e.kind === "exchange_fallback" && e.reason_code
                ? t(`rb.v1.fallback.${e.reason_code}`)
              : (e.kind === "refunded" || e.kind === "refund_paid") && e.amount !== null && e.amount !== undefined
                ? `${formatMoney(e.amount, lang)}${e.method ? ` · ${t(`rb.tl.method.${e.method}`)}` : ""}`
                : e.kind === "exchanged" && e.amount !== null && e.amount !== undefined && e.direction
                  ? e.direction === "NONE"
                    ? t("rb.money.none")
                    : fillRb(t(e.direction === "COLLECT_CASH" ? "rb.money.collect" : "rb.money.give"), { amount: formatMoney(e.amount, lang) })
                  : "";
          return (
            <li key={e.id} className="bo-tl-item" data-testid="rb-tl-item" data-kind={e.kind}>
              <span className="bo-tl-dot" aria-hidden="true" />
              <div className="bo-tl-body">
                <p className="bo-tl-what">
                  <strong>{t(`rb.tl.${e.kind}`)}</strong>
                  {detail && <span className="bo-muted" dir="auto">{detail}</span>}
                </p>
                <p className="bo-tl-who" data-testid="rb-tl-actor">
                  <span dir="auto">{who}</span>
                  {extra && <span className="bo-muted"> · {extra}</span>}
                </p>
                <p className="bo-tl-when">
                  <time dateTime={e.at} title={formatDateTime(e.at, lang)}>{relativeTime(e.at, lang)}</time>
                  <span className="bo-muted"> · {formatDateTime(e.at, lang)}</span>
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {truncated && <p className="bo-muted">{t("rb.tl.truncated")}</p>}
    </>
  );
}

/**
 * IX-P2: one return - what was returned, why, the money (expected until it
 * happens, then the recorded one), the replacement of an exchange, the
 * order's own policy, where it may be received, the activity; and, while it
 * awaits the decision, «قبول» / «رفض» (the existing decision endpoint; a
 * reason is required to reject). Never the code (IX-P1).
 */
export default function ReturnDetailView({
  vendorId,
  branchId,
  r,
  events,
  truncated,
  lang,
  t,
  onChanged,
  onNotice,
  headingRef,
  backButton,
}: {
  vendorId: string;
  branchId: string;
  r: ReturnDetail;
  events: ReturnEvent[] | null;
  truncated: boolean;
  lang: Lang;
  t: (k: string) => string;
  onChanged: () => Promise<void>;
  onNotice: (s: string) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
  backButton: ReactNode;
}) {
  const onExpired = useSessionExpiredRedirect();
  const [busy, setBusy] = useState(false);
  // TB-16.2: the failure or a key - translated when shown
  const [error, setError] = useState<UiError | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<UiError | null>(null);
  // «دورة الإرجاعات V1»: the owner's decision and the refund hand-over
  const [deciding, setDeciding] = useState(false);
  const [decision, setDecision] = useState<OwnerDecision | null>(null);
  const [decisionReason, setDecisionReason] = useState("");
  const [decisionNote, setDecisionNote] = useState("");
  const [decisionAmount, setDecisionAmount] = useState("");
  const [decisionError, setDecisionError] = useState<UiError | null>(null);
  const [paying, setPaying] = useState(false);
  const [payNote, setPayNote] = useState("");
  const [payError, setPayError] = useState<UiError | null>(null);
  const [handing, setHanding] = useState(false);
  const [handCode, setHandCode] = useState("");
  const [handNote, setHandNote] = useState("");
  const [handError, setHandError] = useState<UiError | null>(null);

  async function submitHandBack() {
    if (!/^\d{6}$/.test(handCode)) return setHandError({ key: "rb.receive.code_short" });
    setBusy(true);
    setHandError(null);
    try {
      await handBackPieces(vendorId, branchId, r.id, handCode, handNote.trim() || undefined);
      setHanding(false);
      setHandCode("");
      setHandNote("");
      onNotice(t("rb.v1.hand_back.done"));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setHandError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  async function submitDecision() {
    if (!decision) return setDecisionError({ key: "rb.v1.decide.choose" });
    if (!decisionReason) return setDecisionError({ key: "rb.v1.decide.choose_reason" });
    if (decisionReason === "OTHER" && decisionNote.trim().length < NOTE_MIN) return setDecisionError({ key: "rb.v1.inspect.note_short" });
    let amount: number | undefined;
    if (decision === "ACCEPT_PARTIAL") {
      amount = Number(decisionAmount.replace(",", "."));
      if (!Number.isFinite(amount) || amount <= 0 || amount >= r.damaged_value || Math.round(amount * 100) !== amount * 100) {
        return setDecisionError({ key: "rb.v1.decide.amount_bad" });
      }
    }
    setBusy(true);
    setDecisionError(null);
    try {
      await ownerDecideReturn(vendorId, branchId, r.id, {
        decision,
        reason_code: decisionReason,
        ...(decisionNote.trim() ? { note: decisionNote.trim() } : {}),
        ...(amount !== undefined ? { amount } : {}),
      });
      setDeciding(false);
      onNotice(t("rb.v1.decide.done"));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setDecisionError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  async function submitPaid() {
    setBusy(true);
    setPayError(null);
    try {
      await markRefundPaid(vendorId, branchId, r.id, payNote.trim() || undefined);
      setPaying(false);
      setPayNote("");
      onNotice(t("rb.v1.mark_paid.done"));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      setPayError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "approve" | "reject") {
    if (decision === "reject" && reason.trim().length < 10) {
      setReasonError({ key: "rb.reject.short" });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await decideReturn(vendorId, branchId, r.id, decision, reason.trim());
      setRejecting(false);
      setReason("");
      onNotice(t(decision === "approve" ? "rb.approved" : "rb.rejected"));
      await onChanged();
    } catch (err) {
      if (isUnauthorized(err)) return onExpired();
      if (decision === "reject") setReasonError({ api: err });
      else setError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  const m = moneyLine(r.money, lang, t);
  const photos = r.photo_urls.filter(safeUrl);

  return (
    <article className="bo-detail" aria-labelledby="rb-detail-title" data-testid="rb-detail">
      {/* its own scrolling area on a computer: reachable and scrollable from the keyboard */}
      <div className="bo-detail-scroll" tabIndex={0} role="region" aria-labelledby="rb-detail-title">
        {backButton}
        <header className="bo-sec">
          <div className="bo-detail-head">
            <h2 id="rb-detail-title" ref={headingRef} tabIndex={-1} className="bo-detail-title" dir="auto">
              {fillRb(t("rb.detail.title"), { n: r.number })}
            </h2>
            <span className={`bo-chip rb-chip is-${r.status.toLowerCase()}`} data-testid="rb-detail-status">{returnStatusLabel(r.status, lang)}</span>
            <span className={`rb-outcome is-${r.outcome.toLowerCase()}`}>{t(`rb.outcome.${r.outcome}`)}</span>
          </div>
          <dl className="bo-facts">
            <div>
              <dt>{t("rb.f.order")}</dt>
              <dd dir="ltr">#{r.order_number}</dd>
            </div>
            <div>
              <dt>{t("rb.f.customer")}</dt>
              <dd dir="auto">{r.customer_short ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("rb.f.created")}</dt>
              <dd>
                <time dateTime={r.created_at}>{formatDateTime(r.created_at, lang)}</time>
              </dd>
            </div>
            <div>
              <dt>{t("rb.f.branch")}</dt>
              <dd dir="auto">{r.branch_name}</dd>
            </div>
          </dl>
        </header>

        <section className="bo-sec" aria-labelledby="rb-sec-item">
          <h3 id="rb-sec-item" className="bo-sec-title">{t("rb.sec.item")}</h3>
          <ItemLine item={r.item} lang={lang} t={t} testId="rb-detail-item" />
          <SizeGuideSnapshotNote snapshot={r.size_guide as SizeGuideSnapshot | null} />
        </section>

        <section className="bo-sec" aria-labelledby="rb-sec-request">
          <h3 id="rb-sec-request" className="bo-sec-title">{t("rb.sec.request")}</h3>
          <dl className="bo-facts">
            <div>
              <dt>{t("rb.f.reason")}</dt>
              <dd data-testid="rb-detail-reason">{returnReasonLabel(r.reason, lang)}</dd>
            </div>
            {r.deadline && (
              <div>
                <dt>{t("rb.f.status")}</dt>
                <dd>{fillRb(t(`rb.deadline.${r.deadline.kind}`), { t: formatDateTime(r.deadline.at, lang) })}</dd>
              </div>
            )}
          </dl>
          {r.reason_note && (
            <>
              <p className="bo-label">{t("rb.f.note")}</p>
              <p className="bo-note" dir="auto" data-testid="rb-detail-note">{r.reason_note}</p>
            </>
          )}
          {photos.length > 0 && (
            <>
              <p className="bo-label">{t("rb.f.photos")}</p>
              <ul className="rb-photos">
                {photos.map((u, i) => (
                  <li key={u}>
                    <a href={u} target="_blank" rel="noopener noreferrer nofollow" className="bo-link">
                      {fillRb(t("rb.photo_n"), { n: i + 1 })}
                    </a>
                  </li>
                ))}
              </ul>
            </>
          )}
          {r.rejection_reason && (
            <>
              <p className="bo-label">{t("rb.f.rejection")}</p>
              <p className="bo-note" dir="auto">{r.rejection_reason}</p>
            </>
          )}
        </section>

        <section className="bo-sec" aria-labelledby="rb-sec-money">
          <h3 id="rb-sec-money" className="bo-sec-title">{t("rb.sec.money")}</h3>
          {m && (
            <p className="rb-money" data-testid="rb-detail-money">
              {m}
              {r.money && !r.money.final && <span className="bo-muted"> · {t("rb.money.expected")}</span>}
            </p>
          )}
          {r.received && (
            <p className="bo-muted" data-testid="rb-detail-received">
              {t("rb.f.received")}:{" "}
              {[
                formatDateTime(r.received.at, lang),
                r.received.branch_name,
                // «دورة الإرجاعات V1»: pieces inspected one by one are listed below - no whole-line summary
                r.units.length === 0 && r.received.condition ? itemConditionLabel(r.received.condition, lang) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {r.receive_at && (
            <p className="rb-where" data-testid="rb-detail-where">
              {r.receive_at.any_branch ? t("rb.receive_where.any") : fillRb(t("rb.receive_where.one"), { branch: r.receive_at.branch_name ?? "" })}
            </p>
          )}
          {r.payout && (
            <p className={`rb-payout is-${r.payout.status.toLowerCase()}`} data-testid="rb-detail-payout">
              {r.payout.status === "PAID" ? fillRb(t("rb.v1.payout.PAID"), { date: formatDateTime(r.payout.paid_at, lang) }) : t("rb.v1.payout.DUE")}
            </p>
          )}
          {r.exchange_fallback_reason && <p className="bo-muted">{t(`rb.v1.fallback.${r.exchange_fallback_reason}`)}</p>}
          {r.awaiting_replacement_since && r.status === "REQUESTED" && (
            <p className="rb-warn" data-testid="rb-detail-awaiting-replacement">
              <strong>{t("rb.v1.awaiting_replacement")}</strong> · {t("rb.v1.awaiting_replacement_hint")}
            </p>
          )}
        </section>

        {(r.units.length > 0 || r.counter_refusal) && (
          <section className="bo-sec" aria-labelledby="rb-sec-inspection" data-testid="rb-detail-inspection">
            <h3 id="rb-sec-inspection" className="bo-sec-title">{t("rb.v1.sec.inspection")}</h3>
            {r.counter_refusal && (
              <p className="rb-warn">
                {fillRb(t("rb.v1.refusal_was"), { reason: t(`rb.v1.refuse.${r.counter_refusal.reason_code ?? "OTHER"}`) })}
                {r.counter_refusal.note && <span className="bo-muted" dir="auto"> · {r.counter_refusal.note}</span>}
              </p>
            )}
            {r.units.length > 0 && (
              <ul className="rb-units">
                {r.units.map((u) => (
                  <li key={u.index} className={`rb-unit is-${u.condition.toLowerCase()}`} data-testid={`rb-unit-${u.index}`}>
                    <strong>{fillRb(t("rb.v1.unit"), { n: u.index })}</strong> · {t(`rb.v1.cond.${u.condition}`)}
                    <span className="bo-muted"> · {t(u.restocked ? "rb.v1.restocked" : "rb.v1.not_restocked")}</span>
                    {u.note && (
                      <span className="rb-unit-note" dir="auto">
                        {u.note}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {r.owner_decision && (
              <p data-testid="rb-detail-owner-decision">
                {fillRb(t("rb.v1.decision_was"), {
                  decision: t(`rb.v1.decide.${r.owner_decision.decision}`),
                  reason: t(`rb.v1.reason.${r.owner_decision.reason_code ?? "OTHER"}`),
                })}
                {r.owner_decision.amount !== null && r.owner_decision.decision === "ACCEPT_PARTIAL" && <> · {formatMoney(r.owner_decision.amount, lang)}</>}
                {r.owner_decision.note && <span className="bo-muted" dir="auto"> · {r.owner_decision.note}</span>}
              </p>
            )}
            {r.status === "AWAITING_OWNER_DECISION" && <p className="rb-warn">{t("rb.v1.owner_wait")}</p>}
            {r.pieces_return && (
              <p className={r.pieces_return.returned_at ? "bo-muted" : "rb-warn"} data-testid="rb-detail-piece-return">
                {r.pieces_return.returned_at
                  ? fillRb(t("rb.v1.piece.returned"), { date: formatDateTime(r.pieces_return.returned_at, lang) })
                  : fillRb(t("rb.v1.piece.waiting"), { date: formatDateTime(r.pieces_return.due_at, lang) })}
                {r.pieces_return.note && <span className="bo-muted" dir="auto"> · {r.pieces_return.note}</span>}
              </p>
            )}
            {r.pieces_return && !r.pieces_return.returned_at && r.dispute_open && (
              <p className="rb-warn" data-testid="rb-detail-piece-dispute">
                {r.piece_collection_chosen_at
                  ? fillRb(t("rb.v1.piece.chosen"), { date: formatDateTime(r.piece_collection_chosen_at, lang) })
                  : t("rb.v1.piece.dispute")}
              </p>
            )}
          </section>
        )}

        {r.replacement && (
          <section className="bo-sec" aria-labelledby="rb-sec-replacement">
            <h3 id="rb-sec-replacement" className="bo-sec-title">{t("rb.sec.replacement")}</h3>
            <ItemLine item={r.replacement} lang={lang} t={t} testId="rb-detail-replacement" />
            {r.replacement.branch_name && (
              <p className="bo-muted">
                {t("rb.f.replacement_branch")}: <span dir="auto">{r.replacement.branch_name}</span>
              </p>
            )}
          </section>
        )}

        <section className="bo-sec" aria-labelledby="rb-sec-policy">
          <h3 id="rb-sec-policy" className="bo-sec-title">{t("rb.sec.policy")}</h3>
          <dl className="bo-facts">
            {r.policy.window_days !== null && (
              <div>
                <dt>{t("rb.f.window")}</dt>
                <dd>{fillRb(t("rb.window_days"), { n: r.policy.window_days })}</dd>
              </div>
            )}
            {r.policy.fee_ils !== null && (
              <div>
                <dt>{t("rb.f.fee")}</dt>
                <dd>{formatMoney(r.policy.fee_ils, lang)}</dd>
              </div>
            )}
            {r.policy.exchange_fee_ils !== null && (
              <div>
                <dt>{t("rb.f.exchange_fee")}</dt>
                <dd>{formatMoney(r.policy.exchange_fee_ils, lang)}</dd>
              </div>
            )}
            <div>
              <dt>{t("rb.f.payment")}</dt>
              <dd>{t(`rb.pay.${r.payment_method}`)}</dd>
            </div>
          </dl>
        </section>

        <section className="bo-sec" aria-labelledby="rb-sec-tl">
          <h3 id="rb-sec-tl" className="bo-sec-title">{t("rb.sec.timeline")}</h3>
          <ReturnTimeline events={events} truncated={truncated} lang={lang} t={t} />
        </section>
      </div>

      {r.status === "REQUESTED" && (
        <div className="bo-actionbar" data-testid="rb-actions">
          {error && <p className="bo-error" role="alert">{uiErrorText(error, lang)}</p>}
          {r.is_own_return ? (
            <p className="bo-no-action bo-muted">{t("rb.own")}</p>
          ) : (
            <div className="bo-actionbar-row">
              <button type="button" className="bo-btn bo-btn-primary bo-btn-wide" disabled={busy || !r.can_decide} aria-busy={busy} onClick={() => void decide("approve")} data-testid="rb-approve">
                {t("rb.approve")}
              </button>
              <button
                type="button"
                className="bo-btn bo-btn-quiet"
                disabled={busy || !r.can_decide}
                onClick={() => {
                  setReasonError(null);
                  setRejecting(true);
                }}
                data-testid="rb-reject"
              >
                {t("rb.reject")}
              </button>
            </div>
          )}
        </div>
      )}

      {(r.can_owner_decide || r.can_mark_paid || r.online_needs_owner || r.awaiting_owner_for_employee || r.can_hand_back) && (
        <div className="bo-actionbar" data-testid="rb-actions-v1">
          {r.awaiting_owner_for_employee && <p className="bo-no-action bo-muted">{t("rb.v1.owner_wait")}</p>}
          {r.online_needs_owner && <p className="bo-no-action bo-muted">{t("rb.v1.online_owner")}</p>}
          <div className="bo-actionbar-row">
            {r.can_owner_decide && (
              <button
                type="button"
                className="bo-btn bo-btn-primary bo-btn-wide"
                disabled={busy}
                onClick={() => {
                  setDecision(null);
                  setDecisionReason("");
                  setDecisionNote("");
                  setDecisionAmount("");
                  setDecisionError(null);
                  setDeciding(true);
                }}
                data-testid="rb-owner-decide"
              >
                {t("rb.v1.decide")}
              </button>
            )}
            {r.can_hand_back && (
              <button
                type="button"
                className="bo-btn bo-btn-primary bo-btn-wide"
                disabled={busy}
                onClick={() => {
                  setHandError(null);
                  setHanding(true);
                }}
                data-testid="rb-hand-back"
              >
                {t("rb.v1.hand_back")}
              </button>
            )}
            {r.can_mark_paid && (
              <button
                type="button"
                className="bo-btn bo-btn-primary bo-btn-wide"
                disabled={busy}
                onClick={() => {
                  setPayError(null);
                  setPaying(true);
                }}
                data-testid="rb-mark-paid"
              >
                {t(r.money?.kind === "refund" && r.money.method === "ONLINE_GATEWAY" ? "rb.v1.mark_paid_online" : "rb.v1.mark_paid")}
              </button>
            )}
          </div>
        </div>
      )}

      {deciding && (
        <DwDialog title={t("rb.v1.decide.title")} onClose={() => setDeciding(false)} busy={busy} testId="rb-owner-decision-dialog">
          <form
            className="dw-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitDecision();
            }}
          >
            <p className="dw-muted">{fillRb(t("rb.v1.decide.lead"), { n: r.damaged_pieces, value: formatMoney(r.damaged_value, lang) })}</p>
            <fieldset className="rb-condition">
              <legend className="dw-field">{t("rb.v1.decide")}</legend>
              {OWNER_DECISIONS.map((d) => (
                <label key={d} className={`rb-cond-opt${decision === d ? " is-on" : ""}`}>
                  <input
                    type="radio"
                    name="rb-owner-decision"
                    value={d}
                    checked={decision === d}
                    onChange={() => {
                      setDecision(d);
                      setDecisionReason("");
                      setDecisionError(null);
                    }}
                    disabled={busy}
                    data-testid={`rb-decision-${d}`}
                  />
                  <span>{t(`rb.v1.decide.${d}`)}</span>
                </label>
              ))}
            </fieldset>
            {decision === "ACCEPT_PARTIAL" && (
              <label className="dw-field">
                {fillRb(t("rb.v1.decide.amount"), { value: formatMoney(r.damaged_value, lang) })}
                <input className="dw-input" inputMode="decimal" dir="ltr" value={decisionAmount} disabled={busy} onChange={(e) => setDecisionAmount(e.target.value)} data-testid="rb-decision-amount" />
              </label>
            )}
            {decision && (
              <label className="dw-field">
                {t("rb.v1.decide.reason")}
                <select className="dw-input" value={decisionReason} disabled={busy} onChange={(e) => setDecisionReason(e.target.value)} data-testid="rb-decision-reason">
                  <option value="">—</option>
                  {OWNER_REASONS[decision].map((c) => (
                    <option key={c} value={c}>
                      {t(`rb.v1.reason.${c}`)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="dw-field">
              {t(decisionReason === "OTHER" ? "rb.v1.decide.note_required" : "rb.v1.decide.note")}
              <textarea className="dw-input" rows={2} maxLength={NOTE_MAX} value={decisionNote} disabled={busy} onChange={(e) => setDecisionNote(e.target.value)} data-testid="rb-decision-note" />
            </label>
            {decisionError && (
              <div className="error-banner" role="alert" data-testid="rb-decision-error">
                {uiErrorText(decisionError, lang)}
              </div>
            )}
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn" disabled={busy} aria-busy={busy} data-testid="rb-decision-confirm">
                {t("rb.v1.decide.confirm")}
              </button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setDeciding(false)} disabled={busy}>
                {t("rb.cancel")}
              </button>
            </div>
          </form>
        </DwDialog>
      )}

      {handing && (
        <DwDialog title={t("rb.v1.hand_back.title")} onClose={() => setHanding(false)} busy={busy} testId="rb-hand-back-dialog">
          <form
            className="dw-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitHandBack();
            }}
          >
            <p>{t("rb.v1.hand_back.lead")}</p>
            <label className="dw-field">
              {t("ret.redeem.code_label")}
              <input
                className="dw-input"
                inputMode="numeric"
                autoComplete="off"
                dir="ltr"
                maxLength={6}
                value={handCode}
                disabled={busy}
                onChange={(e) => setHandCode(e.target.value.replace(/\D/g, ""))}
                autoFocus
                data-testid="rb-hand-back-code"
              />
            </label>
            <label className="dw-field">
              {t("rb.v1.mark_paid.note")}
              <textarea className="dw-input" rows={2} maxLength={NOTE_MAX} value={handNote} disabled={busy} onChange={(e) => setHandNote(e.target.value)} />
            </label>
            {handError && (
              <div className="error-banner" role="alert" data-testid="rb-hand-back-error">
                {uiErrorText(handError, lang)}
              </div>
            )}
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn" disabled={busy} aria-busy={busy} data-testid="rb-hand-back-confirm">
                {t("rb.v1.hand_back.confirm")}
              </button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setHanding(false)} disabled={busy}>
                {t("rb.cancel")}
              </button>
            </div>
          </form>
        </DwDialog>
      )}

      {paying && (
        <DwDialog title={t("rb.v1.mark_paid.title")} onClose={() => setPaying(false)} busy={busy} testId="rb-mark-paid-dialog">
          <form
            className="dw-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitPaid();
            }}
          >
            <p>{fillRb(t("rb.v1.mark_paid.lead"), { amount: r.money ? formatMoney(r.money.amount, lang) : "" })}</p>
            <label className="dw-field">
              {t("rb.v1.mark_paid.note")}
              <textarea className="dw-input" rows={2} maxLength={NOTE_MAX} value={payNote} disabled={busy} onChange={(e) => setPayNote(e.target.value)} data-testid="rb-mark-paid-note" />
            </label>
            {payError && (
              <div className="error-banner" role="alert">
                {uiErrorText(payError, lang)}
              </div>
            )}
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn" disabled={busy} aria-busy={busy} data-testid="rb-mark-paid-confirm">
                {t("rb.v1.mark_paid.confirm")}
              </button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setPaying(false)} disabled={busy}>
                {t("rb.cancel")}
              </button>
            </div>
          </form>
        </DwDialog>
      )}

      {rejecting && (
        <DwDialog title={t("rb.reject.title")} onClose={() => setRejecting(false)} busy={busy} testId="rb-reject-dialog">
          <form
            className="dw-form"
            onSubmit={(e) => {
              e.preventDefault();
              void decide("reject");
            }}
          >
            <label className="dw-field">
              {t("rb.reject.reason")}
              <textarea
                className="dw-input"
                rows={3}
                maxLength={1000}
                value={reason}
                disabled={busy}
                aria-invalid={Boolean(reasonError) || undefined}
                aria-describedby="rb-reject-hint"
                onChange={(e) => {
                  setReason(e.target.value);
                  setReasonError(null);
                }}
                autoFocus
                data-testid="rb-reject-reason"
              />
            </label>
            <p id="rb-reject-hint" className="dw-muted">{t("rb.reject.hint")}</p>
            {reasonError && (
              <div className="error-banner" role="alert" data-testid="rb-reject-error">
                {uiErrorText(reasonError, lang)}
              </div>
            )}
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn dw-btn-danger" disabled={busy} aria-busy={busy} data-testid="rb-reject-confirm">
                {t("rb.reject.confirm")}
              </button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setRejecting(false)} disabled={busy}>
                {t("rb.cancel")}
              </button>
            </div>
          </form>
        </DwDialog>
      )}
    </article>
  );
}
