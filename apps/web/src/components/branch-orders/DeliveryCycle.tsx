"use client";

import { useEffect, useState, type ReactNode } from "react";
import DeliverySlotPicker, { expectedSlotText, type PickerSlot, type SlotChoice } from "@/components/DeliverySlotPicker";
import { ApiError } from "@/lib/api";
import { exactTime, fetchStoreRescheduleSlots, money, type ActionKey, type DeliveryCycle, type OrderDetail, type QueueAction } from "@/lib/branchOrders";
import { fillBo } from "@/lib/branchOrdersText";
import "@/lib/deliveryCycleText";
import type { Lang } from "@/lib/i18n";

/** «التوصيل v2» (package B): the delivery steps that open a dialog here. */
export const DELIVERY_DIALOGS = ["mark_delivered", "mark_delivery_failed", "reschedule", "parcel_returned", "close_returned", "resolve_dispute"] as const;
export type DeliveryDialog = (typeof DELIVERY_DIALOGS)[number];

const minutes = (m: number | null) => (m === null ? "" : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);

/**
 * Where a delivery order stands after the courier (store only): attempts, the
 * last failure and its reason, «بانتظار عودة الطرد», the parcel back, how
 * «تم التوصيل» was confirmed, a missed hand-over, the owner's decision on
 * «لم يصلني», and every time change.
 */
