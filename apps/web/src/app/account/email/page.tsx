"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import { EmptyState, ErrorBanner } from "@/components/States";
import { apiFetch } from "@/lib/api";
import { codeDigits, emailAuthError, type EmailStatus } from "@/lib/emailAuth";
import { SETTINGS_HREF } from "@/lib/accountSettingsText";
import { useFetch } from "@/lib/useFetch";
import { useHydrated, useSessionToken } from "@/lib/useSession";
import { useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";

type Step = "email" | "code" | "done";

// «هوية البريد وتأكيد الحساب» (2026-12-09): add an email to an account from
// before email sign-in, or change the account's email. The new address is
// proven by a 6-digit code sent to it (POST /auth/email/set/request with
// the current password -> /set/confirm). When an already-confirmed email
// is replaced, the old address receives a short security notice (no code,
// no new address). The phone number and its sign-in are not touched.
export default function AccountEmailPage() {
  const loginLink = useLoginRedirectHref();
  const hydrated = useHydrated();
  const token = useSessionToken();
  useLoginWhenSessionLost(hydrated, token);
  const status = useFetch<EmailStatus>(token ? "/auth/email/status" : null, true);
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setError(null);
    setLoading(true);
    try {
      await action();
    } catch (err) {
      setError(emailAuthError(err));
    } finally {
      setLoading(false);
    }
  }

  function request(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      await apiFetch("/auth/email/set/request", {
        method: "POST",
        body: { email: email.trim(), current_password: password },
      });
      setPassword("");
      setCode("");
      setStep("code");
    });
  }

  function confirm(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const res = await apiFetch<{ email: string }>("/auth/email/set/confirm", {
        method: "POST",
        body: { code },
      });
      setSaved(res.email);
      setStep("done");
    });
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
        <EmptyState title="سجّلي الدخول لإدارة بريدك الإلكتروني" actionHref={loginLink} actionLabel="تسجيل الدخول" />
      </div>
    );
  }

  const current = status.data;
  const hasEmail = Boolean(current?.email_verified && current.email);

  return (
    <div className="page-shell">
      <div className="card" data-testid="account-email">
        <div className="brand">{hasEmail ? "تغيير البريد الإلكتروني" : "إضافة بريد إلكتروني"}</div>

        {current && step !== "done" && (
          <p className="muted" style={{ textAlign: "center" }}>
            {hasEmail ? (
              <>
                بريدك الحالي: <bdi dir="ltr">{current.email}</bdi>
              </>
            ) : (
              "حسابك مسجّل برقم الهاتف. أضيفي بريدًا إلكترونيًا وأكّديه ليصبح طريقتك في الدخول واستعادة كلمة المرور. يبقى رقم هاتفك كما هو."
            )}
          </p>
        )}

        {status.apiError != null && status.status !== 401 && <ErrorBanner message={emailAuthError(status.apiError)} />}
        {error && <ErrorBanner message={error} />}

        {step === "email" && (
          <form onSubmit={request}>
            <div className="field">
              <label htmlFor="new-email">{hasEmail ? "البريد الإلكتروني الجديد" : "البريد الإلكتروني"}</label>
              <input
                id="new-email"
                type="email"
                dir="ltr"
                autoComplete="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="current-password">كلمة المرور الحالية</label>
              <input
                id="current-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <p className="muted">سنرسل رمز تأكيد من 6 أرقام إلى هذا البريد. لا يتغيّر شيء قبل إدخال الرمز.</p>
            <button className="button button-block" type="submit" disabled={loading}>
              {loading ? "جارٍ الإرسال..." : "إرسال رمز التأكيد"}
            </button>
            {current?.pending_email && (
              <button type="button" className="button button-secondary button-block" style={{ marginTop: 10 }} onClick={() => { setEmail(current.pending_email ?? ""); setStep("code"); }}>
                لديّ رمز مرسل إلى <bdi dir="ltr">{current.pending_email}</bdi>
              </button>
            )}
          </form>
        )}

        {step === "code" && (
          <form onSubmit={confirm}>
            <p className="muted">
              أدخلي الرمز المكوّن من 6 أرقام المرسل إلى <bdi dir="ltr">{email}</bdi>. صلاحيته 10 دقائق ويُستخدم مرة واحدة.
            </p>
            <div className="field">
              <label htmlFor="email-code">رمز التأكيد</label>
              <input
                id="email-code"
                inputMode="numeric"
                dir="ltr"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(codeDigits(e.target.value))}
                required
              />
            </div>
            <button className="button button-block" type="submit" disabled={loading || code.length !== 6}>
              {loading ? "جارٍ التأكيد..." : "تأكيد البريد"}
            </button>
            <button type="button" className="button button-secondary button-block" style={{ marginTop: 10 }} onClick={() => { setStep("email"); setError(null); }}>
              تعديل البريد أو طلب رمز جديد
            </button>
          </form>
        )}

        {step === "done" && (
          <div className="notice-banner" role="status" data-testid="account-email-done">
            تم تأكيد بريدك <bdi dir="ltr">{saved}</bdi>. يمكنك الآن الدخول به مع كلمة المرور.
          </div>
        )}

        <p style={{ textAlign: "center", marginTop: 16 }}>
          <Link href={SETTINGS_HREF}>رجوع إلى الإعدادات</Link>
        </p>
      </div>
    </div>
  );
}
