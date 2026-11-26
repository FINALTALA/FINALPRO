"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { EmptyState, ErrorBanner } from "@/components/States";
import { apiFetch, newIdempotencyKey } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { useFetch } from "@/lib/useFetch";
import { useHydrated, useSessionToken } from "@/lib/useSession";
import {
  type UiError,
  fmt,
  formatDateTime,
  formatMoney,
  returnErrorMessage,
  returnReasonLabel,
  returnStatusLabel,
  uiErrorText,
} from "@/lib/returns";
import ReturnCodeCard from "@/components/ReturnCodeCard";
import ReturnBranchCard, { type ReturnBranch } from "@/components/returns/ReturnBranchCard";
import ReturnPieceCard, { type ReturnPiece } from "@/components/returns/ReturnPieceCard";
import SizeGuideSnapshotNote from "@/components/SizeGuideSnapshotNote";
import type { SizeGuideSnapshot } from "@/lib/sizeGuides";
import { loginRedirectHref } from "@/lib/loginRedirect";
import type { Lang } from "@/lib/i18n";

type Direction = "COLLECT_CASH" | "REFUND_CASH" | "NONE";
type Method = "COD_CASH" | "ONLINE_GATEWAY";

interface Receipt {
  processed_at: string;
  branch_name: string;
  counter_refusal: { reason_code: string | null } | null;
  units: { index: number; condition: string; result: "ACCEPTED" | "ACCEPTED_PARTLY" | "NOT_ACCEPTED" | "UNDER_REVIEW" }[];
  owner_decision: { decision: string; reason_code: string | null; at: string | null } | null;
  under_owner_review: boolean;
  refund: { amount: number; method: Method; status: "DUE" | "PAID"; paid_at: string | null } | null;
  settlement: { direction: Direction; net_amount: number } | null;
  exchange_fallback_reason: string | null;
  pieces_return: { due_at: string; returned_at: string | null } | null;
}

interface ReturnDto {
  id: string;
  status: string;
  reason: string;
  reason_note: string | null;
  code: string | null;
  code_expires_at: string | null;
  dispute_deadline_at: string | null;
  rejection_reason: string | null;
  received_at: string | null;
  created_at: string;
  desired_outcome: "RETURN" | "EXCHANGE";
  settlement: { net_amount: number; direction: Direction } | null;
  size_guide?: SizeGuideSnapshot | null;
  // «دورة الإرجاعات V1»
  counter_refusal_reason_code: string | null;
  exchange_fallback_reason: string | null;
  item: ReturnPiece;
  replacement: ReturnPiece | null;
  money:
    | { kind: "refund"; final: boolean; amount: number; method: Method; paid: boolean; paid_at: string | null }
    | { kind: "exchange"; final: boolean; amount: number; direction: Direction }
    | null;
  payment_method: "COD" | "ONLINE";
  deadline_at: string | null;
  branch: ReturnBranch;
  receipt: Receipt | null;
  piece_awaiting_collection?: boolean;
  awaiting_replacement?: boolean;
  dispute_open?: boolean;
  piece_collection_chosen_at?: string | null;
}

const OPEN = ["REQUESTED", "APPROVED_AWAITING_DROPOFF", "ESCALATED"];
const DONE = ["REFUNDED", "EXCHANGED", "RECEIVED", "REFUND_PROCESSING"];
const BAD = ["REJECTED", "REJECTED_CLOSED", "ADMIN_REJECTED"];

function statusClass(status: string): string {
  if (DONE.includes(status)) return "is-done";
  if (BAD.includes(status)) return "is-bad";
  if (status === "EXPIRED" || status === "CANCELLED_BY_CUSTOMER") return "is-closed";
  return "";
}

function exchangeLine(direction: Direction, amount: number, lang: Lang, t: (k: string) => string) {
  if (direction === "NONE") return t("ret.v1.exchange_none");
  return fmt(t(direction === "COLLECT_CASH" ? "ret.v1.exchange_collect" : "ret.v1.exchange_give"), { amount: formatMoney(amount, lang) });
}

