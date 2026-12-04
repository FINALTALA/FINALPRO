"use client";

import Link from "next/link";
import { useState } from "react";
import { ErrorBanner, EmptyState } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { registerTranslations } from "@/lib/i18n";
import { useT } from "@/lib/useLang";
import { useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

registerTranslations({
  ar: {
    "sec.title": "كلمة المرور والأجهزة",
    "sec.pw_title": "تغيير كلمة المرور",
    "sec.pw_current": "كلمة المرور الحالية",
    "sec.pw_new": "كلمة المرور الجديدة (8 أحرف على الأقل)",
    "sec.pw_confirm": "تأكيد كلمة المرور الجديدة",
    "sec.pw_mismatch": "كلمتا المرور الجديدتان غير متطابقتين.",
    "sec.pw_short": "كلمة المرور الجديدة 8 أحرف على الأقل.",
    "sec.pw_submit": "تغيير كلمة المرور",
    "sec.pw_busy": "جارٍ التغيير...",
    "sec.pw_refused": "تعذّر تغيير كلمة المرور - تحققي منها وحاولي مرة أخرى.",
    "sec.pw_done": "تم تغيير كلمة المرور. بقيتِ مسجّلة الدخول على هذا الجهاز، وخرجت كل الأجهزة الأخرى ({n}).",
    "sec.out_title": "تسجيل الخروج من كل الأجهزة",
    "sec.out_hint": "يُنهي الدخول على كل الأجهزة والمتصفحات الأخرى، ويُبقيكِ مسجّلة الدخول هنا.",
    "sec.out_submit": "تسجيل الخروج من الأجهزة الأخرى",
    "sec.out_busy": "جارٍ الخروج...",
    "sec.out_done": "خرجت كل الأجهزة الأخرى ({n}). بقيتِ مسجّلة الدخول هنا.",
    "sec.failed": "تعذّر إتمام العملية - حاولي مرة أخرى.",
    "sec.login_required": "سجّلي الدخول لإدارة كلمة المرور والأجهزة",
    "sec.login_action": "تسجيل الدخول",
    "sec.back": "رجوع إلى الإعدادات",
  },
  en: {
    "sec.title": "Password and devices",
    "sec.pw_title": "Change password",
    "sec.pw_current": "Current password",
    "sec.pw_new": "New password (at least 8 characters)",
    "sec.pw_confirm": "Confirm the new password",
    "sec.pw_mismatch": "The two new passwords don't match.",
    "sec.pw_short": "The new password needs at least 8 characters.",
    "sec.pw_submit": "Change password",
    "sec.pw_busy": "Changing...",
    "sec.pw_refused": "The password couldn't be changed - check it and try again.",
    "sec.pw_done": "Password changed. You're still signed in on this device; every other device was signed out ({n}).",
    "sec.out_title": "Sign out of every device",
    "sec.out_hint": "Ends the sign-in on every other device and browser, and keeps you signed in here.",
    "sec.out_submit": "Sign out the other devices",
    "sec.out_busy": "Signing out...",
    "sec.out_done": "Every other device was signed out ({n}). You're still signed in here.",
    "sec.failed": "That didn't work - try again.",
    "sec.login_required": "Sign in to manage your password and devices",
    "sec.login_action": "Sign in",
    "sec.back": "Back to settings",
  },
});

/**
 * «أمان حساب المتسوقة» (2026-12-04): her password and her signed-in
 * devices. The server decides everything (the current password, which
 * sessions end); this page only asks. A workspace tab is refused by the
 * server (SHOPPING_REQUIRED) - this is the person's own account.
 */
export default function AccountSecurityPage() {
  const t = useT();
  const loginLink = useLoginRedirectHref();
  const hydrated = useHydrated();
  const token = useSessionToken();
  useLoginWhenSessionLost(hydrated, token);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState<"pw" | "out" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (next.length < 8) return setError(t("sec.pw_short"));
    if (next !== confirm) return setError(t("sec.pw_mismatch"));
    setBusy("pw");
    try {
      const res = await apiFetch<{ other_sessions_ended: number }>("/customers/me/password", {
        method: "POST",
        body: { current_password: current, new_password: next },
      });
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(t("sec.pw_done").replace("{n}", String(res.other_sessions_ended)));
    } catch (err) {
      setError(err instanceof ApiError && err.code === "PASSWORD_CHANGE_REFUSED" ? t("sec.pw_refused") : t("sec.failed"));
    } finally {
      setBusy(null);
    }
  }

  async function endOthers() {
    setError(null);
    setDone(null);
    setBusy("out");
    try {
      const res = await apiFetch<{ other_sessions_ended: number }>("/customers/me/sessions/end-others", { method: "POST" });
      setDone(t("sec.out_done").replace("{n}", String(res.other_sessions_ended)));
    } catch {
      setError(t("sec.failed"));
    } finally {
      setBusy(null);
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
        <EmptyState title={t("sec.login_required")} actionHref={loginLink} actionLabel={t("sec.login_action")} />
      </div>
    );
  }

  return (
    <div className="page-shell">
      <div className="card" data-testid="account-security">
        <div className="brand">{t("sec.title")}</div>
        {error && <ErrorBanner message={error} />}
        {done && <div className="notice-banner" role="status" data-testid="sec-done">{done}</div>}

        <form onSubmit={(e) => void changePassword(e)} style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
          <h2 style={{ fontSize: "1rem", margin: 0 }}>{t("sec.pw_title")}</h2>
          <label>
            {t("sec.pw_current")}
            <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required data-testid="sec-current" />
          </label>
          <label>
            {t("sec.pw_new")}
            <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} data-testid="sec-new" />
          </label>
          <label>
            {t("sec.pw_confirm")}
            <input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required minLength={8} data-testid="sec-confirm" />
          </label>
          <button className="button button-block" type="submit" disabled={busy !== null} data-testid="sec-pw-submit">
            {busy === "pw" ? t("sec.pw_busy") : t("sec.pw_submit")}
          </button>
        </form>

        <div style={{ marginTop: 22, paddingTop: 16, borderTop: "1px solid rgba(0,0,0,.1)" }}>
          <h2 style={{ fontSize: "1rem", margin: 0 }}>{t("sec.out_title")}</h2>
          <p className="muted">{t("sec.out_hint")}</p>
          <button className="button button-block" type="button" disabled={busy !== null} onClick={() => void endOthers()} data-testid="sec-end-others">
            {busy === "out" ? t("sec.out_busy") : t("sec.out_submit")}
          </button>
        </div>

        <p className="muted" style={{ textAlign: "center", marginBottom: 0, marginTop: 14 }}>
          <Link href="/profile?view=settings">{t("sec.back")}</Link>
        </p>
      </div>
    </div>
  );
}
