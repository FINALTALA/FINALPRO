import { apiFetch, newIdempotencyKey } from "./api";
import type { TimelineActor } from "./branchOrders";
import "./returnsCycleText";

// IX-P2 «لوحة إرجاعات الفرع» (2026-11-23): the returns board's data - the
// read API (GET …/return-queue, one return, its timeline), the code preview
// (POST …/returns/lookup: never consumes the code) and the existing actions
// (PATCH …/returns/:id/decision, POST …/returns/redeem), unchanged.
// No answer here ever carries the raw return code (IX-P1).

// «دورة الإرجاعات V1»: + «بانتظار قرار المالكة», «استرداد مستحق»
export const RETURN_TABS = ["pending_decision", "awaiting_dropoff", "awaiting_owner", "refund_due", "piece_pickup", "completed", "closed", "platform"] as const;
export type ReturnTab = (typeof RETURN_TABS)[number];
export type ReturnOutcome = "RETURN" | "EXCHANGE";

export type ReturnMoney =
  | { kind: "refund"; final: boolean; amount: number; method: "COD_CASH" | "ONLINE_GATEWAY"; paid?: boolean; paid_at?: string | null }
  | { kind: "exchange"; final: boolean; amount: number; direction: "COLLECT_CASH" | "REFUND_CASH" | "NONE" }
  | null;

export interface ReturnItem {
  title_ar: string | null;
  title_en: string | null;
  color_name_ar: string | null;
  color_name_en: string | null;
  color_hex: string | null;
  size_label: string | null;
  quantity?: number;
  unit_price?: number;
  image_url: string | null;
}

/** «دورة الإرجاعات V1»: one piece's condition at the counter. */
export const UNIT_CONDITIONS = ["INTACT", "MANUFACTURING_DEFECT", "WRONG_ITEM", "CUSTOMER_DAMAGE"] as const;
export type UnitCondition = (typeof UNIT_CONDITIONS)[number];
export const COUNTER_REFUSAL_REASONS = ["NOT_ORDER_ITEM", "PIECES_MISSING", "OTHER"] as const;
export type CounterRefusalReason = (typeof COUNTER_REFUSAL_REASONS)[number];
export const OWNER_DECISIONS = ["ACCEPT_FULL", "ACCEPT_PARTIAL", "REJECT"] as const;
export type OwnerDecision = (typeof OWNER_DECISIONS)[number];
/** The reasons that fit each decision (the server checks the same list). */
export const OWNER_REASONS: Record<OwnerDecision, readonly string[]> = {
  ACCEPT_FULL: ["DEFECT_CONFIRMED", "GOODWILL", "OTHER"],
  ACCEPT_PARTIAL: ["USAGE_SIGNS", "CUSTOMER_DAMAGE", "MISSING_PARTS", "OTHER"],
  REJECT: ["USAGE_SIGNS", "CUSTOMER_DAMAGE", "MISSING_PARTS", "OTHER"],
};
export const NOTE_MIN = 10;
export const NOTE_MAX = 500;

export interface ReturnRow {
  id: string;
  number: string;
  order_id: string;
  order_number: string;
  branch_id: string;
  branch_name: string;
  status: string;
  bucket: ReturnTab;
  outcome: ReturnOutcome;
  reason: string;
  created_at: string;
  item: ReturnItem & { quantity: number };
  customer_short: string | null;
  money: ReturnMoney;
  deadline: { kind: "escalation" | "code_expiry" | "dispute"; at: string } | null;
  /** an exchange-only request waiting for its replacement (never a refund) */
  awaiting_replacement?: boolean;
}

export interface ReturnPage {
  items: ReturnRow[];
  next_cursor: string | null;
  counts: Record<ReturnTab, number>;
  branch_counts?: { branch_id: string; open: number }[];
  scope: "branch" | "all";
  tab: ReturnTab;
}

