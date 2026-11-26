import type { Lang } from "@/lib/i18n";

/**
 * «نافذة إلغاء أوضح» (2026-11-25): the closed list of reasons the store picks
 * when it cancels a whole order (the server checks the same list). The team
 * reads TEAM labels; the shopper reads a fixed SHOPPER message for the code -
 * never the team's own text.
 */
export const CANCEL_REASON_CODES = [
  "CUSTOMER_REQUEST",
  "OUT_OF_STOCK",
  "ITEM_DAMAGED",
  "CUSTOMER_UNREACHABLE",
  "DUPLICATE_ORDER",
  "OTHER",
] as const;
export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];
/** package C: + NOT_COLLECTED (an uncollected pickup order, set by «إعادة القطع للمخزون») */
// «التوصيل v2»: + DELIVERY_FAILED (closed after its parcel came back to the branch)
type StoredReason = CancelReasonCode | "NOT_COLLECTED" | "DELIVERY_FAILED";

const TEAM: Record<StoredReason, { ar: string; en: string }> = {
  NOT_COLLECTED: { ar: "لم يُستلم خلال مهلة الاحتفاظ", en: "Not collected within the hold" },
  DELIVERY_FAILED: { ar: "تعذّر التوصيل وعاد الطرد إلى الفرع", en: "Delivery failed and the parcel came back" },
  CUSTOMER_REQUEST: { ar: "العميلة طلبت الإلغاء", en: "The customer asked to cancel" },
  OUT_OF_STOCK: { ar: "القطعة غير متوفرة", en: "The item is not available" },
  ITEM_DAMAGED: { ar: "القطعة تالفة أو بها عيب", en: "The item is damaged or faulty" },
  CUSTOMER_UNREACHABLE: { ar: "تعذّر التواصل مع العميلة", en: "The customer could not be reached" },
  DUPLICATE_ORDER: { ar: "طلب مكرر", en: "Duplicate order" },
  OTHER: { ar: "سبب آخر", en: "Another reason" },
};

const SHOPPER: Record<StoredReason, { ar: string; en: string }> = {
  NOT_COLLECTED: { ar: "أُلغي الطلب لأنه لم يُستلم خلال مهلة الاحتفاظ (7 أيام من جاهزيته)، وأُعيدت القطع إلى الفرع.", en: "The order was cancelled because it was not collected within the hold (7 days from being ready), and the items went back to the branch." },
  DELIVERY_FAILED: { ar: "أُلغي الطلب لأن توصيله تعذّر وعاد الطرد إلى الفرع. إن كان مدفوعاً إلكترونياً فقد سُجّل استرداد المبلغ.", en: "The order was cancelled because it could not be delivered and the parcel came back to the branch. If you paid online, the refund was recorded." },
  CUSTOMER_REQUEST: { ar: "أُلغي الطلب بناءً على طلبكِ.", en: "The order was cancelled at your request." },
  OUT_OF_STOCK: { ar: "أُلغي الطلب لأن القطعة لم تعد متوفرة في الفرع.", en: "The order was cancelled because the item is no longer available at the branch." },
  ITEM_DAMAGED: { ar: "أُلغي الطلب لأن القطعة لم تجتز فحص الجودة في الفرع.", en: "The order was cancelled because the item did not pass the branch's quality check." },
  CUSTOMER_UNREACHABLE: { ar: "أُلغي الطلب لأن المتجر لم يتمكن من التواصل معكِ.", en: "The order was cancelled because the store could not reach you." },
  DUPLICATE_ORDER: { ar: "أُلغي الطلب لأنه مكرر لطلب آخر لديكِ.", en: "The order was cancelled because it duplicates another order of yours." },
  OTHER: { ar: "أُلغي الطلب من قِبل المتجر.", en: "The order was cancelled by the store." },
};

const known = (code: string | null | undefined): code is StoredReason =>
  !!code && (code === "NOT_COLLECTED" || code === "DELIVERY_FAILED" || (CANCEL_REASON_CODES as readonly string[]).includes(code));

export function cancelReasonLabel(code: string | null | undefined, lang: Lang): string | null {
  return known(code) ? TEAM[code][lang === "en" ? "en" : "ar"] : null;
}

export function cancelShopperMessage(code: string | null | undefined, lang: Lang): string | null {
  return known(code) ? SHOPPER[code][lang === "en" ? "en" : "ar"] : null;
}
