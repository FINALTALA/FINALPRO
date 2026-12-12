import { ApiError, apiFetch, newIdempotencyKey } from "./api";
import "./branchStockText";

/**
 * «إدارة مخزون الفرع v1» (2026-11-22): the branch's stock board, one line
 * (colour x size) and its stock log - and the existing stock writes:
 * movements (RECEIVE, a count by the counted quantity, DAMAGE / LOSS,
 * INTERNAL_USE), confirm-count, and the owner's safety threshold. The
 * screen never sends a typed difference for a count, never a SALE.
 *
 * «سلامة المخزون» (2026-11-25): the words, as the server defines them -
 *   physical_quantity  what a count of the branch should find (pieces of
 *                      open orders behind the counter included)
 *   in_open_orders     pieces of new / preparing orders (still in the branch)
 *   reserved_quantity  live checkout holds; reserved_total = both
 *   available_quantity what can still be sold (never negative)
 *   shortage_quantity  promised pieces a count did not find (0 = none)
 * A count is compared with physical_quantity; «تصحيح إدخال خاطئ» adds a new
 * opposite line linked to an earlier manual one.
 */

export const BOARD_FILTERS = ["all", "low", "out", "stale", "shortage"] as const;
export type BoardFilter = (typeof BOARD_FILTERS)[number];

export interface StockLine {
  offer_variant_id: string;
  offer_id: string;
  title_ar: string;
  title_en: string;
  color_name_ar: string | null;
  color_name_en: string | null;
  color_hex: string | null;
  size_label: string | null;
  /** VIA ID of the product, and of this exact colour x size version. */
  via_code: string;
  via_variant_code: string;
  sku: string;
  store_barcode: string;
  image_url: string | null;
  quantity: number;
  reserved_quantity: number;
  available_quantity: number;
  physical_quantity: number;
  in_open_orders: number;
  reserved_total: number;
  shortage_quantity: number;
  is_short: boolean;
  safety_stock_threshold: number;
  last_physical_count_at: string | null;
  is_out: boolean;
  is_low: boolean;
  is_stale: boolean;
}
export interface AffectedOrder {
  id: string;
  number: string;
  status: string;
  fulfilment_method: string;
  payment_method: string;
  created_at: string;
  is_ready: boolean;
  units: number;
  covered_units: number;
  is_covered: boolean;
}
export interface StockLineDetail extends StockLine {
  /** 2026-11-26: the product's existing barcode for a receipt label (null: none yet) */
  label: { code: string; display_code: string; format: "EAN13" | "EAN8" | "UPCA" | "CODE128" } | null;
  store_name: string;
  /** a count found fewer pieces than are promised; the list is the owner's */
  shortage: {
    quantity: number;
    affected_orders: number;
    uncovered_orders: number;
    orders: AffectedOrder[] | null;
  } | null;
}
export interface BoardSummary {
  total_pieces: number;
  lines: number;
  low: number;
  out: number;
  stale: number;
  shortage: number;
}
export interface BoardPage {
  summary: BoardSummary;
  items: StockLine[];
  next_cursor: string | null;
  filter: BoardFilter;
  pinned: StockLine | null;
}
export type LedgerActor =
  | { kind: "system" }
  | { kind: "customer" }
  | { kind: "person"; name: string | null; role: string | null };
export type LedgerReference =
  | { kind: "order"; id: string; number: string }
  | { kind: "store_sale"; number: string }
  | { kind: "return"; id: string; number: string }
  | { kind: "count_session"; id: string; number: string }
  | null;
export interface LedgerEntry {
  id: string;
  at: string;
  delta: number;
  resulting_quantity: number;
  reason: string;
  note: string;
  actor: LedgerActor;
  reference: LedgerReference;
  out_category: OutCategory | null;
  shortage_after: number | null;
  corrects_movement_id: string | null;
  corrected_quantity: number;
  /** null: this kind of line is never corrected (orders, returns, sales…) */
  correction: { allowed: boolean; remaining: number; blocked: string | null } | null;
}

export const OUT_CATEGORIES = ["SAMPLE_PHOTO", "GIFT", "STAFF_USE", "TEMP_TRANSFER", "OTHER"] as const;
export type OutCategory = (typeof OUT_CATEGORIES)[number];
export const CORRECTION_NOTE_MIN = 10;
export const OTHER_NOTE_MIN = 10;

const base = (vendorId: string, branchId: string) => `/vendors/${vendorId}/branches/${branchId}/stock`;

