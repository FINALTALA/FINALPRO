import { apiFetch } from "./api";
import "./branchDeliveryText";

/**
 * «نوافذ التوصيل v1»: the branch's 7-day delivery board and the owner's
 * window actions. Every state is the SERVER's (one window-state rule shared
 * with the shopper's slot list) - this file only carries it.
 */

export type WindowStatus = "PAST" | "CLOSED" | "PAUSED" | "BOOKING_STOPPED" | "CUTOFF_PASSED" | "FULL" | "OPEN";
export type DayStatus = "OPEN" | "CLOSED" | "NOT_BOOKABLE" | "NO_WINDOWS" | "PAST";

export interface BoardWindow {
  window_id: string;
  start_time: string;
  end_time: string;
  status: WindowStatus;
  reason: string | null;
  closed_source: "DATE" | "BRANCH_CLOSURE" | null;
  capacity: number;
  booked: number;
  active_holds: number;
  remaining: number;
  booking_deadline: string;
  paused: boolean;
  orders_by_status: Record<string, number>;
}
export interface BoardDay {
  date: string;
  day_of_week: number;
  status: DayStatus;
  closed_reason: string | null;
  closed_source: "DATE" | "BRANCH_CLOSURE" | null;
  active_orders: number;
  windows: BoardWindow[];
}
export interface TemplateWindow {
  id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  capacity: number;
  paused: boolean;
  paused_at: string | null;
  paused_reason: string | null;
  has_order_history: boolean;
}
export interface DeliveryBoard {
  branch_id: string;
  today: string;
  horizon_days: number;
  lead_minutes: number;
  days: BoardDay[];
  template: TemplateWindow[];
}
/** 409 details of "there are active orders" (close a day / a date). */
export interface ActiveOrdersDetails {
  active_orders: number;
  dates: string[];
  windows: { date: string; delivery_window_id: string; active_orders: number }[];
}

const base = (vendorId: string, branchId: string) => `/vendors/${vendorId}/branches/${branchId}/delivery-windows`;
const post = (path: string, body: object) => apiFetch(path, { method: "POST", body });

export const fetchBoard = (v: string, b: string) => apiFetch<DeliveryBoard>(`${base(v, b)}/board`);
export const addWindow = (v: string, b: string, body: { day_of_week: number; start_time: string; end_time: string; capacity: number }) =>
  post(base(v, b), body);
export const updateWindow = (v: string, b: string, w: TemplateWindow, capacity: number, reason: string) =>
  apiFetch(`${base(v, b)}/${w.id}`, {
    method: "PUT",
    body: { day_of_week: w.day_of_week, start_time: w.start_time, end_time: w.end_time, capacity, reason },
  });
export const deleteWindow = (v: string, b: string, id: string) => apiFetch(`${base(v, b)}/${id}`, { method: "DELETE" });
export const pauseWindow = (v: string, b: string, id: string, reason: string) => post(`${base(v, b)}/${id}/pause`, { reason });
export const resumeWindow = (v: string, b: string, id: string, reason: string) => post(`${base(v, b)}/${id}/resume`, { reason });
export const stopWindowDate = (v: string, b: string, id: string, date: string, reason: string) =>
  post(`${base(v, b)}/${id}/stop-booking`, { date, reason });
export const reopenWindowDate = (v: string, b: string, id: string, date: string, reason: string) =>
  post(`${base(v, b)}/${id}/reopen`, { date, reason });
export const stopDay = (v: string, b: string, date: string, reason: string) => post(`${base(v, b)}/days/${date}/stop-booking`, { reason });
export const closeDay = (v: string, b: string, date: string, reason: string) => post(`${base(v, b)}/days/${date}/close`, { reason });
export const reopenDay = (v: string, b: string, date: string, reason: string) => post(`${base(v, b)}/days/${date}/reopen`, { reason });

/** The branch orders screen opened on one date (and window). */
export function ordersHref(vendorId: string, branchId: string, date: string, w?: { window_id: string; start_time: string; end_time: string }) {
  const p = new URLSearchParams({ date });
  if (w) {
    p.set("window", w.window_id);
    p.set("slot", `${w.start_time}-${w.end_time}`);
  }
  return `/vendor/${vendorId}/branches/${branchId}/orders?${p.toString()}`;
}