/** The in-app receipt: each piece, the result she may read (never an internal note), the money and how. */
function ReceiptCard({ rc, lang, t }: { rc: Receipt; lang: Lang; t: (k: string) => string }) {
  const date = (iso: string | null) => formatDateTime(iso, lang);
  return (
    <section className="sr-card" aria-labelledby="sr-receipt-title" data-testid="return-receipt">
      <h2 id="sr-receipt-title" className="sr-card-title">{t("ret.v1.receipt")}</h2>
      <p className="sr-muted">{fmt(t("ret.v1.receipt_at"), { branch: rc.branch_name, date: date(rc.processed_at) })}</p>
      {rc.counter_refusal ? (
        <p className="sr-note" data-testid="return-receipt-refusal">
          <strong>{t("ret.v1.refusal")}: </strong>
          {t(`ret.v1.refusal.${rc.counter_refusal.reason_code ?? "OTHER"}`)}
        </p>
      ) : (
        <ul className="sr-units" data-testid="return-receipt-units">
          {rc.units.map((u) => (
            <li key={u.index}>
              <span>
                <strong>{fmt(t("ret.v1.unit"), { n: u.index })}</strong> · {t(`ret.v1.cond.${u.condition}`)}
              </span>
              <span className={`sr-result is-${u.result.toLowerCase()}`}>{t(`ret.v1.result.${u.result}`)}</span>
            </li>
          ))}
        </ul>
      )}
      {rc.owner_decision && (
        <p className="sr-note" data-testid="return-receipt-decision">
          <strong>{t("ret.v1.decision")}: </strong>
          {t(`ret.v1.reason.${rc.owner_decision.reason_code ?? "OTHER"}`)}
        </p>
      )}
      {rc.under_owner_review && <p className="sr-note">{t("ret.v1.under_review")}</p>}
      {rc.pieces_return?.returned_at && (
        <p className="sr-note" data-testid="return-receipt-piece-returned">
          {fmt(t("ret.v1.piece_returned"), { date: date(rc.pieces_return.returned_at) })}
        </p>
      )}
      {rc.exchange_fallback_reason && <p className="sr-muted">{t(`ret.v1.fallback.${rc.exchange_fallback_reason}`)}</p>}
      {rc.settlement ? (
        <dl className="sr-facts">
          <div>
            <dt>{t("ret.v1.settlement")}</dt>
            <dd>{exchangeLine(rc.settlement.direction, rc.settlement.net_amount, lang, t)}</dd>
          </div>
        </dl>
      ) : !rc.counter_refusal && !rc.under_owner_review ? (
        <dl className="sr-facts">
          <div>
            <dt>{t("ret.v1.refund")}</dt>
            <dd data-testid="return-receipt-refund">
              {rc.refund
                ? fmt(t(`ret.v1.refund.${rc.refund.status}.${rc.refund.method}`), {
                    amount: formatMoney(rc.refund.amount, lang),
                    date: date(rc.refund.paid_at),
                  })
                : t("ret.v1.refund.none")}
            </dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}

// Sprint 21 (FR-RET-002/003) + «دورة الإرجاعات V1» (2026-11-26): the
// shopper's own return - the piece(s), the expected amount, the last day to
// hand it in, the one branch that receives it (address, hours), the status,
// her code + barcode with a clear warning, and the receipt once processed.
// Her actions: cancel while REQUESTED, dispute a rejection within its window.
// TB-16.2: Arabic and English; the store's own words are shown as written.
export default function ReturnDetailPage() {
  const params = useParams<{ returnId: string }>();
  const router = useRouter();
  const lang = useLang();
  const t = useT();
  const onExpired = useSessionExpiredRedirect();
  const hydrated = useHydrated();
  const token = useSessionToken();
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<UiError | null>(null);
  const [confirmingChoice, setConfirmingChoice] = useState(false);

  const path = hydrated && token ? `/customers/me/returns/${params.returnId}?r=${nonce}` : null;
  const { data, status, loading, apiError } = useFetch<ReturnDto>(path, true);
  // TB-16.1: an expired session goes to sign-in, back to this page.
  useEffect(() => {
    if (status === 401) onExpired();
  }, [status, onExpired]);

  if (!hydrated) {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 160, width: "100%", maxWidth: 560 }} />
      </div>
    );
  }
  if (!token) {
    router.replace(loginRedirectHref());
    return null;
  }

  async function act(action: "cancel" | "dispute" | "collect-piece") {
    setBusy(true);
    setActionError(null);
    try {
      await apiFetch(`/customers/me/returns/${params.returnId}/${action}`, {
        method: "POST",
        idempotencyKey: newIdempotencyKey(`return-${action}`),
      });
      setNonce((n) => n + 1);
    } catch (err) {
      if (isUnauthorized(err)) {
        onExpired();
        return;
      }
      setActionError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 160, width: "100%", maxWidth: 560 }} />
      </div>
    );
  }
  if (status === 404) {
    return <EmptyState title={t("ret.detail.not_found")} actionHref="/returns" actionLabel={t("ret.my_returns")} />;
  }
  if (status === 401) return null;
  if (apiError || !data) {
    return (
      <div className="page-shell">
        <ErrorBanner message={apiError ? returnErrorMessage(apiError, lang) : t("ret.detail.load_failed")} />
      </div>
    );
  }

  const canCancel = data.status === "REQUESTED";
  const canDispute =
    data.status === "REJECTED" && !data.piece_collection_chosen_at && !!data.dispute_deadline_at && new Date(data.dispute_deadline_at) > new Date();
  const date = (iso: string | null) => formatDateTime(iso, lang);
  const open = OPEN.includes(data.status);
  const m = data.money;

  return (
    <div className="page-shell">
      <div className="top-bar">
        <h1 className="page-title" style={{ margin: 0 }}>{t("ret.detail.title")}</h1>
        <Link href="/returns" className="button-link">{t("ret.my_returns")}</Link>
      </div>

      {actionError && <ErrorBanner message={uiErrorText(actionError, lang)} />}

      <div className="sr-page">
        {/* status + what was asked */}
        <section className="sr-card" aria-labelledby="sr-status-title">
          <div className="sr-head">
            <h2 id="sr-status-title" className="sr-card-title">{t("ret.v1.status")}</h2>
            <span className={`sr-status ${statusClass(data.status)}`} data-testid="return-status">{returnStatusLabel(data.status, lang)}</span>
          </div>
          <p className="sr-muted">
            {t(`ret.v1.outcome.${data.desired_outcome}`)} · {returnReasonLabel(data.reason, lang)} · {fmt(t("ret.submitted_at"), { date: date(data.created_at) })}
          </p>
          {data.reason_note && (
            <p className="sr-muted">
              {t("ret.detail.your_note")} <span dir="auto">{data.reason_note}</span>
            </p>
          )}
          {data.exchange_fallback_reason && !data.receipt && <p className="sr-note">{t(`ret.v1.fallback.${data.exchange_fallback_reason}`)}</p>}
          {data.awaiting_replacement && data.status === "REQUESTED" && (
            <p className="sr-note" data-testid="return-awaiting-replacement">
              {t("ret.v1.awaiting_replacement")}
            </p>
          )}
          {data.status === "REJECTED" && data.rejection_reason && (
            <div className="error-banner">
              {t("ret.detail.rejection_reason")} <span dir="auto">{data.rejection_reason}</span>
            </div>
          )}
          {canDispute && <p className="sr-muted">{fmt(t("ret.detail.dispute_until"), { date: date(data.dispute_deadline_at) })}</p>}
          {data.status === "ADMIN_REJECTED" && (
            <div className="error-banner">
              {t("ret.detail.admin_rejected")} <span dir="auto">{data.rejection_reason}</span>
            </div>
          )}
          {data.status === "ESCALATED" && <p className="sr-muted">{t("ret.detail.escalated")}</p>}
          {data.status === "EXPIRED" && (
            <p className="sr-note" data-testid="return-expired">
              {data.desired_outcome === "EXCHANGE" ? t("ret.detail.expired.EXCHANGE") : fmt(t("ret.v1.expired"), { date: date(data.deadline_at) })}
            </p>
          )}
          {(canCancel || canDispute) && (
            <div className="sr-actions">
              {canCancel && (
                <button className="button button-secondary" disabled={busy} onClick={() => act("cancel")}>
                  {t("ret.detail.cancel")}
                </button>
              )}
              {canDispute && (
                <button className="button" disabled={busy} onClick={() => act("dispute")}>
                  {t("ret.detail.dispute")}
                </button>
              )}
            </div>
          )}
        </section>

        {/* the piece(s) */}
        <section className="sr-card" aria-labelledby="sr-items-title">
          <h2 id="sr-items-title" className="sr-card-title">{t("ret.v1.items")}</h2>
          <ReturnPieceCard item={data.item} lang={lang} t={t} testId="return-item" />
          <SizeGuideSnapshotNote snapshot={data.size_guide} />
          {data.replacement && (
            <>
              <h3 className="sr-sub">{t("ret.v1.replacement")}</h3>
              <ReturnPieceCard item={data.replacement} lang={lang} t={t} testId="return-replacement" />
            </>
          )}
        </section>

        {/* money + deadline (while it is still to be handed in) */}
        {open && !data.piece_awaiting_collection && (
          <section className="sr-card" aria-labelledby="sr-money-title">
            <h2 id="sr-money-title" className="sr-card-title">{t("ret.v1.expected")}</h2>
            {m?.kind === "refund" && (
              <p className="sr-amount" data-testid="return-expected">
                {formatMoney(m.amount, lang)} <span className="sr-muted">· {t(`ret.v1.method.${m.method}`)}</span>
              </p>
            )}
            {m?.kind === "exchange" && <p className="sr-amount" data-testid="return-expected">{exchangeLine(m.direction, m.amount, lang, t)}</p>}
            <p className="sr-muted">{t("ret.v1.expected_hint")}</p>
            {data.deadline_at && (
              <dl className="sr-facts">
                <div>
                  <dt>{t("ret.v1.deadline")}</dt>
                  <dd>
                    <time className="sr-deadline" dateTime={data.deadline_at} data-testid="return-deadline">
                      {date(data.deadline_at)}
                    </time>
                  </dd>
                </div>
              </dl>
            )}
            <p className="sr-muted">{t(data.status === "APPROVED_AWAITING_DROPOFF" ? "ret.v1.deadline_hint" : "ret.v1.deadline_pending")}</p>
          </section>
        )}

        {/* her code - only for her, with the warning */}
        {data.status === "APPROVED_AWAITING_DROPOFF" && data.code ? (
          <section className="sr-card" aria-labelledby="sr-code-title">
            <h2 id="sr-code-title" className="sr-card-title">{t("ret.v1.code_title")}</h2>
            <ReturnCodeCard code={data.code} label={t(`ret.code.${data.desired_outcome}`)} hint={t("ret.v1.code_hint")} />
            <p className="sr-warning" role="note" data-testid="return-code-warning">
              {t("ret.v1.code_warning")}
            </p>
          </section>
        ) : data.piece_awaiting_collection && data.code ? (
          // the refused piece waits for her. While her dispute is open the code is
          // active only after HER explicit choice (owner's rule 2026-11-26).
          <section className="sr-card" aria-labelledby="sr-piece-title" data-testid="return-piece-waiting">
            <h2 id="sr-piece-title" className="sr-card-title">{t("ret.v1.piece_waiting")}</h2>
            <p className="sr-muted">{t("ret.v1.piece_waiting_hint")}</p>
            {data.dispute_open && !data.piece_collection_chosen_at ? (
              <div className="sr-note" data-testid="return-piece-choice">
                <p style={{ margin: "0 0 8px" }}>{t("ret.v1.piece_choice_lead")}</p>
                {confirmingChoice ? (
                  <div role="alertdialog" aria-labelledby="sr-choice-q">
                    <p id="sr-choice-q" style={{ margin: "0 0 8px", fontWeight: 700 }}>{t("ret.v1.piece_choice_confirm_lead")}</p>
                    <div className="sr-actions">
                      <button className="button" disabled={busy} onClick={() => act("collect-piece")} data-testid="return-piece-choice-confirm" autoFocus>
                        {t("ret.v1.piece_choice_confirm")}
                      </button>
                      <button className="button button-secondary" disabled={busy} onClick={() => setConfirmingChoice(false)}>
                        {t("ret.v1.piece_choice_cancel")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button className="button" disabled={busy} onClick={() => setConfirmingChoice(true)} data-testid="return-piece-choice-button">
                    {t("ret.v1.piece_choice")}
                  </button>
                )}
              </div>
            ) : (
              <>
                <ReturnCodeCard code={data.code} label={t("ret.code.RETURN")} hint={t("ret.v1.code_hint")} />
                <p className="sr-warning" role="note">
                  {t("ret.v1.code_warning")}
                </p>
                {data.piece_collection_chosen_at && <p className="sr-muted">{t("ret.v1.piece_dispute_note")}</p>}
              </>
            )}
          </section>
        ) : data.status === "REQUESTED" ? (
          <p className="sr-note">{t("ret.v1.code_after_approval")}</p>
        ) : null}

        {/* where (still to be handed in) */}
        {/* where: while it is to be handed in, or a refused piece is to be collected */}
        {(open || data.piece_awaiting_collection) && <ReturnBranchCard branch={data.branch} lang={lang} t={t} />}

        {data.receipt && <ReceiptCard rc={data.receipt} lang={lang} t={t} />}
      </div>
    </div>
  );
}