export function fetchBoard(
  vendorId: string,
  branchId: string,
  f: { q: string; filter: BoardFilter; variant: string | null },
  cursor?: string | null,
) {
  const p = new URLSearchParams();
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.filter !== "all") p.set("filter", f.filter);
  if (f.variant) p.set("variant", f.variant);
  if (cursor) p.set("cursor", cursor);
  const qs = p.toString();
  return apiFetch<BoardPage>(`${base(vendorId, branchId)}/board${qs ? `?${qs}` : ""}`);
}
export const fetchLine = (vendorId: string, branchId: string, variantId: string) =>
  apiFetch<StockLineDetail>(`${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/detail`);
export const fetchLedger = (vendorId: string, branchId: string, variantId: string, cursor?: string | null) =>
  apiFetch<{ items: LedgerEntry[]; next_cursor: string | null }>(
    `${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/ledger${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
  );

export type MovementBody =
  | { reason: "RECEIVE" | "DAMAGE" | "LOSS"; quantity_delta: number; reason_note: string }
  | { reason: "INTERNAL_USE"; quantity_delta: number; reason_note: string; out_category: OutCategory }
  | { reason: "COUNT_CORRECTION"; counted_quantity: number; expected_quantity: number; reason_note: string };

export function postMovement(vendorId: string, branchId: string, variantId: string, body: MovementBody) {
  return apiFetch(`${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/movements`, {
    method: "POST",
    body,
    idempotencyKey: newIdempotencyKey(`stock-${body.reason.toLowerCase()}`),
  });
}
/** «تصحيح إدخال خاطئ»: the opposite of (part of) one earlier manual line. */
export function correctMovement(vendorId: string, branchId: string, variantId: string, movementId: string, quantity: number, reasonNote: string) {
  return apiFetch(`${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/movements/${encodeURIComponent(movementId)}/correct`, {
    method: "POST",
    body: { quantity, reason_note: reasonNote },
    idempotencyKey: newIdempotencyKey("stock-correct"),
  });
}
export function confirmCount(vendorId: string, branchId: string, variantId: string, note: string) {
  return apiFetch(`${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/confirm-count`, {
    method: "POST",
    body: note.trim() ? { note: note.trim() } : {},
    idempotencyKey: newIdempotencyKey("stock-confirm-count"),
  });
}
export function saveThreshold(vendorId: string, branchId: string, variantId: string, threshold: number) {
  return apiFetch(`${base(vendorId, branchId)}/${encodeURIComponent(variantId)}/safety-stock`, {
    method: "PUT",
    body: { threshold },
    idempotencyKey: newIdempotencyKey("stock-safety"),
  });
}

/** An action's error, in the reader's words - never the server's own text. */
export function stockErrorKey(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case "STOCK_CHANGED_RECOUNT":
        return "sk.err.recount";
      case "COUNT_BELOW_RESERVED":
        return "sk.err.below_reserved";
      case "NEGATIVE_PHYSICAL_STOCK":
      case "CORRECTION_BELOW_ZERO":
        return "sk.err.below_zero";
      case "CORRECTION_EXCEEDS_ORIGINAL":
        return "sk.err.correction_exceeds";
      case "CORRECTION_WINDOW_PASSED":
        return "sk.err.correction_window";
      case "CORRECTION_NOT_OWN_MOVEMENT":
        return "sk.err.correction_not_own";
      case "MOVEMENT_NOT_CORRECTABLE":
        return "sk.err.not_correctable";
      case "CORRECTION_REASON_REQUIRED":
        return "sk.err.correction_reason";
      case "OUT_CATEGORY_REQUIRED":
        return "sk.err.out_category";
      case "OUT_CATEGORY_NOTE_REQUIRED":
        return "sk.err.other_note";
      case "REASON_NOTE_REQUIRED":
        return "sk.note_required";
      case "STOCK_EQUATION_BROKEN":
        return "sk.err.equation";
      case "INSUFFICIENT_STOCK":
        return "sk.err.insufficient";
      case "INVALID_MOVEMENT_DIRECTION":
      case "BAD_REQUEST":
        return "sk.err.invalid";
      case "VENDOR_SUSPENDED":
        return "sk.err.suspended";
      case "BRANCH_ARCHIVED":
        return "sk.err.archived";
      default:
        if (err.status === 403) return "sk.err.forbidden";
    }
  }
  return "sk.err.action";
}

/** A big quantity asks for a second, explicit confirmation (never an approval). */
export function needsSecondConfirm(change: number, currentQuantity: number): boolean {
  const n = Math.abs(change);
  return n > 50 || (currentQuantity > 0 && n > 2 * currentQuantity);
}
