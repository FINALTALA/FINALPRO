"use client";

import { useEffect, useRef, useState } from "react";
import DwDialog from "@/components/branch-delivery/DwDialog";
import SafeImage from "@/components/SafeImage";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import {
  COUNTER_REFUSAL_REASONS,
  NOTE_MAX,
  NOTE_MIN,
  UNIT_CONDITIONS,
  itemColor,
  itemTitle,
  lookupReturn,
  redeemReturn,
  refuseAtCounter,
  type CounterRefusalReason,
  type RedeemResult,
  type ReturnItem,
  type ReturnMoney,
  type ReturnPreview,
  type UnitCondition,
} from "@/lib/branchReturns";
import { fillRb } from "@/lib/branchReturnsText";
import type { Lang } from "@/lib/i18n";
import { formatDateTime, formatMoney, uiErrorText, type UiError } from "@/lib/returns";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import ReturnCodeField from "./ReturnCodeField";
import "../branch-delivery/deliveryBoard.css";

/** The money of a return in one line («استرداد نقدي 95 ₪», «تحصيل فرق 23 ₪»…). */
export function moneyLine(m: ReturnMoney, lang: Lang, t: (k: string) => string): string | null {
  if (!m) return null;
  const amount = formatMoney(m.amount, lang);
  if (m.kind === "refund") return fillRb(t(m.method === "COD_CASH" ? "rb.money.refund_cash" : "rb.money.refund_online"), { amount });
  if (m.direction === "NONE") return t("rb.money.none");
  return fillRb(t(m.direction === "COLLECT_CASH" ? "rb.money.collect" : "rb.money.give"), { amount });
}

/** What the counter does now, after the receipt - never «paid» before a hand-over is confirmed. */
function resultLines(r: RedeemResult, lang: Lang, t: (k: string) => string): string[] {
  const lines: string[] = [];
  if (r.units) {
    lines.push(
      fillRb(t("rb.v1.result.units"), {
        intact: r.units.intact,
        defect: r.units.manufacturing_defect,
        wrong: r.units.wrong_item,
        damaged: r.units.customer_damage,
      }),
    );
  }
  if (r.awaiting_owner) {
    lines.push(t("rb.v1.result.owner"));
  } else if (r.refund) {
    const amount = formatMoney(r.refund.amount, lang);
    lines.push(fillRb(t(r.refund.method === "COD_CASH" ? "rb.v1.result.due_cash" : "rb.v1.result.due_online"), { amount }));
  } else if (r.settlement) {
    const amount = formatMoney(r.settlement.net_amount, lang);
    lines.push(
      r.settlement.direction === "NONE"
        ? t("rb.result.none")
        : fillRb(t(r.settlement.direction === "COLLECT_CASH" ? "rb.result.collect" : "rb.result.give"), { amount }),
    );
  } else {
    lines.push(t("rb.v1.result.nothing"));
  }
  return lines;
}

export function ItemLine({ item, lang, t, testId }: { item: ReturnItem & { quantity?: number }; lang: Lang; t: (k: string) => string; testId?: string }) {
  const color = itemColor(item, lang);
  return (
    <div className="rb-item" data-testid={testId}>
      <span className="rb-item-img" aria-hidden="true">
        {item.image_url ? <SafeImage src={item.image_url} alt="" width={56} height={56} /> : <span className="rb-item-ph" />}
      </span>
      <span className="rb-item-text">
        <strong dir="auto">{itemTitle(item, lang)}</strong>
        <span className="rb-item-meta">
          {color && (
            <span>
              {item.color_hex && <span className="bo-swatch" style={{ background: item.color_hex }} aria-hidden="true" />} {t("rb.f.color")}: <span dir="auto">{color}</span>
            </span>
          )}
          {item.size_label && (
            <span>
              {t("rb.f.size")}: <span dir="auto">{item.size_label}</span>
            </span>
          )}
          {item.quantity !== undefined && <span dir="ltr">{fillRb(t("rb.qty"), { n: item.quantity })}</span>}
        </span>
      </span>
    </div>
  );
}

type Piece = { condition: UnitCondition | null; note: string };

/**
 * «استلام إرجاع» («دورة الإرجاعات V1»): ONE entry for the code (typed +
 * Enter, a scanner, the camera) -> a safe preview (POST …/returns/lookup:
 * nothing consumed - the ORIGINAL piece, colour, size, quantity, the money,
 * the one allowed branch and whether it is open) -> EVERY piece checked on
 * its own (exactly the return's quantity; a damaged / used piece needs a
 * description) -> «تأكيد الاستلام»: one final transaction. Or «رفض عند
 * الاستلام» when the piece is not this order's or pieces are missing. The
 * result says what happens to the money - a refund is DUE until someone
 * confirms the hand-over; a damaged piece waits for the owner.
 */
