"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import DeliveryLeadTimeCard from "@/components/DeliveryLeadTimeCard";
import { useBranchWorkspace } from "@/components/owner/BranchWorkspace";
import { ApiError } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import {
  addDatedWindow,
  addDaysIso,
  addWindow,
  closeDay,
  copyCalendar,
  deleteWindow,
  fetchCalendar,
  fetchSlotOrders,
  monthGridStart,
  ordersHref,
  pauseWindow,
  reopenDay,
  reopenWindowDate,
  resumeWindow,
  setDateCapacity,
  startDatedCalendar,
  stopDay,
  stopWindowDate,
  updateDatedWindow,
  updateWindow,
  weekStart,
  type CalendarDay,
  type CalendarTemplateWindow,
  type CalendarWindow,
  type CopyResult,
  type DeliveryCalendarData,
  type SlotOrder,
  type TemplateWindow,
} from "@/lib/branchDelivery";
import "@/lib/deliveryCalendarText";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import DwDialog from "./DwDialog";
import "./deliveryBoard.css";
import "./deliveryCalendar.css";

const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ""));
const span = (w: { start_time: string; end_time: string }) => `${w.start_time}–${w.end_time}`;
/** A time range inside running text: isolated left-to-right, never flipped in Arabic. */
const isoSpan = (w: { start_time: string; end_time: string }) => `⁦${span(w)}⁩`;
const toMin = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
const HOUR_PX = 44;
const BOOKABLE: CalendarWindow["status"][] = ["OPEN", "FULL", "CUTOFF_PASSED"];

type View = "week" | "month";
type Action = { label: string; open: Dialog; testId: string; danger?: boolean };
type Dialog =
  | { kind: "start" }
  | { kind: "addDated"; date: string }
  | { kind: "editDated" | "dateCapacity" | "stopDate" | "reopenDate"; w: CalendarWindow; date: string }
  | { kind: "pause" | "resume" | "delete"; id: string; label: string; date?: string; weekly: boolean }
  | { kind: "stopDay" | "closeDay" | "reopenDay"; date: string }
  | { kind: "copyDay"; from: string }
  | { kind: "copyWeek"; from: string }
  | { kind: "copyTemplate" }
  | { kind: "addWeekly" }
  | { kind: "weeklyCapacity"; w: CalendarTemplateWindow }
  | { kind: "sheet"; title: string; actions: Action[] };

/**
 * «التوصيل v2 - تقويم التوصيل بالتواريخ»: the branch's real delivery
 * calendar. A week (days as columns, hours as rows, windows as blocks - the
 * main view) or a compact month (each day's state, windows, load); a day
 * opens its details below. The owner creates and edits windows of exact
 * dates, the capacity of one date, stops bookings, closes a day, and copies a
 * day / a week / the weekly template; before an action that touches booked
 * orders she sees those orders - none is ever moved. The branch employee
 * reads. Every state is the server's (the shopper's own rule).
 */