// ---------------------------------------------------------------------------
// «التوصيل v2 - تقويم بالتواريخ»: the branch's real delivery calendar.

export type CalendarMode = "WEEKLY" | "DATED";
export type CalendarDayStatus = "OPEN" | "FULL" | "CLOSED" | "NOT_BOOKABLE" | "NO_WINDOWS" | "PAST";

export interface CalendarWindow extends Omit<BoardWindow, "booking_deadline"> {
  dated: boolean;
  kept_weekly: boolean;
  window_capacity: number;
  capacity_override: boolean;
  has_order_history: boolean;
  booking_deadline: string;
}
export interface CalendarDay {
  date: string;
  day_of_week: number;
  is_today: boolean;
  in_booking_horizon: boolean;
  status: CalendarDayStatus;
  closed_reason: string | null;
  closed_source: "DATE" | "BRANCH_CLOSURE" | null;
  booking_stopped: boolean;
  windows_count: number;
  capacity: number;
  booked: number;
  windows: CalendarWindow[];
}
export interface CalendarTemplateWindow {
  id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  capacity: number;
  paused: boolean;
  paused_reason: string | null;
  has_order_history: boolean;
}
export interface DeliveryCalendarData {
  branch_id: string;
  today: string;
  from: string;
  days_count: number;
  horizon_days: number;
  lead_minutes: number;
  mode: CalendarMode;
  dated_from: string | null;
  template: CalendarTemplateWindow[];
  days: CalendarDay[];
}
export interface SlotOrder {
  id: string;
  number: string;
  status: string;
  is_ready: boolean;
  payment_method: "COD" | "ONLINE";
  customer_short: string | null;
  scheduled_date: string | null;
  window_id: string | null;
  start_time: string | null;
  end_time: string | null;
}
export interface CopyResult {
  created: number;
  skipped: { date: string; start_time: string; end_time: string; reason: "PAST" | "OVERLAP" }[];
}

const cal = (v: string, b: string) => `/vendors/${v}/branches/${b}/delivery-calendar`;

export const fetchCalendar = (v: string, b: string, from: string, days: number) =>
  apiFetch<DeliveryCalendarData>(`${cal(v, b)}?${new URLSearchParams({ from, days: String(days) }).toString()}`);
export const fetchSlotOrders = (v: string, b: string, q: { date?: string; window_id?: string }) => {
  const p = new URLSearchParams();
  if (q.date) p.set("date", q.date);
  if (q.window_id) p.set("window_id", q.window_id);
  return apiFetch<{ orders: SlotOrder[] }>(`${cal(v, b)}/slot-orders?${p.toString()}`);
};
export const startDatedCalendar = (v: string, b: string, copy_weeks: number, reason: string) =>
  apiFetch<CopyResult & { dated_from: string }>(`${cal(v, b)}/start`, { method: "POST", body: { copy_weeks, reason } });
export const addDatedWindow = (v: string, b: string, body: { date: string; start_time: string; end_time: string; capacity: number }) =>
  post(`${cal(v, b)}/windows`, body);
export const updateDatedWindow = (v: string, b: string, id: string, body: { start_time: string; end_time: string; capacity: number; reason?: string }) =>
  apiFetch(`${cal(v, b)}/windows/${id}`, { method: "PUT", body });
export const setDateCapacity = (v: string, b: string, id: string, date: string, capacity: number, reason: string) =>
  post(`${cal(v, b)}/windows/${id}/date-capacity`, { date, capacity, reason });
export const copyCalendar = (v: string, b: string, body: { source: "template" | "day" | "week"; from?: string; to: string; weeks?: number }) =>
  apiFetch<CopyResult>(`${cal(v, b)}/copy`, { method: "POST", body });

/** 'YYYY-MM-DD' date arithmetic in UTC days (calendar dates, no clock). */
export function addDaysIso(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const weekdayOf = (date: string) => new Date(`${date}T00:00:00.000Z`).getUTCDay();
/** The Sunday that starts the week of this date. */
export const weekStart = (date: string) => addDaysIso(date, -weekdayOf(date));
/** The grid of a month view: from the Sunday on/before the 1st, 42 days. */
export function monthGridStart(date: string): string {
  const first = `${date.slice(0, 7)}-01`;
  return weekStart(first);
}
