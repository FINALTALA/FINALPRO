import { ApiError } from "./api";
import { apiErrorMessage } from "./apiErrors";

// «هوية البريد وتأكيد الحساب - المرحلة الأولى»: the words of the email
// sign-in pages. The API's own message is never shown (it is English and
// generic on purpose); every answer here is chosen by its code.

const EMAIL_ERROR_TEXT: Record<string, string> = {
  INVALID_CREDENTIALS: "البريد الإلكتروني أو كلمة المرور غير صحيحة.",
  EMAIL_NOT_VERIFIED: "لم يُؤكَّد هذا البريد بعد. أدخلي الرمز الذي وصلك عليه، أو اطلبي رمزًا جديدًا.",
  EMAIL_CODE_INVALID: "الرمز غير صحيح. تأكّدي من آخر رمز وصلك على بريدك.",
  EMAIL_CODE_EXPIRED: "انتهت صلاحية هذا الرمز. اطلبي رمزًا جديدًا.",
  EMAIL_CODE_TOO_MANY_ATTEMPTS: "محاولات خاطئة كثيرة لهذا الرمز. اطلبي رمزًا جديدًا.",
  EMAIL_RATE_LIMITED: "طلبات كثيرة لهذا البريد. انتظري قليلًا ثم حاولي مرة أخرى.",
  EMAIL_NOT_SENT: "تعذّر إرسال البريد الآن. حاولي بعد قليل.",
  EMAIL_UNCHANGED: "هذا هو بريدك الحالي.",
  EMAIL_UNAVAILABLE: "لا يمكن استخدام هذا البريد. اختاري بريدًا آخر.",
  PASSWORD_INCORRECT: "كلمة المرور الحالية غير صحيحة.",
  ACCOUNT_DEACTIVATED: "هذا الحساب معطّل. يمكنك استرجاعه من صفحة استرجاع الحساب.",
  VALIDATION_FAILED: "تحقّقي من البريد الإلكتروني وكلمة المرور (8 أحرف على الأقل).",
};

export function emailAuthError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code && EMAIL_ERROR_TEXT[err.code]) return EMAIL_ERROR_TEXT[err.code];
    if (err.status === 429) return "محاولات كثيرة. انتظري دقيقة ثم حاولي مرة أخرى.";
    if (err.status === 400) return EMAIL_ERROR_TEXT.VALIDATION_FAILED;
  }
  return apiErrorMessage(err, "ar");
}

/** The account's email state (GET /auth/email/status). */
export interface EmailStatus {
  email: string | null;
  email_verified: boolean;
  needs_email: boolean;
  has_phone_sign_in: boolean;
  pending_email: string | null;
}

/** Only digits, at most 6 - what a code field keeps of what was typed or pasted. */
export function codeDigits(raw: string): string {
  return raw
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\D/g, "")
    .slice(0, 6);
}