export function DeliveryCycleSection({ d, lang, t }: { d: DeliveryCycle; lang: Lang; t: (k: string) => string }) {
  const role = (r: string | null) => (r === "OWNER" ? t("bo.actor.owner") : r === "BRANCH_EMPLOYEE" ? t("bo.actor.employee") : r === "CUSTOMER" ? t("bo.actor.customer") : "");
  const show = d.state || d.failure || d.confirmation || d.dispute || d.reschedules.length > 0 || d.handover_missed_at;
  if (!show) return null;
  return (
    <section className="bo-sec" aria-labelledby="bo-sec-delivery" data-testid="bo-delivery">
      <h3 id="bo-sec-delivery" className="bo-sec-title">{t("bo.dv.sec")}</h3>
      {d.state && (
        <p className={d.state === "parcel_returned" ? "bo-muted" : "bo-warn"} data-testid="bo-delivery-state">
          <strong>{t(`bo.dv.state.${d.state}`)}</strong>
          {d.state === "return_pending" && d.return_pending && (
            <span> · {fillBo(t("bo.dv.since"), { when: exactTime(d.return_pending.since, lang) })} · {t(`bo.dv.code.${d.return_pending.reason}`)}</span>
          )}
          {d.state === "handover_missed" && d.handover_missed_at && <span> · {exactTime(d.handover_missed_at, lang)}</span>}
        </p>
      )}
      <dl className="bo-facts">
        {d.attempts > 0 && (
          <div>
            <dt>{t("bo.dv.attempts")}</dt>
            <dd>{d.attempts}</dd>
          </div>
        )}
        {d.failure && (
          <div data-testid="bo-delivery-failure">
            <dt>{t("bo.dv.failure")}</dt>
            <dd>
              {t(`bo.dv.code.${d.failure.reason_code}`)}
              {d.failure.note && <span className="bo-muted" dir="auto"> · {d.failure.note}</span>}
            </dd>
          </div>
        )}
        {d.confirmation && (
          <div data-testid="bo-delivery-confirmation">
            <dt>{t("bo.dv.confirmation")}</dt>
            <dd>
              {t(`bo.dv.code.${d.confirmation.source}`)}
              {d.confirmation.by_role && <span className="bo-muted"> · {role(d.confirmation.by_role)}</span>}
              {d.confirmation.note && <span className="bo-muted" dir="auto"> · {d.confirmation.note}</span>}
            </dd>
          </div>
        )}
        {d.parcel_returned && (
          <div data-testid="bo-delivery-returned">
            <dt>{t("bo.dv.returned")}</dt>
            <dd>
              {exactTime(d.parcel_returned.at, lang)} · {role(d.parcel_returned.by_role)}
              {d.parcel_returned.note && <span className="bo-muted" dir="auto"> · {d.parcel_returned.note}</span>}
            </dd>
          </div>
        )}
        {d.dispute && (
          <div>
            <dt>{t("bo.dv.dispute")}</dt>
            <dd>{t(`bo.dv.code.${d.dispute.resolution}`)}</dd>
          </div>
        )}
      </dl>
      {d.reschedules.length > 0 && (
        <div data-testid="bo-delivery-reschedules">
          <p className="bo-label">{t("bo.dv.reschedules")}</p>
          <ol className="bo-dv-list">
            {d.reschedules.map((r) => (
              <li key={r.at}>
                <span dir="ltr">
                  {r.from?.date ?? "—"} {minutes(r.from?.start_minute ?? null)} → {r.to?.date} {minutes(r.to?.start_minute ?? null)}–{minutes(r.to?.end_minute ?? null)}
                </span>
                <span className="bo-muted"> · {t(`bo.dv.code.${r.trigger}`)} · {role(r.by_role)} · {exactTime(r.at, lang)}</span>
                {r.note && <span className="bo-muted" dir="auto"> · {r.note}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

/** The body of each delivery dialog; the parent's Modal frames it and runs the action. */
export function DeliveryDialogBody({
  kind,
  vendorId,
  branchId,
  order,
  action,
  isOwner,
  lang,
  t,
  busy,
  error,
  run,
  onClose,
}: {
  kind: DeliveryDialog;
  vendorId: string;
  branchId: string;
  order: OrderDetail;
  action: QueueAction | null;
  isOwner: boolean;
  lang: Lang;
  t: (k: string) => string;
  busy: boolean;
  error: ReactNode;
  run: (key: ActionKey, body: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const [code, setCode] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [local, setLocal] = useState<string | null>(null);
  const [slots, setSlots] = useState<PickerSlot[] | null>(null);
  const [slot, setSlot] = useState<SlotChoice | null>(null);

  useEffect(() => {
    if (kind !== "reschedule") return;
    let alive = true;
    fetchStoreRescheduleSlots(vendorId, branchId, order.id).then(
      (r) => alive && setSlots(r.slots),
      (err: unknown) => {
        if (!alive) return;
        setSlots([]);
        setLocal(err instanceof ApiError && err.status === 403 ? t("bo.dv.err.owner_reschedule") : t("bo.err.changed"));
      },
    );
    return () => {
      alive = false;
    };
  }, [kind, vendorId, branchId, order.id, t]);

  const codes = (action?.codes ?? []) as string[];
  const minNote = kind === "mark_delivery_failed" ? (code === "OTHER" ? 10 : 0) : kind === "parcel_returned" ? 3 : kind === "close_returned" ? 0 : 5;
  const noteLabel =
    kind === "mark_delivered" ? t("bo.dv.f.confirm_note")
      : kind === "mark_delivery_failed" ? (code === "OTHER" ? t("bo.dv.f.other_note") : t("bo.dv.f.failure_note"))
      : kind === "reschedule" ? t("bo.dv.f.contact_note")
      : kind === "parcel_returned" ? t("bo.dv.f.returned_note")
      : t("bo.dv.f.decision_note");
  const needsCode = kind === "mark_delivered" || kind === "mark_delivery_failed" || kind === "resolve_dispute";

  function submit() {
    setLocal(null);
    if (needsCode && !code) return setLocal(t("bo.dv.err.pick"));
    if (Array.from(note.trim()).length < minNote) return setLocal(fillBo(t("bo.dv.err.note_min"), { n: minNote }));
    if (kind === "reschedule" && !slot) return setLocal(t("bo.dv.err.pick_slot"));
    const n = note.trim();
    switch (kind) {
      case "mark_delivered":
        return run("mark_delivered", { confirmation_source: code, note: n });
      case "mark_delivery_failed":
        return run("mark_delivery_failed", { reason_code: code, ...(n ? { note: n } : {}) });
      case "reschedule":
        return run("reschedule", { delivery_window_id: slot!.windowId, scheduled_date: slot!.date, note: n });
      case "parcel_returned":
        return run("parcel_returned", { note: n });
      case "close_returned":
        return run("close_returned", {});
      case "resolve_dispute":
        return run("resolve_dispute", { resolution: code, note: n });
    }
  }

  const refundLeft = (order.payment.total ?? 0) - (order.payment.refunded ?? 0);
  const chosen = slot && slots ? slots.find((s) => s.delivery_window_id === slot.windowId && s.date === slot.date) : undefined;

  return (
    <div className="bo-dv-dialog" data-testid={`bo-dv-${kind}`}>
      <p>{t(`bo.dv.lead.${kind}`)}</p>
      {kind === "mark_delivered" && order.payment.amount_due !== null && (
        <p className="bo-collect">{fillBo(t("bo.delivered.collect"), { amount: money(order.payment.amount_due, lang) })}</p>
      )}
      {kind === "mark_delivery_failed" && <p className="bo-warn">{t(action?.returns_parcel ? "bo.dv.failed.second" : "bo.dv.failed.first")}</p>}
      {kind === "parcel_returned" && (
        <p className="bo-warn">{t(order.payment_method === "COD" ? "bo.dv.returned.cod" : "bo.dv.returned.online")}</p>
      )}
      {kind === "close_returned" && (
        <dl className="bo-cancel-effects">
          <div>
            <dt>{t("bo.cancel.e.stock")}</dt>
            <dd>{order.item_count === 1 ? t("bo.cancel.stock_one") : fillBo(t("bo.cancel.stock_n"), { n: order.item_count })}</dd>
          </div>
          <div>
            <dt>{t("bo.cancel.e.payment")}</dt>
            <dd>{isOwner ? fillBo(t("bo.cancel.pay_online_amount"), { amount: money(refundLeft, lang) }) : t("bo.cancel.pay_online")}</dd>
          </div>
        </dl>
      )}
      {needsCode && (
        <fieldset className="bo-dv-codes" disabled={busy}>
          <legend className="bo-label">{t(`bo.dv.pick.${kind}`)}</legend>
          {codes.map((c) => (
            <label key={c} className="bo-cancel-opt">
              <input type="radio" name={`bo-dv-${kind}`} checked={code === c} onChange={() => { setCode(c); setLocal(null); }} data-testid={`bo-dv-code-${c}`} />
              <span>{t(`bo.dv.code.${c}`)}</span>
            </label>
          ))}
        </fieldset>
      )}
      {kind === "reschedule" &&
        (slots === null ? (
          <div className="skeleton" style={{ height: 80 }} aria-busy="true" />
        ) : (
          <DeliverySlotPicker slots={slots} value={slot} onChange={setSlot} testId="bo-dv-slot" />
        ))}
      {kind === "reschedule" && chosen && <p className="bo-muted">{fillBo(t("bo.dv.shopper_told"), { when: expectedSlotText(t, lang, chosen) })}</p>}
      {kind !== "close_returned" && (
        <label className="bo-dv-note">
          <span className="bo-label">{noteLabel}</span>
          <textarea className="bo-input" rows={2} maxLength={500} dir="auto" value={note} onChange={(e) => setNote(e.target.value)} data-testid="bo-dv-note" />
        </label>
      )}
      {(local || error) && <p className="bo-error" role="alert">{local ?? error}</p>}
      <div className="bo-row bo-dialog-actions">
        <button
          type="button"
          className={`bo-btn ${kind === "mark_delivery_failed" ? "bo-btn-danger" : "bo-btn-primary"}`}
          disabled={busy}
          aria-busy={busy}
          onClick={submit}
          data-testid="bo-dv-submit"
        >
          {t(`bo.dv.submit.${kind}`)}
        </button>
        <button type="button" className="bo-btn bo-btn-quiet" disabled={busy} onClick={onClose}>
          {t("bo.close")}
        </button>
      </div>
    </div>
  );
}
