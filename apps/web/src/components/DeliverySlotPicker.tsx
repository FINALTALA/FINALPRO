"use client";

import { useId, useMemo } from "react";
import "@/lib/deliveryCalendarText";
import { useLang, useT } from "@/lib/useLang";
import "./deliverySlotPicker.css";

export interface PickerSlot {
  delivery_window_id: string;
  date: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
}
export interface SlotChoice {
  windowId: string;
  date: string;
}

const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ""));

function palestineToday(): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hebron", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return p; // en-CA = YYYY-MM-DD
}
const plusDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** «موعد التوصيل المتوقع: الثلاثاء 8 ديسمبر · 10:00–14:00» - never a firm promise. */
export function expectedSlotText(t: (k: string) => string, lang: string, slot: { date: string; start_time: string; end_time: string }): string {
  const when = `${new Intl.DateTimeFormat(lang === "ar" ? "ar-PS-u-nu-latn" : "en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${slot.date}T00:00:00.000Z`))} · ⁦${slot.start_time}–${slot.end_time}⁩`;
  return fill(t("ds.expected"), { when });
}

/**
 * «التوصيل v2»: the shopper chooses a delivery time - the days that have an
 * open time (the next seven days only, as the server lists them), then that
 * day's times. No window id and no typed date anywhere. The chosen time is
 * always shown as «موعد التوصيل المتوقع: …».
 */
export default function DeliverySlotPicker({
  slots,
  value,
  onChange,
  testId = "slot-picker",
}: {
  slots: PickerSlot[];
  value: SlotChoice | null;
  onChange: (c: SlotChoice) => void;
  testId?: string;
}) {
  const t = useT();
  const lang = useLang();
  const name = useId();
  const today = palestineToday();
  const days = useMemo(() => [...new Set(slots.map((s) => s.date))].sort(), [slots]);
  const day = value?.date && days.includes(value.date) ? value.date : null;
  const chosen = value ? slots.find((s) => s.delivery_window_id === value.windowId && s.date === value.date) : undefined;
  const dayLabel = (date: string) => {
    if (date === today) return t("ds.today");
    if (date === plusDays(today, 1)) return t("ds.tomorrow");
    return new Intl.DateTimeFormat(lang === "ar" ? "ar-PS-u-nu-latn" : "en-GB", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T00:00:00.000Z`));
  };
  const dateLabel = (date: string) =>
    new Intl.DateTimeFormat(lang === "ar" ? "ar-PS-u-nu-latn" : "en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(`${date}T00:00:00.000Z`));

  if (slots.length === 0) return <p className="dsp-none" data-testid={`${testId}-none`}>{t("ds.none")}</p>;

  const pickDay = (date: string) => {
    const first = slots.find((s) => s.date === date);
    if (first) onChange({ windowId: first.delivery_window_id, date });
  };

  return (
    <div className="dsp" data-testid={testId}>
      <fieldset className="dsp-set">
        <legend className="dsp-legend">{t("ds.days")}</legend>
        <div className="dsp-days" role="radiogroup" aria-label={t("ds.days")}>
          {days.map((d) => {
            const n = slots.filter((s) => s.date === d).length;
            return (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={d === day}
                className={`dsp-day${d === day ? " is-on" : ""}`}
                onClick={() => pickDay(d)}
                data-testid={`${testId}-day-${d}`}
              >
                <span className="dsp-day-name">{dayLabel(d)}</span>
                <span className="dsp-day-date">{dateLabel(d)}</span>
                <span className="dsp-day-n">{fill(t("ds.n_times"), { n })}</span>
              </button>
            );
          })}
        </div>
      </fieldset>
      {day ? (
        <fieldset className="dsp-set">
          <legend className="dsp-legend">{t("ds.times")}</legend>
          <div className="dsp-times">
            {slots
              .filter((s) => s.date === day)
              .map((s) => {
                const on = value?.windowId === s.delivery_window_id && value?.date === s.date;
                return (
                  <label key={s.delivery_window_id} className={`dsp-time${on ? " is-on" : ""}`} data-testid={`${testId}-time-${s.delivery_window_id}`}>
                    <input type="radio" name={name} checked={on} onChange={() => onChange({ windowId: s.delivery_window_id, date: s.date })} />
                    <span dir="ltr">{s.start_time}–{s.end_time}</span>
                  </label>
                );
              })}
          </div>
        </fieldset>
      ) : (
        <p className="dsp-hint">{t("ds.pick")}</p>
      )}
      {chosen && (
        <p className="dsp-expected" aria-live="polite" data-testid={`${testId}-expected`}>
          <b>{expectedSlotText(t, lang, chosen)}</b>
          <span>{t("ds.expected_note")}</span>
        </p>
      )}
    </div>
  );
}
