import { apiFetch, authHeadersFor, newIdempotencyKey } from "./api";
import type { OutCategory } from "./branchStock";
import "./stockToolsText";

/**
 * «أدوات وتقارير المخزون والجرد الشامل بالمسح» (2026-11-26): the stock log
 * (one branch, or every branch for the owner) and its CSV, the owner's loss
 * report, and the full count by scanning. Quantities only - never a cost,
 * a profit, a supplier or a price.
 */
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001/api/v1";

export const LOG_REASONS = [
  "RECEIVE",
  "COUNT_CORRECTION",
  "DAMAGE",
  "LOSS",
  "INTERNAL_USE",
  "ENTRY_CORRECTION",
  "SALE",
  "STORE_SALE_VOID",
  "ORDER_SALE",
  "ORDER_CANCEL_RESTOCK",
  "RETURN_RESTOCK",
  "EXCHANGE_FULFILLED",
  "INITIAL_STOCK",
] as const;

export interface LogFilters {
  from: string;
  to: string;
  reason: string;
  q: string;
}
/** null = this branch; "all" = every branch (owner); a branch id = that branch (owner) */
export type LogScope = { kind: "branch" } | { kind: "store"; branch: string | null };

export type LogActor = { kind: "system" } | { kind: "customer" } | { kind: "person"; name: string | null; role: string | null };
export type LogReference =
  | { kind: "order"; id: string; number: string }
  | { kind: "store_sale"; id: null; number: string }
  | { kind: "return"; id: string; number: string }
  | { kind: "count_session"; id: string; number: string }
  | { kind: "correction"; id: string; number: string }
  | null;
export interface LogRow {
  id: string;
  at: string;
  branch: { id: string; name: string };
  offer_variant_id: string;
  title_ar: string;
  title_en: string;
  color_name_ar: string | null;
  color_name_en: string | null;
  size_label: string | null;
  delta: number;
  resulting_quantity: number;
  shortage_after: number | null;
  reason: string;
  original_reason: string | null;
  out_category: OutCategory | null;
  note: string;
  actor: LogActor;
  reference: LogReference;
}

function query(f: Partial<LogFilters> & { cursor?: string | null; branch?: string | null; lang?: string }) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, String(v).trim());
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}
function logPath(vendorId: string, branchId: string, scope: LogScope) {
  return scope.kind === "branch" ? `/vendors/${vendorId}/branches/${branchId}/stock-log` : `/vendors/${vendorId}/stock-log`;
}

export function fetchLog(vendorId: string, branchId: string, scope: LogScope, f: LogFilters, cursor?: string | null) {
  const branch = scope.kind === "store" ? scope.branch : null;
  return apiFetch<{ items: LogRow[]; next_cursor: string | null }>(`${logPath(vendorId, branchId, scope)}${query({ ...f, cursor, branch })}`);
}