export interface ReturnDetail extends ReturnRow {
  reason_note: string | null;
  photo_urls: string[];
  size_guide: unknown;
  policy: { mode: string | null; window_days: number | null; fee_ils: number | null; exchange_fee_ils: number | null };
  payment_method: "COD" | "ONLINE";
  replacement: (ReturnItem & { branch_id: string | null; branch_name: string | null; unit_price: number | null }) | null;
  rejection_reason: string | null;
  rejected_at: string | null;
  dispute_deadline_at: string | null;
  escalated_at: string | null;
  code_expires_at: string | null;
  received: { at: string; branch_id: string | null; branch_name: string | null; condition: string | null } | null;
  is_own_return: boolean;
  can_decide: boolean;
  receive_at: { any_branch: true } | { any_branch: false; branch_id: string | null; branch_name: string | null } | null;
  // «دورة الإرجاعات V1»
  allowed_branch: { id: string; name: string };
  dropoff_deadline_at: string | null;
  units: { index: number; condition: UnitCondition; restocked: boolean; note: string | null }[];
  inspected: { at: string; role: string | null } | null;
  owner_decision: { decision: OwnerDecision; reason_code: string | null; amount: number | null; at: string | null; note: string | null } | null;
  counter_refusal: { reason_code: CounterRefusalReason | null; note: string | null; at: string; role: string | null } | null;
  payout: { status: "DUE" | "PAID"; paid_at: string | null; role: string | null } | null;
  exchange_fallback_reason: "REPLACEMENT_UNAVAILABLE" | "CUSTOMER_DAMAGE" | null;
  damaged_pieces: number;
  damaged_value: number;
  can_owner_decide: boolean;
  awaiting_owner_for_employee: boolean;
  can_mark_paid: boolean;
  online_needs_owner: boolean;
  awaiting_replacement_since: string | null;
  /** a refused piece waiting for the customer at the branch, then handed back */
  pieces_return: { due_at: string; returned_at: string | null; role: string | null; note: string | null } | null;
  dispute_open: boolean;
  piece_collection_chosen_at: string | null;
  can_hand_back: boolean;
}

export interface ReturnEvent {
  id: string;
  at: string;
  kind: string;
  actor: TimelineActor;
  condition?: string | null;
  branch_name?: string | null;
  amount?: number | null;
  method?: string | null;
  direction?: string | null;
  units?: Record<string, number> | null;
  decision?: string | null;
  reason_code?: string | null;
}

export interface ReturnPreview {
  return_id: string;
  number: string;
  order_number: string;
  outcome: ReturnOutcome;
  item: ReturnItem & { quantity: number };
  replacement: ReturnItem | null;
  money: ReturnMoney;
  code_expires_at: string;
  receiving_branch: { id: string; name: string };
  allowed_branch: { id: string | null; name: string | null } | null;
  can_receive_here: boolean;
  blocked_reason: "SELF_DECISION_FORBIDDEN" | "WRONG_BRANCH_FOR_EXCHANGE" | "RETURN_WRONG_BRANCH" | "BRANCH_CLOSED_FOR_RETURNS" | "BRANCH_HOURS_NOT_SET" | null;
  // «دورة الإرجاعات V1»: the counter inspects exactly this many pieces
  quantity: number;
  next_open_at: string | null;
  can_refuse_here: boolean;
}

export interface RedeemResult {
  id: string;
  status: string;
  receiving_branch_id: string;
  received_at: string;
  item_condition: "RESELLABLE" | "DAMAGED";
  desired_outcome: ReturnOutcome;
  // «دورة الإرجاعات V1»
  units: { intact: number; manufacturing_defect: number; wrong_item: number; customer_damage: number } | null;
  awaiting_owner: boolean;
  refund_payout: "DUE" | null;
  settlement: { net_amount: number; direction: "COLLECT_CASH" | "REFUND_CASH" | "NONE" } | null;
  refund: { amount: number; method: "COD_CASH" | "ONLINE_GATEWAY" } | null;
}

export interface ReturnFilters {
  tab: ReturnTab;
  outcome: ReturnOutcome | null;
  from: string | null;
  to: string | null;
  q: string;
  scope: "branch" | "all";
  branch: string | null;
}

const base = (vendorId: string, branchId: string) => `/vendors/${vendorId}/branches/${branchId}`;
const isDate = (s: string | null) => s !== null && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isId = (s: string | null) => s !== null && /^[0-9a-f-]{36}$/i.test(s);

export function readReturnFilters(sp: URLSearchParams): ReturnFilters {
  const tab = sp.get("tab");
  const outcome = sp.get("type");
  return {
    tab: RETURN_TABS.includes(tab as ReturnTab) ? (tab as ReturnTab) : "pending_decision",
    outcome: outcome === "RETURN" || outcome === "EXCHANGE" ? outcome : null,
    from: isDate(sp.get("from")) ? sp.get("from") : null,
    to: isDate(sp.get("to")) ? sp.get("to") : null,
    q: sp.get("q") ?? "",
    scope: sp.get("scope") === "all" ? "all" : "branch",
    branch: isId(sp.get("branch")) ? sp.get("branch") : null,
  };
}

