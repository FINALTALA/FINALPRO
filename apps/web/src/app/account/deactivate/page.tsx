"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ErrorBanner, EmptyState } from "@/components/States";
import { ApiError, apiFetch, newIdempotencyKey } from "@/lib/api";
import { clearSession } from "@/lib/session";
import { registerTranslations } from "@/lib/i18n";
import { useT } from "@/lib/useLang";
import { useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

registerTranslations({
  ar: {
    "deactivate.title": "إغلاق الحساب",
    "deactivate.warning_title": "تنبيه قبل المتابعة",
    "deactivate.warning_body":
      "سيُعطَّل حسابك فوراً وستُنهى كل جلسات الدخول على كل الأجهزة، ولن تصلك أي إشعارات أو تنبيهات. يمكنك استرجاعه خلال 30 يوماً من صفحة استرجاع الحساب برقم هاتفك، فتعود عناوينك ومحفوظاتك ومتابعاتك - أما السلة وأي حجز دفع فيُلغيان الآن ولا يعودان. بعد 30 يوماً تُحذف بياناتك الشخصية نهائياً (الرقم والاسم والعناوين والمحفوظات) ولا يمكن استرجاع الحساب، وتبقى طلباتك السابقة في سجلات المتجر بلا بياناتك ولا ملاحظاتك، وتبقى تقييماتك نجوماً فقط (بلا نص ولا صور) باسم «مستخدمة سابقة». لا يمكن الإغلاق إن كان لديك طلب غير منتهٍ، أو إرجاع مفتوح، أو بلاغ «لم يصلني» مفتوح، أو عملية دفع جارية، أو إن كنتِ المالكة الوحيدة النشطة لمتجر لم يُغلَق.",
    "deactivate.confirm_button": "تعطيل حسابي",
    "deactivate.confirming": "جارٍ التعطيل...",
    "deactivate.cancel": "تراجع",
    "deactivate.failed": "تعذّر تعطيل الحساب",
    "deactivate.login_required": "سجّلي الدخول لإغلاق حسابك",
    "deactivate.login_action": "تسجيل الدخول",
    "deactivate.block.order": "لديك طلب غير منتهٍ - انتظري اكتماله أو ألغيه أولاً.",
    "deactivate.block.return": "لديك إرجاع لم يُغلق بعد - يجب أن ينتهي أولاً.",
    "deactivate.block.dispute": "لديك بلاغ «لم يصلني» مفتوح - يجب أن يُحل أولاً.",
    "deactivate.block.checkout": "لديك عملية دفع جارية - أكمليها أو ألغيها أولاً.",
    "deactivate.block.owner": "أنتِ المالكة الوحيدة النشطة لمتجر - انقلي الملكية أو أغلقي المتجر أولاً.",
  },
  en: {
    "deactivate.title": "Deactivate account",
    "deactivate.warning_title": "Before you continue",
    "deactivate.warning_body":
      "Your account will be deactivated immediately, every device signed out, and no notifications or alerts will reach you. You can recover it within 30 days from the account-recovery page with your phone number - your addresses, saves and follows come back; your cart and any checkout in progress are cancelled now and don't come back. After 30 days your personal data (number, name, addresses, saves) is deleted for good and the account can't be recovered; your past orders stay in the stores' records without your details or notes, and your reviews keep only their stars (no text, no photos) as «former customer». You can't close the account while you have an unfinished order, an open return, an open «not received» report, a checkout in progress, or while you're the only active owner of a store that isn't closed.",
    "deactivate.confirm_button": "Deactivate my account",
    "deactivate.confirming": "Deactivating...",
    "deactivate.cancel": "Cancel",
    "deactivate.failed": "Couldn't deactivate the account",
    "deactivate.login_required": "Sign in to deactivate your account",
    "deactivate.login_action": "Sign in",
    "deactivate.block.order": "You have an unfinished order - wait for it to finish or cancel it first.",
    "deactivate.block.return": "You have a return that isn't closed yet - it must finish first.",
    "deactivate.block.dispute": "You have an open «not received» report - it must be resolved first.",
    "deactivate.block.checkout": "You have a checkout in progress - finish or cancel it first.",
    "deactivate.block.owner": "You're the only active owner of a store - transfer ownership or close the store first.",
  },
});

const BLOCK_KEYS: Record<string, string> = {
  ACTIVE_ORDER_BLOCKS_DEACTIVATION: "deactivate.block.order",
  OPEN_RETURN_BLOCKS_DEACTIVATION: "deactivate.block.return",
  OPEN_DELIVERY_DISPUTE_BLOCKS_DEACTIVATION: "deactivate.block.dispute",
  LIVE_CHECKOUT_BLOCKS_DEACTIVATION: "deactivate.block.checkout",
  ACTIVE_VENDOR_OWNERSHIP_BLOCKS_DEACTIVATION: "deactivate.block.owner",
};

// Sprint 22 (FR-AUTH-014, PDR-034): the customer's own explicit
// deactivation action - SRS's literal "account deletion" route
// (DELETE /customers/me) is actually this reversible deactivation, so
// the UI is honest about that rather than calling it a deletion.
export default function DeactivateAccountPage() {
  const loginLink = useLoginRedirectHref();
  const router = useRouter();
  const hydrated = useHydrated();
  const token = useSessionToken();
  // TB-34: a session lost to a 401 goes to sign-in (with `next` = this page) rather than showing the sign-in button.
  useLoginWhenSessionLost(hydrated, token);
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirmDeactivate() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/customers/me", {
        method: "DELETE",
        idempotencyKey: newIdempotencyKey("deactivate"),
      });
      clearSession({ lost: false });
      // The account was just deactivated by its owner: a plain sign-in page, no `next`.
      router.replace("/login");
    } catch (err) {
      // the reasons it is refused, in her language (never the API's English)
      setError(err instanceof ApiError && BLOCK_KEYS[err.code ?? ""] ? t(BLOCK_KEYS[err.code!]) : t("deactivate.failed"));
    } finally {
      setBusy(false);
    }
  }

  if (!hydrated) {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 96, width: "100%", maxWidth: 480 }} />
      </div>
    );
  }

  if (!token) {
    return (
      <div className="page-shell">
        <EmptyState title={t("deactivate.login_required")} actionHref={loginLink} actionLabel={t("deactivate.login_action")} />
      </div>
    );
  }

  return (
    <div className="page-shell">
      <div className="card">
        <div className="brand">{t("deactivate.title")}</div>
        {error && <ErrorBanner message={error} />}

        <div className="error-banner" role="alert" style={{ marginBottom: 14 }}>
          <strong>{t("deactivate.warning_title")}</strong>
          <p style={{ marginTop: 6 }}>{t("deactivate.warning_body")}</p>
        </div>

        <button className="button button-block" disabled={busy} onClick={() => void confirmDeactivate()}>
          {busy ? t("deactivate.confirming") : t("deactivate.confirm_button")}
        </button>

        <p className="muted" style={{ textAlign: "center", marginBottom: 0, marginTop: 14 }}>
          <Link href="/profile?view=settings">{t("deactivate.cancel")}</Link>
        </p>
      </div>
    </div>
  );
}
