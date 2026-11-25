"use client";

import { useEffect, useState } from "react";
import { apiFetch, ApiError, newIdempotencyKey } from "@/lib/api";
import { apiErrorMessage } from "@/lib/apiErrors";
import "@/lib/deliveryCalendarText";
import { useLang, useT } from "@/lib/useLang";
import DeliverySlotPicker, { type PickerSlot, type SlotChoice } from "./DeliverySlotPicker";

/**
 * «التوصيل v2»: the shopper chooses a new delivery time for her order - the
 * branch's open times of the next seven days (GET …/reschedule-slots), as
 * days and times, then «تأكيد الموعد الجديد». Nothing is held until she
 * confirms; the server re-checks the time under its lock.
 */
export default function RescheduleSlotPanel({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const [slots, setSlots] = useState<PickerSlot[] | null>(null);
  const [choice, setChoice] = useState<SlotChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    apiFetch<{ slots: PickerSlot[] }>(`/customers/me/orders/${orderId}/reschedule-slots`).then(
      (r) => alive && setSlots(r.slots),
      (err: unknown) => {
        if (!alive) return;
        setSlots([]);
        setError(apiErrorMessage(err, lang));
      },
    );
    return () => {
      alive = false;
    };
  }, [orderId, lang, reload]);

  async function confirm() {
    if (!choice) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/customers/me/orders/${orderId}/reschedule`, {
        method: "POST",
        body: { delivery_window_id: choice.windowId, scheduled_date: choice.date },
        idempotencyKey: newIdempotencyKey("customer-reschedule"),
      });
      onDone();
    } catch (err) {
      setError(apiErrorMessage(err, lang));
      // the time may have just filled up: show the times again
      if (err instanceof ApiError && err.status === 409) {
        setChoice(null);
        setReload((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="reschedule-panel" style={{ marginTop: 12, display: "grid", gap: 8 }} data-testid={`reschedule-${orderId}`}>
      <div className="muted">{t("ord.new_slot")}</div>
      {slots === null ? (
        <div className="skeleton" style={{ height: 80 }} aria-busy="true" />
      ) : (
        <DeliverySlotPicker slots={slots} value={choice} onChange={setChoice} testId={`reschedule-picker-${orderId}`} />
      )}
      {error && <div className="error-banner" role="alert">{error}</div>}
      <div>
        <button type="button" className="button" disabled={busy || !choice} onClick={confirm} data-testid={`reschedule-confirm-${orderId}`}>
          {t("ord.confirm_slot")}
        </button>
      </div>
    </div>
  );
}