export function fetchReturnQueue(vendorId: string, branchId: string, f: ReturnFilters, cursor?: string | null) {
  const p = new URLSearchParams();
  if (f.tab !== "pending_decision") p.set("tab", f.tab);
  if (f.outcome) p.set("outcome", f.outcome);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.scope === "all" && f.branch) p.set("branch", f.branch);
  if (cursor) p.set("cursor", cursor);
  const qs = p.toString();
  // the owner's «كل الفروع»: the store-wide board (owner only on the server too)
  const path = f.scope === "all" ? `/vendors/${vendorId}/return-queue` : `${base(vendorId, branchId)}/return-queue`;
  return apiFetch<ReturnPage>(`${path}${qs ? `?${qs}` : ""}`);
}
export const fetchReturn = (vendorId: string, branchId: string, id: string) =>
  apiFetch<ReturnDetail>(`${base(vendorId, branchId)}/return-queue/${encodeURIComponent(id)}`);
export const fetchReturnTimeline = (vendorId: string, branchId: string, id: string) =>
  apiFetch<{ items: ReturnEvent[]; truncated: boolean }>(`${base(vendorId, branchId)}/return-queue/${encodeURIComponent(id)}/timeline`);

/** The existing decision endpoint (approve / reject with a reason). */
export function decideReturn(vendorId: string, branchId: string, id: string, decision: "approve" | "reject", reason?: string) {
  return apiFetch(`${base(vendorId, branchId)}/returns/${encodeURIComponent(id)}/decision`, {
    method: "PATCH",
    body: decision === "approve" ? { decision } : { decision, rejection_reason: reason },
    idempotencyKey: newIdempotencyKey("return-decision"),
  });
}
/** What the code would receive here - never consumes it. */
export function lookupReturn(vendorId: string, code: string, receivingBranchId: string) {
  return apiFetch<ReturnPreview>(`/vendors/${vendorId}/returns/lookup`, {
    method: "POST",
    body: { code, receiving_branch_id: receivingBranchId },
  });
}
/** «دورة الإرجاعات V1»: the receipt with one inspection per piece (one transaction, final). */
export function redeemReturn(vendorId: string, code: string, receivingBranchId: string, units: { condition: UnitCondition; note?: string }[]) {
  return apiFetch<RedeemResult>(`/vendors/${vendorId}/returns/redeem`, {
    method: "POST",
    body: { code, receiving_branch_id: receivingBranchId, units },
    idempotencyKey: newIdempotencyKey("return-redeem"),
  });
}
/** «رفض عند الاستلام»: nothing is taken; the shopper keeps her right to dispute. */
export function refuseAtCounter(vendorId: string, code: string, receivingBranchId: string, reason: CounterRefusalReason, note?: string) {
  return apiFetch<{ id: string; status: string }>(`/vendors/${vendorId}/returns/refuse-at-counter`, {
    method: "POST",
    body: { code, receiving_branch_id: receivingBranchId, reason_code: reason, ...(note ? { note } : {}) },
    idempotencyKey: newIdempotencyKey("return-refuse"),
  });
}
/** The owner's decision on damaged / used pieces (owner only on the server too). */
export function ownerDecideReturn(vendorId: string, branchId: string, id: string, body: { decision: OwnerDecision; reason_code: string; note?: string; amount?: number }) {
  return apiFetch(`${base(vendorId, branchId)}/returns/${encodeURIComponent(id)}/owner-decision`, {
    method: "POST",
    body,
    idempotencyKey: newIdempotencyKey("return-owner-decision"),
  });
}
/** The documented hand-back of a refused piece, against the shopper's own code. */
export function handBackPieces(vendorId: string, branchId: string, id: string, code: string, note?: string) {
  return apiFetch(`${base(vendorId, branchId)}/returns/${encodeURIComponent(id)}/hand-back-pieces`, {
    method: "POST",
    body: { code, ...(note ? { note } : {}) },
    idempotencyKey: newIdempotencyKey("return-hand-back"),
  });
}
/** «تم تسليمه نقداً» / «تم تنفيذ الاسترداد» (an online one: the owner only, on the server too). */
export function markRefundPaid(vendorId: string, branchId: string, id: string, note?: string) {
  return apiFetch(`${base(vendorId, branchId)}/returns/${encodeURIComponent(id)}/refund-paid`, {
    method: "POST",
    body: note ? { note } : {},
    idempotencyKey: newIdempotencyKey("return-refund-paid"),
  });
}

export const itemTitle = (i: ReturnItem, lang: "ar" | "en") => (lang === "en" ? i.title_en || i.title_ar : i.title_ar || i.title_en) ?? "—";
export const itemColor = (i: ReturnItem, lang: "ar" | "en") => (lang === "en" ? i.color_name_en || i.color_name_ar : i.color_name_ar || i.color_name_en);