export default function DeliveryCalendar({ vendorId, branchId }: { vendorId: string; branchId: string }) {
  const t = useT();
  const lang = useLang();
  const ws = useBranchWorkspace(vendorId);
  const onExpired = useSessionExpiredRedirect();
  const owner = ws.isOwner;
  const [view, setView] = useState<View>("week");
  const [anchor, setAnchor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [data, setData] = useState<DeliveryCalendarData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [focusWindow, setFocusWindow] = useState<string | null>(null);

  const range = useMemo(() => {
    if (!anchor) return null;
    return view === "week" ? { from: weekStart(anchor), days: 7 } : { from: monthGridStart(anchor), days: 42 };
  }, [anchor, view]);

  useEffect(() => {
    let alive = true;
    // first load: today's week (the server knows "today" in Palestine time)
    const from = range?.from ?? weekStart(new Date().toISOString().slice(0, 10));
    const days = range?.days ?? 7;
    fetchCalendar(vendorId, branchId, from, days).then(
      (d) => {
        if (!alive) return;
        if (!anchor) {
          setAnchor(d.today);
          setSelected(d.today);
          if (weekStart(d.today) !== d.from) return; // re-read the right week
        }
        setData(d);
        setLoadError(null);
      },
      (err: unknown) => {
        if (!alive) return;
        if (isUnauthorized(err)) return onExpired();
        setLoadError(err instanceof ApiError && err.status === 403 ? "dw.err.forbidden" : "dw.err.load");
      },
    );
    return () => {
      alive = false;
    };
  }, [vendorId, branchId, range, reload, anchor, onExpired]);

  const done = (message: string) => {
    setDialog(null);
    setNotice(message);
    setReload((n) => n + 1);
  };

  if (loadError && !data) return <div className="error-banner" role="alert" data-testid="dw-error">{t(loadError)}</div>;
  if (!data || !anchor) return <div className="skeleton" style={{ height: 420, width: "100%" }} aria-busy="true" />;

  const today = data.today;
  const dated = data.mode === "DATED";
  const fmtDate = (date: string, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(lang === "ar" ? "ar-PS-u-nu-latn" : "en-GB", { timeZone: "UTC", ...opts }).format(new Date(`${date}T00:00:00.000Z`));
  const dayTitle = (date: string) => `${date === today ? t("dw.today") + " · " : ""}${fmtDate(date, { weekday: "long", day: "numeric", month: "long" })}`;
  const rangeLabel =
    view === "week"
      ? `${fmtDate(data.from, { day: "numeric", month: "short" })} – ${fmtDate(addDaysIso(data.from, 6), { day: "numeric", month: "short", year: "numeric" })}`
      : fmtDate(anchor, { month: "long", year: "numeric" });
  const deadlineText = (iso: string) =>
    new Intl.DateTimeFormat(lang === "ar" ? "ar-PS-u-nu-latn" : "en-GB", { timeZone: "Asia/Hebron", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));

  const move = (dir: -1 | 1) => {
    const next = view === "week" ? addDaysIso(anchor, dir * 7) : (() => {
      const d = new Date(`${anchor.slice(0, 7)}-01T00:00:00.000Z`);
      d.setUTCMonth(d.getUTCMonth() + dir);
      return d.toISOString().slice(0, 10);
    })();
    setAnchor(next);
    setSelected(view === "week" ? addDaysIso(selected ?? anchor, dir * 7) : next);
  };
  const goTo = (date: string) => {
    setAnchor(date);
    setSelected(date);
  };

  const day: CalendarDay | undefined = data.days.find((d) => d.date === selected) ?? undefined;
  const writable = (date: string) => owner && date >= today;

  // ---- owner actions of the chosen day and of its windows
  const dayActions = (d: CalendarDay): Action[] => {
    if (!writable(d.date)) return [];
    const list: Action[] = [];
    if (dated) list.push({ label: t("dc.act.add_window"), open: { kind: "addDated", date: d.date }, testId: "dc-act-add" });
    if (d.windows.some((w) => BOOKABLE.includes(w.status))) list.push({ label: t("dw.act.stop_day"), open: { kind: "stopDay", date: d.date }, testId: "dw-act-stop-day" });
    if (d.windows.length > 0 && d.status !== "CLOSED") list.push({ label: t("dw.act.close_day"), open: { kind: "closeDay", date: d.date }, testId: "dw-act-close-day", danger: true });
    if (d.windows.some((w) => w.status === "BOOKING_STOPPED" || (w.status === "CLOSED" && w.closed_source === "DATE")))
      list.push({ label: t("dw.act.reopen_day"), open: { kind: "reopenDay", date: d.date }, testId: "dw-act-reopen-day" });
    if (dated && d.windows.length > 0) list.push({ label: t("dc.act.copy_day"), open: { kind: "copyDay", from: d.date }, testId: "dc-act-copy-day" });
    return list;
  };
  const windowActions = (w: CalendarWindow, date: string): Action[] => {
    if (!writable(date) || w.status === "PAST") return [];
    const list: Action[] = [];
    if (w.dated) list.push({ label: t("dc.act.edit"), open: { kind: "editDated", w, date }, testId: "dc-act-edit" });
    if (w.status !== "CLOSED") list.push({ label: t("dc.act.date_capacity"), open: { kind: "dateCapacity", w, date }, testId: "dc-act-capacity" });
    if (BOOKABLE.includes(w.status)) list.push({ label: t("dw.act.stop_date"), open: { kind: "stopDate", w, date }, testId: "dw-act-stop-date" });
    if (w.status === "BOOKING_STOPPED" || (w.status === "CLOSED" && w.closed_source === "DATE"))
      list.push({ label: t("dw.act.reopen_date"), open: { kind: "reopenDate", w, date }, testId: "dw-act-reopen-date" });
    if (w.dated) {
      list.push(
        w.paused
          ? { label: t("dw.act.resume"), open: { kind: "resume", id: w.window_id, label: isoSpan(w), date, weekly: false }, testId: "dw-act-resume" }
          : { label: t("dw.act.pause"), open: { kind: "pause", id: w.window_id, label: isoSpan(w), date, weekly: false }, testId: "dw-act-pause" },
      );
      if (!w.has_order_history) list.push({ label: t("dw.act.delete"), open: { kind: "delete", id: w.window_id, label: isoSpan(w), date, weekly: false }, testId: "dw-act-delete", danger: true });
    }
    return list;
  };
  const templateActions = (w: CalendarTemplateWindow): Action[] => {
    if (!owner) return [];
    const list: Action[] = [
      { label: t("dw.act.edit_capacity"), open: { kind: "weeklyCapacity", w }, testId: "dw-act-capacity" },
      w.paused
        ? { label: t("dw.act.resume"), open: { kind: "resume", id: w.id, label: isoSpan(w), weekly: true }, testId: "dw-act-resume" }
        : { label: t("dw.act.pause"), open: { kind: "pause", id: w.id, label: isoSpan(w), weekly: true }, testId: "dw-act-pause" },
    ];
    if (!w.has_order_history) list.push({ label: t("dw.act.delete"), open: { kind: "delete", id: w.id, label: isoSpan(w), weekly: true }, testId: "dw-act-delete", danger: true });
    return list;
  };
  const actionsUi = (list: Action[], title: string, testId: string) =>
    list.length === 0 ? null : (
      <>
        <div className="dw-actions-inline" role="group" aria-label={title} data-testid={`${testId}-inline`}>
          {list.map((a) => (
            <button key={a.testId} type="button" className={`dw-btn dw-btn-quiet${a.danger ? " dc-danger-text" : ""}`} onClick={() => setDialog(a.open)} data-testid={a.testId}>
              {a.label}
            </button>
          ))}
        </div>
        <button type="button" className="dw-btn dw-btn-quiet dw-more" onClick={() => setDialog({ kind: "sheet", title, actions: list })} data-testid={`${testId}-more`} aria-haspopup="dialog">
          {t("dw.act.more")}
        </button>
      </>
    );

  // ---- the week grid's hour range: every window of the week, 08:00-20:00 at least
  const weekWindows = data.days.flatMap((d) => d.windows);
  const minH = Math.min(8, ...weekWindows.map((w) => Math.floor(toMin(w.start_time) / 60)));
  const maxH = Math.max(20, ...weekWindows.map((w) => Math.ceil(toMin(w.end_time) / 60)));
  const hours = Array.from({ length: maxH - minH }, (_, i) => minH + i);

  const loadText = (d: { booked: number; capacity: number }) => fill(t("dw.booked"), { booked: d.booked, capacity: d.capacity });

  const pickWindow = (date: string, id: string) => {
    setSelected(date);
    setFocusWindow(id);
    requestAnimationFrame(() => document.getElementById(`dc-w-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  };

  return (
    <div className="dw dc" data-testid="dc">
      <header className="dw-head">
        <h1 className="dw-title">{t("dw.title")}</h1>
        <p className="dw-muted">{t("dc.intro")}</p>
        {!owner && <p className="dw-muted" data-testid="dw-read-only">{t("dw.read_only")}</p>}
      </header>

      {dated ? (
        <p className="dc-mode" data-testid="dc-mode">{fill(t("dc.mode.dated"), { date: fmtDate(data.dated_from!, { day: "numeric", month: "long", year: "numeric" }) })}</p>
      ) : (
        <div className="dc-mode dc-mode-weekly" data-testid="dc-mode">
          <p>{t("dc.mode.weekly")}</p>
          {owner && <button type="button" className="dw-btn" onClick={() => setDialog({ kind: "start" })} data-testid="dc-start">{t("dc.start")}</button>}
        </div>
      )}
      <p className={notice ? "dw-notice" : "visually-hidden"} role="status" aria-live="polite" data-testid="dw-notice">{notice}</p>

      <div className="dc-toolbar" role="toolbar" aria-label={t("dc.toolbar")}>
        <div className="dc-nav">
          <button type="button" className="dw-btn dw-btn-quiet" onClick={() => move(-1)} data-testid="dc-prev">{t("dc.prev")}</button>
          <button type="button" className="dw-btn dw-btn-quiet" onClick={() => goTo(today)} data-testid="dc-today">{t("dw.today")}</button>
          <button type="button" className="dw-btn dw-btn-quiet" onClick={() => move(1)} data-testid="dc-next">{t("dc.next")}</button>
          <label className="dc-goto">
            <span className="visually-hidden">{t("dc.goto")}</span>
            <input type="date" className="dw-input" value={selected ?? anchor} onChange={(e) => e.target.value && goTo(e.target.value)} data-testid="dc-goto" />
          </label>
        </div>
        <h2 className="dc-range" aria-live="polite" data-testid="dc-range">{rangeLabel}</h2>
        <div className="dc-views" role="radiogroup" aria-label={t("dc.view")}>
          {(["week", "month"] as View[]).map((v) => (
            <button key={v} type="button" role="radio" aria-checked={view === v} className={`dc-view${view === v ? " is-on" : ""}`} onClick={() => setView(v)} data-testid={`dc-view-${v}`}>
              {t(`dc.view.${v}`)}
            </button>
          ))}
        </div>
      </div>

      {view === "week" ? (
        <section aria-label={t("dc.view.week")} data-testid="dc-week">
          {/* computer: hours x days grid */}
          <div className="dc-grid" style={{ ["--dc-rows" as string]: hours.length }}>
            <div className="dc-corner" aria-hidden="true" />
            {data.days.map((d) => (
              <button
                key={d.date}
                type="button"
                className={`dc-colhead is-${d.status}${d.date === selected ? " is-on" : ""}${d.is_today ? " is-today" : ""}`}
                onClick={() => setSelected(d.date)}
                aria-pressed={d.date === selected}
                data-testid={`dc-day-${d.date}`}
              >
                <span className="dc-colhead-name">{fmtDate(d.date, { weekday: "short" })}</span>
                <span className="dc-colhead-date">{fmtDate(d.date, { day: "numeric", month: "numeric" })}</span>
                <span className="dc-colhead-status">{t(`dc.day.${d.status}`)}</span>
                {d.windows_count > 0 && <span className="dc-colhead-load">{loadText(d)}</span>}
              </button>
            ))}
            <div className="dc-hours" aria-hidden="true">
              {hours.map((h) => (
                <span key={h} className="dc-hour" dir="ltr">{`${String(h).padStart(2, "0")}:00`}</span>
              ))}
            </div>
            {data.days.map((d) => (
              <div key={d.date} className={`dc-col${d.date === selected ? " is-on" : ""}`} aria-label={dayTitle(d.date)} role="group">
                {d.windows.map((w) => {
                  const top = ((toMin(w.start_time) - minH * 60) / 60) * HOUR_PX;
                  const height = Math.max(30, ((toMin(w.end_time) - toMin(w.start_time)) / 60) * HOUR_PX - 4);
                  return (
                    <button
                      key={w.window_id}
                      type="button"
                      className={`dc-block is-${w.status}${focusWindow === w.window_id && d.date === selected ? " is-focus" : ""}`}
                      style={{ top, height }}
                      onClick={() => pickWindow(d.date, w.window_id)}
                      data-testid={`dc-block-${d.date}-${w.window_id}`}
                      aria-label={`${dayTitle(d.date)} ${span(w)} · ${t(`dw.status.${w.status}`)} · ${fill(t("dw.booked"), { booked: w.booked, capacity: w.capacity })}`}
                    >
                      <span className="dc-block-time" dir="ltr">{span(w)}</span>
                      <span className="dc-block-load">{w.booked}/{w.capacity}</span>
                      <span className="dc-block-status">{t(`dw.status.${w.status}`)}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          {/* phone: the 7 days as chips, the chosen day's windows below */}
          <div className="dc-strip" role="group" aria-label={t("dc.view.week")}>
            {data.days.map((d) => (
              <button key={d.date} type="button" className={`dw-day is-${d.status}${d.date === selected ? " is-on" : ""}`} aria-pressed={d.date === selected} onClick={() => setSelected(d.date)} data-testid={`dc-chip-${d.date}`}>
                <span className="dw-day-name">{d.is_today ? t("dw.today") : fmtDate(d.date, { weekday: "short" })}</span>
                <span className="dw-day-date">{fmtDate(d.date, { day: "numeric", month: "numeric" })}</span>
                <span className="dw-day-status">{t(`dc.day.${d.status}`)}</span>
              </button>
            ))}
          </div>
          {dated && owner && (
            <div className="dc-week-tools">
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setDialog({ kind: "copyWeek", from: data.from })} data-testid="dc-copy-week">{t("dc.act.copy_week")}</button>
            </div>
          )}
        </section>
      ) : (
        <section aria-label={t("dc.view.month")} data-testid="dc-month">
          <div className="dc-month" role="grid" aria-label={rangeLabel}>
            <div role="row" className="dc-month-row dc-month-head">
              {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                <span key={d} role="columnheader" className="dc-month-wd">{t(`dc.wd.${d}`)}</span>
              ))}
            </div>
            {[0, 1, 2, 3, 4, 5].map((r) => (
              <div role="row" className="dc-month-row" key={r}>
                {data.days.slice(r * 7, r * 7 + 7).map((d) => {
                  const other = d.date.slice(0, 7) !== anchor.slice(0, 7);
                  return (
                    <button
                      key={d.date}
                      type="button"
                      role="gridcell"
                      aria-selected={d.date === selected}
                      className={`dc-cell is-${d.status}${other ? " is-other" : ""}${d.is_today ? " is-today" : ""}${d.date === selected ? " is-on" : ""}`}
                      onClick={() => setSelected(d.date)}
                      data-testid={`dc-cell-${d.date}`}
                      aria-label={`${dayTitle(d.date)} · ${t(`dc.day.${d.status}`)}${d.windows_count ? ` · ${fill(t("dc.windows_n"), { n: d.windows_count })} · ${loadText(d)}` : ""}`}
                    >
                      <span className="dc-cell-num">{Number(d.date.slice(8))}</span>
                      {d.windows_count > 0 && <span className="dc-cell-wins">{fill(t("dc.windows_n"), { n: d.windows_count })}</span>}
                      {d.windows_count > 0 && <span className="dc-cell-load">{d.booked}/{d.capacity}</span>}
                      {(d.status === "CLOSED" || d.status === "FULL" || d.booking_stopped) && (
                        <span className={`dc-cell-flag is-${d.status === "CLOSED" ? "CLOSED" : d.status === "FULL" ? "FULL" : "BOOKING_STOPPED"}`}>
                          {d.status === "CLOSED" ? t("dc.flag.closed") : d.status === "FULL" ? t("dc.flag.full") : t("dc.flag.stopped")}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </section>
      )}

      {day ? (
        <section className="dw-dayview dc-dayview" aria-labelledby="dc-day-title" data-testid="dw-dayview">
          <div className="dw-dayview-head">
            <div>
              <h2 id="dc-day-title" className="dw-h2">{dayTitle(day.date)}</h2>
              <p className="dw-muted">
                <span className={`dw-badge is-${day.status}`} data-testid="dw-day-status">{t(`dc.day.${day.status}`)}</span>
                {!day.in_booking_horizon && day.date > today && <span> · {t("dc.not_yet_bookable")}</span>}
                {day.closed_reason && <span> · {fill(t("dw.reason"), { reason: day.closed_reason })}</span>}
                {day.closed_source === "BRANCH_CLOSURE" && <span> · {t("dw.closed.branch")}</span>}
                {day.booked > 0 && (
                  <>
                    {" · "}
                    <Link href={ordersHref(vendorId, branchId, day.date)} className="dw-link" data-testid="dw-day-orders">
                      {t("dw.orders_day_link")} ({day.booked})
                    </Link>
                  </>
                )}
              </p>
            </div>
            {actionsUi(dayActions(day), t("dw.day_actions"), "dw-day-actions")}
          </div>
          {day.windows.length === 0 ? (
            <p className="dw-muted" data-testid="dw-no-windows">{dated ? t("dc.no_windows_dated") : t("dw.no_windows_day")}</p>
          ) : (
            <ul className="dw-wins" data-testid="dw-wins">
              {day.windows.map((w) => (
                <li key={w.window_id} id={`dc-w-${w.window_id}`} className={`dw-win is-${w.status}${focusWindow === w.window_id ? " is-focus" : ""}`} data-testid={`dw-win-${w.window_id}`} data-status={w.status}>
                  <div className="dw-win-top">
                    <span className="dw-win-time" dir="ltr">{span(w)}</span>
                    <span className={`dw-badge is-${w.status}`} data-testid="dw-win-status">{t(`dw.status.${w.status}`)}</span>
                  </div>
                  <p className="dw-win-load">
                    <b>{fill(t("dw.booked"), { booked: w.booked, capacity: w.capacity })}</b>
                    {" · "}
                    {fill(t("dw.remaining"), { n: w.remaining })}
                    {w.active_holds > 0 && <> · {fill(t("dw.holds"), { n: w.active_holds })}</>}
                  </p>
                  {w.capacity_override && <p className="dw-muted">{fill(t("dc.capacity_override"), { n: w.window_capacity })}</p>}
                  {w.kept_weekly && <p className="dw-muted" data-testid="dc-kept">{t("dc.kept_weekly")}</p>}
                  {!w.dated && !w.kept_weekly && <p className="dw-muted">{t("dc.weekly_slot")}</p>}
                  {w.reason && <p className="dw-muted">{fill(t("dw.reason"), { reason: w.reason })}</p>}
                  {w.closed_source === "BRANCH_CLOSURE" && <p className="dw-muted">{t("dw.closed.branch")}</p>}
                  {(w.status === "OPEN" || w.status === "FULL") && day.in_booking_horizon && <p className="dw-muted">{fill(t("dw.deadline"), { time: deadlineText(w.booking_deadline) })}</p>}
                  {Object.keys(w.orders_by_status).length > 0 && (
                    <ul className="dw-ostatus" aria-label={t("dw.orders_link")}>
                      {Object.entries(w.orders_by_status).map(([st, n]) => (
                        <li key={st}>{t(`dw.ostatus.${st}`)} <b>{n}</b></li>
                      ))}
                    </ul>
                  )}
                  <div className="dw-win-foot">
                    <Link href={ordersHref(vendorId, branchId, day.date, w)} className="dw-link" data-testid="dw-win-orders">{t("dw.orders_link")}</Link>
                    {actionsUi(windowActions(w, day.date), `${t("dw.window_actions")} ${isoSpan(w)}`, "dw-win-actions")}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <p className="dw-muted">{t("dc.pick_day")}</p>
      )}

      <section className="dw-template" aria-labelledby="dw-template-title" data-testid="dw-template">
        <div className="dw-dayview-head">
          <div>
            <h2 id="dw-template-title" className="dw-h2">{t("dw.template")}</h2>
            <p className="dw-muted">{dated ? t("dc.template_dated") : t("dw.template_intro")}</p>
          </div>
          {owner && (
            <div className="dw-actions-inline dc-keep" role="group" aria-label={t("dw.template")}>
              <button type="button" className="dw-btn dw-btn-quiet" onClick={() => setDialog({ kind: "addWeekly" })} data-testid="dw-add">{t("dw.add")}</button>
              {dated && data.template.some((w) => !w.paused) && (
                <button type="button" className="dw-btn" onClick={() => setDialog({ kind: "copyTemplate" })} data-testid="dc-copy-template">{t("dc.act.copy_template")}</button>
              )}
            </div>
          )}
        </div>
        {data.template.length === 0 ? (
          <p className="dw-muted">{t("dw.template_empty")}</p>
        ) : (
          <div className="dw-week">
            {[0, 1, 2, 3, 4, 5, 6]
              .map((d) => ({ d, windows: data.template.filter((w) => w.day_of_week === d) }))
              .filter((g) => g.windows.length > 0)
              .map((g) => (
                <div key={g.d} className="dw-week-day">
                  <h3 className="dw-h3">{t(`dw.weekday.${g.d}`)}</h3>
                  <ul className="dw-tpl-list">
                    {g.windows.map((w) => (
                      <li key={w.id} className={`dw-tpl${w.paused ? " is-paused" : ""}`} data-testid={`dw-tpl-${w.id}`}>
                        <span className="dw-win-time" dir="ltr">{span(w)}</span>
                        <span>{fill(t("dw.capacity"), { n: w.capacity })}</span>
                        {w.paused && <span className="dw-badge is-PAUSED">{t("dw.paused_badge")}</span>}
                        {w.has_order_history && <span className="dw-badge is-history">{t("dw.has_history")}</span>}
                        {actionsUi(templateActions(w), `${t("dw.window_actions")} ${isoSpan(w)}`, "dw-tpl-actions")}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
          </div>
        )}
      </section>

      <DeliveryLeadTimeCard vendorId={vendorId} branchId={branchId} canEdit={owner} />

      {dialog && (
        <CalendarDialog
          dialog={dialog}
          vendorId={vendorId}
          branchId={branchId}
          today={today}
          dayTitle={dayTitle}
          onOpen={setDialog}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
    </div>
  );
}

/** The orders a slot / a day holds - shown before an action that touches them. None is ever moved. */
function AffectedOrders({ vendorId, branchId, date, windowId, onCount }: { vendorId: string; branchId: string; date?: string; windowId?: string; onCount?: (n: number) => void }) {
  const t = useT();
  const [orders, setOrders] = useState<SlotOrder[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    fetchSlotOrders(vendorId, branchId, { date, window_id: windowId }).then(
      (r) => {
        if (!alive) return;
        setOrders(r.orders);
        onCount?.(r.orders.length);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
    // onCount is a setter from the parent dialog
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vendorId, branchId, date, windowId]);
  if (failed) return <p className="dw-muted">{t("dc.affected.failed")}</p>;
  if (!orders) return <p className="dw-muted" aria-busy="true">{t("dc.affected.loading")}</p>;
  if (orders.length === 0) return <p className="dw-muted" data-testid="dc-affected-none">{t("dc.affected.none")}</p>;
  return (
    <div className="dc-affected" data-testid="dc-affected">
      <p className="dc-affected-title">{fill(t("dc.affected.title"), { n: orders.length })}</p>
      <ul>
        {orders.map((o) => (
          <li key={o.id}>
            <Link href={`/vendor/${vendorId}/branches/${branchId}/orders?order=${o.id}`} className="dw-link" dir="ltr">#{o.number}</Link>
            <span>{t(`dw.ostatus.${o.status}`)}{o.is_ready ? ` · ${t("dc.affected.ready")}` : ""}</span>
            {o.customer_short && <span>{o.customer_short}</span>}
            {o.scheduled_date && o.start_time && <span dir="ltr">{o.scheduled_date} {o.start_time}–{o.end_time}</span>}
          </li>
        ))}
      </ul>
      <p className="dw-muted">{t("dc.affected.no_move")}</p>
    </div>
  );
}

function CalendarDialog({
  dialog,
  vendorId,
  branchId,
  today,
  dayTitle,
  onOpen,
  onClose,
  onDone,
}: {
  dialog: Dialog;
  vendorId: string;
  branchId: string;
  today: string;
  dayTitle: (date: string) => string;
  onOpen: (d: Dialog) => void;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReactNode | null>(null);
  const [reason, setReason] = useState("");
  const initialCapacity =
    dialog.kind === "editDated" || dialog.kind === "dateCapacity" ? dialog.w.capacity : dialog.kind === "weeklyCapacity" ? dialog.w.capacity : 5;
  const [capacity, setCapacity] = useState(initialCapacity);
  const [start, setStart] = useState(dialog.kind === "editDated" ? dialog.w.start_time : "10:00");
  const [end, setEnd] = useState(dialog.kind === "editDated" ? dialog.w.end_time : "14:00");
  const [weeks, setWeeks] = useState(dialog.kind === "start" ? 4 : 1);
  const [target, setTarget] = useState(
    dialog.kind === "copyDay" ? addDaysIso(dialog.from, 7) : dialog.kind === "copyWeek" ? addDaysIso(dialog.from, 7) : weekStart(addDaysIso(today, 7)),
  );
  const [days, setDays] = useState<number[]>([]);
  const [affected, setAffected] = useState(0);
  const [copyResult, setCopyResult] = useState<CopyResult | null>(null);

  if (dialog.kind === "sheet") {
    return (
      <DwDialog title={dialog.title} onClose={onClose} busy={false} testId="dw-sheet">
        <ul className="dw-sheet-list">
          {dialog.actions.map((a) => (
            <li key={a.testId}>
              <button type="button" className="dw-btn dw-btn-quiet dw-sheet-btn" onClick={() => onOpen(a.open)} data-testid={`${a.testId}-sheet`}>{a.label}</button>
            </li>
          ))}
        </ul>
        <div className="dw-dialog-actions">
          <button type="button" className="dw-btn dw-btn-quiet" onClick={onClose}>{t("dw.cancel")}</button>
        </div>
      </DwDialog>
    );
  }

  const k = dialog.kind;
  const w: CalendarWindow | null =
    dialog.kind === "editDated" || dialog.kind === "dateCapacity" || dialog.kind === "stopDate" || dialog.kind === "reopenDate" ? dialog.w : null;
  const tw = w ? isoSpan(w) : dialog.kind === "weeklyCapacity" ? isoSpan(dialog.w) : "label" in dialog ? dialog.label : "";
  const date = "date" in dialog ? (dialog.date ?? "") : "";
  const lowering = (k === "dateCapacity" || k === "editDated") && w ? capacity < w.capacity : false;
  const needsReason = ["start", "dateCapacity", "stopDate", "reopenDate", "pause", "resume", "stopDay", "closeDay", "reopenDay", "weeklyCapacity"].includes(k) || (k === "editDated" && w !== null && capacity !== w.capacity);
  const title =
    k === "start" ? t("dc.dlg.start")
      : k === "addDated" ? fill(t("dc.dlg.add"), { date: dayTitle(date) })
      : k === "editDated" ? fill(t("dc.dlg.edit"), { time: tw, date: dayTitle(date) })
      : k === "dateCapacity" ? fill(t("dc.dlg.capacity"), { time: tw, date: dayTitle(date) })
      : k === "pause" ? fill(t("dw.dlg.pause"), { time: tw })
      : k === "resume" ? fill(t("dw.dlg.resume"), { time: tw })
      : k === "delete" ? fill(t("dw.dlg.delete"), { time: tw })
      : k === "stopDate" ? fill(t("dw.dlg.stop_date"), { time: tw, date: dayTitle(date) })
      : k === "reopenDate" ? fill(t("dw.dlg.reopen_date"), { time: tw, date: dayTitle(date) })
      : k === "stopDay" ? fill(t("dw.dlg.stop_day"), { date: dayTitle(date) })
      : k === "closeDay" ? fill(t("dw.dlg.close_day"), { date: dayTitle(date) })
      : k === "reopenDay" ? fill(t("dw.dlg.reopen_day"), { date: dayTitle(date) })
      : k === "copyDay" ? fill(t("dc.dlg.copy_day"), { date: dayTitle(dialog.from) })
      : k === "copyWeek" ? t("dc.dlg.copy_week")
      : k === "copyTemplate" ? t("dc.dlg.copy_template")
      : k === "addWeekly" ? t("dw.dlg.add")
      : fill(t("dw.dlg.capacity"), { time: tw });
  const note =
    k === "start" ? t("dc.dlg.start_note")
      : k === "pause" ? t("dw.dlg.pause_note")
      : k === "delete" ? t("dw.dlg.delete_note")
      : k === "stopDate" || k === "stopDay" ? t("dw.dlg.stop_note")
      : k === "closeDay" ? t("dw.dlg.close_note")
      : k === "copyDay" || k === "copyWeek" || k === "copyTemplate" ? t("dc.dlg.copy_note")
      : k === "addWeekly" ? t("dc.dlg.weekly_note")
      : null;
  // which orders to show first (the action never moves them)
  const affectedQuery =
    k === "stopDate" || (k === "dateCapacity" && lowering) || (k === "editDated" && lowering) ? { date, windowId: w?.window_id }
      : k === "stopDay" || k === "closeDay" ? { date }
      : k === "pause" ? { date: "date" in dialog ? dialog.date : undefined, windowId: dialog.id }
      : null;
  const blockedByOrders = (k === "closeDay" && affected > 0) || (lowering && w !== null && capacity < w.booked + w.active_holds);

  const explain = (err: unknown): ReactNode => {
    if (!(err instanceof ApiError)) return t("dw.err.generic");
    if (err.code === "CAPACITY_BELOW_BOOKINGS") {
      const d = (err.details?.[0] ?? {}) as { booked?: number; date?: string };
      return fill(t("dw.err.CAPACITY_BELOW_BOOKINGS"), { booked: d.booked ?? "", date: d.date ? dayTitle(d.date) : "" });
    }
    if (err.code === "DAY_HAS_ACTIVE_ORDERS" || err.code === "DATE_HAS_ACTIVE_ORDERS") return t("dc.err.has_orders");
    for (const prefix of ["dc.err.", "dw.err."]) {
      const text = t(`${prefix}${err.code}`);
      if (text !== `${prefix}${err.code}`) return text;
    }
    return t("dw.err.generic");
  };

  const copyMessage = (r: CopyResult) =>
    r.skipped.length > 0 ? fill(t("dc.copied_skipped"), { n: r.created, s: r.skipped.length }) : fill(t("dc.copied"), { n: r.created });

  async function submit() {
    setError(null);
    if (needsReason && reason.trim().length < 3) return setError(t("dw.err.reason"));
    if ((k === "addDated" || k === "editDated" || k === "addWeekly") && !(start < end)) return setError(t("dw.err.time"));
    if (k === "addWeekly" && days.length === 0) return setError(t("dw.err.days"));
    if ((k === "copyDay" || k === "copyWeek" || k === "copyTemplate") && target < today) return setError(t("dc.err.target_past"));
    setBusy(true);
    try {
      const r = reason.trim();
      switch (dialog.kind) {
        case "start": {
          const res = await startDatedCalendar(vendorId, branchId, weeks, r);
          return onDone(fill(t("dc.started"), { n: res.created }));
        }
        case "addDated": await addDatedWindow(vendorId, branchId, { date, start_time: start, end_time: end, capacity }); return onDone(t("dw.added"));
        case "editDated": await updateDatedWindow(vendorId, branchId, dialog.w.window_id, { start_time: start, end_time: end, capacity, ...(r ? { reason: r } : {}) }); break;
        case "dateCapacity": await setDateCapacity(vendorId, branchId, dialog.w.window_id, date, capacity, r); break;
        case "pause": await pauseWindow(vendorId, branchId, dialog.id, r); break;
        case "resume": await resumeWindow(vendorId, branchId, dialog.id, r); break;
        case "delete": await deleteWindow(vendorId, branchId, dialog.id); break;
        case "stopDate": await stopWindowDate(vendorId, branchId, dialog.w.window_id, date, r); break;
        case "reopenDate": await reopenWindowDate(vendorId, branchId, dialog.w.window_id, date, r); break;
        case "stopDay": await stopDay(vendorId, branchId, date, r); break;
        case "closeDay": await closeDay(vendorId, branchId, date, r); break;
        case "reopenDay": await reopenDay(vendorId, branchId, date, r); break;
        case "copyDay": {
          const res = await copyCalendar(vendorId, branchId, { source: "day", from: dialog.from, to: target });
          setCopyResult(res);
          return onDone(copyMessage(res));
        }
        case "copyWeek": {
          const res = await copyCalendar(vendorId, branchId, { source: "week", from: dialog.from, to: weekStart(target), weeks });
          return onDone(copyMessage(res));
        }
        case "copyTemplate": {
          const res = await copyCalendar(vendorId, branchId, { source: "template", to: weekStart(target), weeks });
          return onDone(copyMessage(res));
        }
        case "addWeekly": {
          let added = 0;
          for (const d of days) {
            await addWindow(vendorId, branchId, { day_of_week: d, start_time: start, end_time: end, capacity });
            added += 1;
          }
          return onDone(added === 1 ? t("dw.added") : fill(t("dw.added_n"), { n: added }));
        }
        case "weeklyCapacity": {
          const tw2: TemplateWindow = { ...dialog.w, paused_at: null };
          await updateWindow(vendorId, branchId, tw2, capacity, r);
          break;
        }
      }
      onDone(t("dw.saved"));
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  const danger = k === "delete" || k === "closeDay";
  return (
    <DwDialog title={title} onClose={onClose} busy={busy} testId={`dw-dlg-${k}`}>
      <form
        className="dw-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {note && <p className="dw-muted">{note}</p>}
        {k === "start" && (
          <label className="dw-field">
            <span>{t("dc.f.copy_weeks")}</span>
            <select className="dw-input" value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} data-testid="dc-f-weeks">
              {[0, 1, 2, 3, 4, 6, 8].map((n) => (
                <option key={n} value={n}>{n === 0 ? t("dc.f.copy_none") : fill(t("dc.f.weeks_n"), { n })}</option>
              ))}
            </select>
          </label>
        )}
        {k === "addWeekly" && (
          <fieldset className="dw-days-pick">
            <legend>{t("dw.f.days")}</legend>
            {[0, 1, 2, 3, 4, 5, 6].map((d) => (
              <label key={d} className="dw-check">
                <input type="checkbox" checked={days.includes(d)} onChange={(e) => setDays((cur) => (e.target.checked ? [...cur, d] : cur.filter((x) => x !== d)))} data-testid={`dw-f-day-${d}`} />
                <span>{t(`dw.weekday.${d}`)}</span>
              </label>
            ))}
          </fieldset>
        )}
        {(k === "addDated" || k === "editDated" || k === "addWeekly") && (
          <div className="dw-row">
            <label className="dw-field">
              <span>{t("dw.f.start")}</span>
              <input type="time" step={900} className="dw-input" value={start} onChange={(e) => setStart(e.target.value)} required data-testid="dw-f-start" disabled={k === "editDated" && w?.has_order_history} />
            </label>
            <label className="dw-field">
              <span>{t("dw.f.end")}</span>
              <input type="time" step={900} className="dw-input" value={end} onChange={(e) => setEnd(e.target.value)} required data-testid="dw-f-end" disabled={k === "editDated" && w?.has_order_history} />
            </label>
          </div>
        )}
        {k === "editDated" && w?.has_order_history && <p className="dw-muted">{t("dc.time_locked")}</p>}
        {(k === "addDated" || k === "editDated" || k === "dateCapacity" || k === "addWeekly" || k === "weeklyCapacity") && (
          <label className="dw-field">
            <span>{t("dw.f.capacity")}</span>
            <input type="number" min={1} max={500} inputMode="numeric" className="dw-input dw-input-num" value={capacity} onChange={(e) => setCapacity(Math.max(1, Math.min(500, Number(e.target.value) || 1)))} required data-testid="dw-f-capacity" />
            {w && (k === "dateCapacity" || k === "editDated") && (
              <small className="dw-muted">{fill(t("dc.f.booked_now"), { n: w.booked + w.active_holds })}</small>
            )}
          </label>
        )}
        {(k === "copyDay" || k === "copyWeek" || k === "copyTemplate") && (
          <div className="dw-row">
            <label className="dw-field">
              <span>{k === "copyDay" ? t("dc.f.target_day") : t("dc.f.target_week")}</span>
              <input type="date" className="dw-input" min={today} value={target} onChange={(e) => setTarget(e.target.value)} required data-testid="dc-f-target" />
              {k !== "copyDay" && <small className="dw-muted">{fill(t("dc.f.week_from"), { date: dayTitle(weekStart(target)) })}</small>}
            </label>
            {k !== "copyDay" && (
              <label className="dw-field">
                <span>{t("dc.f.weeks")}</span>
                <select className="dw-input" value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} data-testid="dc-f-weeks">
                  {[1, 2, 3, 4, 6, 8].map((n) => (
                    <option key={n} value={n}>{fill(t("dc.f.weeks_n"), { n })}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
        {affectedQuery && <AffectedOrders vendorId={vendorId} branchId={branchId} date={affectedQuery.date} windowId={affectedQuery.windowId} onCount={setAffected} />}
        {k === "closeDay" && affected > 0 && <p className="error-banner" role="alert">{t("dc.close_blocked")}</p>}
        {lowering && w && capacity < w.booked + w.active_holds && (
          <p className="error-banner" role="alert">{fill(t("dc.capacity_blocked"), { n: w.booked + w.active_holds })}</p>
        )}
        {needsReason && (
          <label className="dw-field">
            <span>{t("dw.f.reason")}</span>
            <input className="dw-input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} aria-describedby="dc-reason-hint" data-testid="dw-f-reason" />
            <small id="dc-reason-hint" className="dw-muted">{t("dw.f.reason_hint")}</small>
          </label>
        )}
        {copyResult && copyResult.skipped.length > 0 && (
          <ul className="dw-muted">
            {copyResult.skipped.map((s) => (
              <li key={`${s.date}${s.start_time}`} dir="ltr">{s.date} {s.start_time}–{s.end_time}</li>
            ))}
          </ul>
        )}
        {error && <p className="error-banner" role="alert" data-testid="dw-dlg-error">{error}</p>}
        <div className="dw-dialog-actions">
          <button type="submit" className={`dw-btn${danger ? " dw-btn-danger" : ""}`} disabled={busy || blockedByOrders} data-testid="dw-dlg-submit">
            {busy ? t("dw.saving") : ["addDated", "editDated", "dateCapacity", "addWeekly", "weeklyCapacity"].includes(k) ? t("dw.save") : t("dw.confirm")}
          </button>
          <button type="button" className="dw-btn dw-btn-quiet" onClick={onClose} disabled={busy}>{t("dw.cancel")}</button>
        </div>
      </form>
    </DwDialog>
  );
}