/** The CSV of the same filters, saved as a file (the server builds it). */
export async function downloadLogCsv(vendorId: string, branchId: string, scope: LogScope, f: LogFilters, lang: string) {
  const branch = scope.kind === "store" ? scope.branch : null;
  const path = `${logPath(vendorId, branchId, scope)}/export${query({ ...f, branch, lang })}`;
  const res = await fetch(`${API_BASE_URL}${path}`, { headers: authHeadersFor(path) });
  if (!res.ok) {
    let code = String(res.status);
    try {
      const j = (await res.json()) as { error?: { code?: string }; code?: string };
      code = j.error?.code ?? j.code ?? code;
    } catch {
      // not JSON
    }
    throw new Error(code);
  }
  // the server's name when the browser may read it, else the same name here
  const span = [f.from, f.to].filter(Boolean).join("_to_");
  const scopeName = scope.kind === "branch" ? `branch-${branchId.slice(0, 8)}` : branch ? `branch-${branch.slice(0, 8)}` : "all-branches";
  const name =
    /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `stock-log-${scopeName}${span ? `-${span}` : ""}.csv`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export interface LossReport {
  period: { from: string | null; to: string | null };
  branch_id: string | null;
  totals: {
    damage: number;
    loss: number;
    count_short: number;
    count_over: number;
    count_net: number;
    taken_out: number;
    net_pieces: number;
    corrections: number;
    lines: number;
  };
  taken_out_by_category: { category: OutCategory | "UNCLASSIFIED"; pieces: number }[];
  items: LogRow[];
  truncated: boolean;
}
export const fetchLossReport = (vendorId: string, f: { from: string; to: string; branch: string | null }) =>
  apiFetch<LossReport>(`/vendors/${vendorId}/stock-loss-report${query(f)}`);

// ---- the full count ----
export interface CountLine {
  offer_variant_id: string;
  title_ar: string;
  title_en: string;
  color_name_ar: string | null;
  color_name_en: string | null;
  color_hex: string | null;
  size_label: string | null;
  baseline_physical: number;
  physical_now: number;
  counted: number;
  scans: number;
  is_counted: boolean;
  counted_at: string | null;
  difference: number;
  changed_during_session: boolean;
  movements_since: number;
}
export interface CountSession {
  id: string;
  number: string;
  status: "DRAFT" | "COMMITTED" | "CANCELLED";
  branch_id: string;
  category: { code: string; name_ar: string; name_en: string } | null;
  started_at: string;
  started_by: { name: string | null; role: string };
  committed_at: string | null;
  committed_by: { name: string | null } | null;
  cancelled_at: string | null;
  cancelled_by: { name: string | null } | null;
  cancel_reason: string | null;
  summary: {
    lines: number;
    counted_lines: number;
    counted_pieces: number;
    not_counted_with_stock: number;
    differences: number;
    changed: number;
  };
  items: CountLine[];
}
export interface CountCurrent {
  session: CountSession | null;
  categories: { code: string; name_ar: string; name_en: string; variants: number }[];
  recent: { id: string; number: string; status: string; category_code: string | null; started_at: string; ended_at: string | null }[];
}
export interface ScanChoice {
  offer_variant_id: string;
  colour_ar: string | null;
  colour_en: string | null;
  colour_hex: string | null;
  size: string | null;
  counted: number;
}
export type ScanResult =
  | {
      needs_choice: false;
      line: { offer_variant_id: string; title_ar: string; title_en: string; color_name_ar: string | null; color_name_en: string | null; size_label: string | null; counted: number; scans: number };
    }
  | { needs_choice: true; offer: { id: string; title_ar: string; title_en: string }; choices: ScanChoice[] };

const counts = (vendorId: string, branchId: string) => `/vendors/${vendorId}/branches/${branchId}/stock-counts`;
export const fetchCountCurrent = (vendorId: string, branchId: string) => apiFetch<CountCurrent>(`${counts(vendorId, branchId)}/current`);
export const fetchCount = (vendorId: string, branchId: string, id: string) => apiFetch<CountSession>(`${counts(vendorId, branchId)}/${id}`);
export const startCount = (vendorId: string, branchId: string, categoryCode: string | null) =>
  apiFetch<{ id: string; lines: number }>(counts(vendorId, branchId), {
    method: "POST",
    body: { category_code: categoryCode },
    idempotencyKey: newIdempotencyKey("count-start"),
  });
export const scanCount = (vendorId: string, branchId: string, id: string, body: { code?: string; offer_variant_id?: string }) =>
  apiFetch<ScanResult>(`${counts(vendorId, branchId)}/${id}/scan`, { method: "POST", body, idempotencyKey: newIdempotencyKey("count-scan") });
export const setCountLine = (vendorId: string, branchId: string, id: string, variantId: string, counted: number) =>
  apiFetch(`${counts(vendorId, branchId)}/${id}/lines/${variantId}`, { method: "PUT", body: { counted }, idempotencyKey: newIdempotencyKey("count-set") });
export const recountLine = (vendorId: string, branchId: string, id: string, variantId: string) =>
  apiFetch(`${counts(vendorId, branchId)}/${id}/lines/${variantId}/recount`, { method: "POST", body: {}, idempotencyKey: newIdempotencyKey("count-recount") });
export const commitCount = (vendorId: string, branchId: string, id: string) =>
  apiFetch<{ id: string; status: string; summary: { lines: number; changed_lines: number; increased: number; decreased: number; short_lines: number } }>(
    `${counts(vendorId, branchId)}/${id}/commit`,
    { method: "POST", body: { confirm_complete: true }, idempotencyKey: newIdempotencyKey("count-commit") },
  );
export const cancelCount = (vendorId: string, branchId: string, id: string, reason: string) =>
  apiFetch(`${counts(vendorId, branchId)}/${id}/cancel`, {
    method: "POST",
    body: reason.trim() ? { reason: reason.trim() } : {},
    idempotencyKey: newIdempotencyKey("count-cancel"),
  });

/** Palestine's calendar day today (YYYY-MM-DD). */
export function palestineToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hebron", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
/** The first and last day of this month / last month (Palestine). */
export function monthRange(which: "this" | "last"): { from: string; to: string } {
  const [y, m] = palestineToday().split("-").map(Number);
  const year = which === "this" ? y : m === 1 ? y - 1 : y;
  const month = which === "this" ? m : m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, "0");
  return { from: `${year}-${mm}-01`, to: which === "this" ? palestineToday() : `${year}-${mm}-${String(last).padStart(2, "0")}` };
}
