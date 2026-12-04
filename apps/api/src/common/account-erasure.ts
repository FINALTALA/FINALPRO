/**
 * «أمان حساب المتسوقة ودورة إغلاقه» (2026-12-04): the shared facts of an
 * erased account (see User.erasedAt and AccountErasureService).
 */

/** How long a deactivated account can be reactivated (PDR-034). */
export const ACCOUNT_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * An erased account's `phone` becomes this prefix + its user id: unique
 * (the column is), never a phone number (no DTO accepts it), so the real
 * number is free to register a new account.
 */
export const ERASED_PHONE_PREFIX = 'erased:';

export function erasedPhonePlaceholder(userId: string): string {
  return `${ERASED_PHONE_PREFIX}${userId}`;
}

/** A shopper's phone as a store screen may show it: null once erased. */
export function shownPhone(phone: string): string | null {
  return phone.startsWith(ERASED_PHONE_PREFIX) ? null : phone;
}

/** What a public review shows for an erased author. */
export const FORMER_CUSTOMER_LABEL = 'مستخدمة سابقة';