export default function ReceiveReturnDialog({
  vendorId,
  branchId,
  branchName,
  isOwner,
  lang,
  t,
  onClose,
  onReceived,
}: {
  vendorId: string;
  branchId: string;
  branchName: string;
  isOwner: boolean;
  lang: Lang;
  t: (k: string) => string;
  onClose: () => void;
  onReceived: (returnId: string) => void;
}) {
  const onExpired = useSessionExpiredRedirect();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // TB-16.2: the failure or a key - translated when shown, so it follows a language switch
  const [error, setError] = useState<UiError | null>(null);
  const [preview, setPreview] = useState<ReturnPreview | null>(null);
  const [pieces, setPieces] = useState<Piece[]>([]);
  const [refusing, setRefusing] = useState(false);
  const [refusal, setRefusal] = useState<CounterRefusalReason | null>(null);
  const [refusalNote, setRefusalNote] = useState("");
  const [result, setResult] = useState<{ r: RedeemResult; id: string } | null>(null);
  const [refused, setRefused] = useState(false);
  const stepRef = useRef<HTMLHeadingElement>(null);

  // each step's heading takes the focus (a screen reader hears the new step)
  useEffect(() => {
    if (preview || result || refused || refusing) stepRef.current?.focus();
  }, [preview, result, refused, refusing]);

  function fail(err: unknown) {
    if (isUnauthorized(err)) return onExpired();
    setError({ api: err });
  }

  async function check(value: string) {
    if (!/^\d{6}$/.test(value)) {
      setError({ key: "rb.receive.code_short" });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const p = await lookupReturn(vendorId, value, branchId);
      setPieces(Array.from({ length: p.quantity || 1 }, () => ({ condition: null, note: "" })));
      setRefusing(false);
      setRefusal(null);
      setRefusalNote("");
      setPreview(p);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const setPiece = (i: number, patch: Partial<Piece>) => {
    setPieces((ps) => ps.map((p, k) => (k === i ? { ...p, ...patch } : p)));
    if (error) setError(null);
  };

  async function confirm() {
    if (!preview) return;
    if (pieces.some((p) => !p.condition)) return setError({ key: "rb.v1.inspect.choose" });
    if (pieces.some((p) => p.condition === "CUSTOMER_DAMAGE" && p.note.trim().length < NOTE_MIN)) {
      return setError({ key: "rb.v1.inspect.note_short" });
    }
    setBusy(true);
    setError(null);
    try {
      const r = await redeemReturn(
        vendorId,
        code,
        branchId,
        pieces.map((p) => ({ condition: p.condition!, ...(p.note.trim() ? { note: p.note.trim() } : {}) })),
      );
      setResult({ r, id: preview.return_id });
      setPreview(null);
      setCode("");
      onReceived(preview.return_id);
    } catch (err) {
      // a refusal at this point (used meanwhile, expired, wrong branch, closed): back to the code
      if (err instanceof ApiError && err.status !== 401 && err.status !== 400) setPreview(null);
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function refuse() {
    if (!preview) return;
    if (!refusal) return setError({ key: "rb.v1.refuse.choose" });
    if (refusal === "OTHER" && refusalNote.trim().length < NOTE_MIN) return setError({ key: "rb.v1.inspect.note_short" });
    setBusy(true);
    setError(null);
    try {
      await refuseAtCounter(vendorId, code, branchId, refusal, refusalNote.trim() || undefined);
      const id = preview.return_id;
      setPreview(null);
      setRefusing(false);
      setCode("");
      setRefused(true);
      onReceived(id);
    } catch (err) {
      if (err instanceof ApiError && err.status !== 401 && err.status !== 400) setPreview(null);
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  function another() {
    setResult(null);
    setRefused(false);
    setPreview(null);
    setRefusing(false);
    setError(null);
    setCode("");
  }

  const allowedName = preview?.allowed_branch?.name ?? "";
  const blockedText =
    preview?.blocked_reason === "WRONG_BRANCH_FOR_EXCHANGE"
      ? fillRb(t("rb.preview.blocked.WRONG_BRANCH_FOR_EXCHANGE"), { branch: allowedName })
      : preview?.blocked_reason === "RETURN_WRONG_BRANCH"
        ? fillRb(t("rb.v1.blocked.RETURN_WRONG_BRANCH"), { branch: allowedName })
        : preview?.blocked_reason === "BRANCH_HOURS_NOT_SET"
          ? t("rb.v1.blocked.BRANCH_HOURS_NOT_SET")
        : preview?.blocked_reason === "BRANCH_CLOSED_FOR_RETURNS"
          ? fillRb(t("rb.v1.blocked.BRANCH_CLOSED_FOR_RETURNS"), {
              next: preview.next_open_at ? fillRb(t("rb.v1.next_open"), { when: formatDateTime(preview.next_open_at, lang) }) : "",
            })
          : preview?.blocked_reason === "SELF_DECISION_FORBIDDEN"
            ? t("rb.preview.blocked.SELF_DECISION_FORBIDDEN")
            : null;
  const damaged = pieces.some((p) => p.condition === "CUSTOMER_DAMAGE");

  return (
    <DwDialog title={t("rb.receive.title")} onClose={onClose} busy={busy} testId="rb-receive-dialog">
      <div className="dw-form">
        <p className="rb-at" data-testid="rb-receive-branch">
          <strong>{fillRb(t("rb.receive.at"), { branch: branchName })}</strong>
          {isOwner && !result && !refused && <span className="dw-muted"> {t("rb.receive.at_owner")}</span>}
        </p>
        {error && (
          <div className="error-banner" role="alert" data-testid="rb-receive-error">
            {uiErrorText(error, lang)}
          </div>
        )}

        {result ? (
          <div className="rb-result" data-testid="rb-result">
            <h3 ref={stepRef} tabIndex={-1} className="rb-step-title">{t(result.r.desired_outcome === "EXCHANGE" && !result.r.awaiting_owner ? "rb.tl.exchanged" : "rb.tl.received")}</h3>
            <div role="status" aria-live="polite">
              {resultLines(result.r, lang, t).map((line, i, all) => (
                <p key={i} className={i === all.length - 1 ? "rb-result-money" : "rb-result-line"} data-testid={i === all.length - 1 ? "rb-result-money" : undefined}>
                  {line}
                </p>
              ))}
            </div>
            <div className="dw-dialog-actions">
              <button type="button" className="dw-btn" onClick={onClose} data-testid="rb-done">{t("rb.result.done")}</button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={another} data-testid="rb-another">{t("rb.result.another")}</button>
            </div>
          </div>
        ) : refused ? (
          <div className="rb-result" data-testid="rb-refused">
            <h3 ref={stepRef} tabIndex={-1} className="rb-step-title">{t("rb.tl.refused_at_counter")}</h3>
            <p role="status" aria-live="polite" className="rb-result-line">{t("rb.v1.refuse.done")}</p>
            <div className="dw-dialog-actions">
              <button type="button" className="dw-btn" onClick={onClose}>{t("rb.result.done")}</button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={another}>{t("rb.result.another")}</button>
            </div>
          </div>
        ) : preview && refusing ? (
          <form
            className="rb-preview"
            data-testid="rb-refuse-form"
            onSubmit={(e) => {
              e.preventDefault();
              void refuse();
            }}
          >
            <h3 ref={stepRef} tabIndex={-1} className="rb-step-title">{t("rb.v1.refuse.title")}</h3>
            <p className="dw-muted">{t("rb.v1.refuse.lead")}</p>
            <ItemLine item={preview.item} lang={lang} t={t} />
            <fieldset className="rb-condition">
              <legend className="dw-field">{t("rb.v1.refuse.reason")}</legend>
              {/* owner's correction: an employee refuses only a wrong piece or missing pieces */}
              {COUNTER_REFUSAL_REASONS.filter((c) => isOwner || c !== "OTHER").map((c) => (
                <label key={c} className={`rb-cond-opt${refusal === c ? " is-on" : ""}`}>
                  <input type="radio" name="rb-refusal" value={c} checked={refusal === c} onChange={() => setRefusal(c)} disabled={busy} data-testid={`rb-refusal-${c}`} />
                  <span>{t(`rb.v1.refuse.${c}`)}</span>
                </label>
              ))}
            </fieldset>
            {!isOwner && <p className="dw-muted">{t("rb.v1.refuse.other_owner")}</p>}
            <label className="dw-field">
              {t(refusal === "OTHER" ? "rb.v1.refuse.note_required" : "rb.v1.refuse.note")}
              <textarea className="dw-input" rows={2} maxLength={NOTE_MAX} value={refusalNote} disabled={busy} onChange={(e) => setRefusalNote(e.target.value)} data-testid="rb-refusal-note" />
            </label>
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn dw-btn-danger" disabled={busy} aria-busy={busy} data-testid="rb-refusal-confirm">{t("rb.v1.refuse.confirm")}</button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setRefusing(false)} disabled={busy}>{t("rb.cancel")}</button>
            </div>
          </form>
        ) : preview ? (
          <div className="rb-preview" data-testid="rb-preview">
            <h3 ref={stepRef} tabIndex={-1} className="rb-step-title">{t("rb.preview.title")}</h3>
            <p className="dw-muted" dir="auto">
              {fillRb(t("rb.preview.line"), { outcome: t(`rb.outcome.${preview.outcome}`), n: preview.order_number })}
            </p>
            <ItemLine item={preview.item} lang={lang} t={t} testId="rb-preview-item" />
            {preview.replacement && (
              <>
                <p className="rb-label">{t("rb.preview.replacement")}</p>
                <ItemLine item={preview.replacement} lang={lang} t={t} testId="rb-preview-replacement" />
              </>
            )}
            <p className="rb-money" data-testid="rb-preview-money">{moneyLine(preview.money, lang, t)}</p>
            <ul className="rb-facts">
              <li>{fillRb(t("rb.preview.valid_until"), { date: formatDateTime(preview.code_expires_at, lang) })}</li>
              <li>{fillRb(t("rb.v1.allowed"), { branch: allowedName })}</li>
            </ul>
            {blockedText ? (
              <p className="rb-blocked" role="alert" data-testid="rb-preview-blocked">{blockedText}</p>
            ) : (
              <fieldset className="rb-inspect" data-testid="rb-inspect">
                <legend className="rb-step-sub">{t("rb.v1.inspect.title")}</legend>
                <p className="dw-muted">{fillRb(t("rb.v1.inspect.lead"), { n: pieces.length })}</p>
                {pieces.map((p, i) => (
                  <div key={i} className="rb-piece" data-testid={`rb-piece-${i + 1}`}>
                    <p className="rb-piece-title">{fillRb(t("rb.v1.inspect.piece"), { n: i + 1, total: pieces.length })}</p>
                    <div className="rb-piece-opts" role="radiogroup" aria-label={fillRb(t("rb.v1.inspect.piece"), { n: i + 1, total: pieces.length })}>
                      {UNIT_CONDITIONS.map((c) => (
                        <label key={c} className={`rb-cond-opt${p.condition === c ? " is-on" : ""}${c === "CUSTOMER_DAMAGE" ? " is-warn" : ""}`}>
                          <input type="radio" name={`rb-piece-${i}`} value={c} checked={p.condition === c} onChange={() => setPiece(i, { condition: c })} disabled={busy} data-testid={`rb-piece-${i + 1}-${c}`} />
                          <span>
                            <strong>{t(`rb.v1.cond.${c}`)}</strong>
                            <small className="dw-muted">{t(`rb.v1.cond.${c}.hint`)}</small>
                          </span>
                        </label>
                      ))}
                    </div>
                    {p.condition === "CUSTOMER_DAMAGE" && (
                      <label className="dw-field">
                        {t("rb.v1.inspect.note")}
                        <textarea className="dw-input" rows={2} maxLength={NOTE_MAX} value={p.note} disabled={busy} onChange={(e) => setPiece(i, { note: e.target.value })} aria-required="true" data-testid={`rb-piece-${i + 1}-note`} />
                      </label>
                    )}
                  </div>
                ))}
                {damaged && <p className="rb-warn" data-testid="rb-inspect-owner">{t(preview.outcome === "EXCHANGE" ? "rb.v1.inspect.summary_exchange_off" : "rb.v1.inspect.summary_owner")}</p>}
                <p className="dw-muted">{t("rb.v1.inspect.mismatch")}</p>
                <p className="dw-muted">{t("rb.v1.final")}</p>
              </fieldset>
            )}
            <div className="dw-dialog-actions">
              {!blockedText && (
                <button type="button" className="dw-btn" onClick={() => void confirm()} disabled={busy} aria-busy={busy} data-testid="rb-confirm">
                  {busy ? t("rb.receive.confirming") : t("rb.v1.confirm")}
                </button>
              )}
              {preview.can_refuse_here && (
                <button
                  type="button"
                  className="dw-btn dw-btn-quiet"
                  onClick={() => {
                    setError(null);
                    setRefusing(true);
                  }}
                  disabled={busy}
                  data-testid="rb-refuse"
                >
                  {t("rb.v1.refuse")}
                </button>
              )}
              <button type="button" className="dw-btn dw-btn-quiet" onClick={another} disabled={busy} data-testid="rb-change">{t("rb.receive.change")}</button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void check(code);
            }}
          >
            <ReturnCodeField
              value={code}
              onChange={(v) => {
                setCode(v);
                if (error) setError(null);
              }}
              onEnter={(v) => void check(v)}
              disabled={busy}
              invalid={Boolean(error)}
              t={t}
            />
            <div className="dw-dialog-actions">
              <button type="submit" className="dw-btn" disabled={busy} aria-busy={busy} data-testid="rb-check">
                {busy ? t("rb.receive.checking") : t("rb.receive.check")}
              </button>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={onClose} disabled={busy}>{t("rb.cancel")}</button>
            </div>
          </form>
        )}
      </div>
    </DwDialog>
  );
}
