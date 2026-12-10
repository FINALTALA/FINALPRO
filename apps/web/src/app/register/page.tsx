"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useEffect, useState } from "react";
import AuthField from "@/components/AuthField";
import AuthLogo from "@/components/AuthLogo";
import { MailIcon, MessageCodeIcon } from "@/components/AuthIcons";
import PasswordInput from "@/components/PasswordInput";
import { ErrorBanner } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { codeDigits, emailAuthError } from "@/lib/emailAuth";
import { safeNextPath } from "@/lib/loginRedirect";
import { setSessionToken } from "@/lib/session";
import { hasPendingGuestLines } from "@/lib/guestCart";
import { useLang } from "@/lib/useLang";
import { LEGAL_TEXT, useLegalCurrent } from "@/lib/legal";
import styles from "../auth-pages.module.css";

type Step = "details" | "code";

const RESEND_WAIT_SECONDS = 60;

// «هوية البريد وتأكيد الحساب» (2026-12-09): a new account is an email and a
// password (POST /auth/email/register), confirmed by the 6-digit code sent
// to that email (POST /auth/email/register/verify) - the account exists
// only once the code is confirmed. `?verify=<email>` opens the code step
// directly (a sign-in with an email that is not confirmed yet links here).
// New accounts no longer start from a phone number; accounts from before
// keep signing in with theirs (/login).
function RegisterForm() {
  const router = useRouter();
  const lang = useLang();
  const search = useSearchParams();
  const next = safeNextPath(search.get("next")) ?? "/";
  const verifyParam = search.get("verify")?.trim() ?? "";
  const [step, setStep] = useState<Step>(verifyParam ? "code" : "details");
  const [email, setEmail] = useState(verifyParam);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // «الموافقة على الشروط»: one box per PUBLISHED document, never pre-ticked
  // (today the terms of use; a privacy box appears only once it is published)
  const legal = useLegalCurrent();
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [acceptPrivacy, setAcceptPrivacy] = useState(false);
  const words = LEGAL_TEXT[lang === "en" ? "en" : "ar"];
  const allTicked = !!legal && (!legal.terms || acceptTerms) && (!legal.privacy || acceptPrivacy);
  const [wait, setWait] = useState(0);

  useEffect(() => {
    if (wait <= 0) return;
    const id = window.setTimeout(() => setWait((w) => w - 1), 1000);
    return () => window.clearTimeout(id);
  }, [wait]);

  async function run(action: () => Promise<void>) {
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      await action();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "LEGAL_ACCEPTANCE_REQUIRED"
          ? words.required
          : err instanceof ApiError && err.code === "LEGAL_VERSION_CHANGED"
            ? words.changed
            : emailAuthError(err),
      );
    } finally {
      setLoading(false);
    }
  }

  function requestCode(e: FormEvent) {
    e.preventDefault();
    if (!allTicked) {
      setError(words.required);
      return;
    }
    void run(async () => {
      await apiFetch("/auth/email/register", {
        method: "POST",
        auth: false,
        body: { email: email.trim(), password },
      });
      setPassword("");
      setCode("");
      setStep("code");
      setWait(RESEND_WAIT_SECONDS);
    });
  }

  function resend() {
    void run(async () => {
      await apiFetch("/auth/email/register/resend", {
        method: "POST",
        auth: false,
        body: { email: email.trim() },
      });
      setCode("");
      setWait(RESEND_WAIT_SECONDS);
      setNotice("إن كان هذا البريد بانتظار التأكيد، فقد أُرسل إليه رمز جديد. استخدمي آخر رمز يصلك.");
    });
  }

  function verify(e: FormEvent) {
    e.preventDefault();
    if (!allTicked) {
      setError(words.required);
      return;
    }
    void run(async () => {
      const res = await apiFetch<{ session_token: string }>("/auth/email/register/verify", {
        method: "POST",
        auth: false,
        body: {
          email: email.trim(),
          code,
          ...(legal?.terms ? { accept_terms: acceptTerms, terms_version: legal.terms.version } : {}),
          ...(legal?.privacy ? { accept_privacy: acceptPrivacy, privacy_version: legal.privacy.version } : {}),
        },
      });
      setSessionToken(res.session_token);
      // «سلة الزائرة»: her visitor cart joins the new account's cart there
      router.push(hasPendingGuestLines() ? "/cart" : next);
    });
  }

  function changeEmail() {
    setStep("details");
    setCode("");
    setError(null);
    setNotice(null);
  }

  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <AuthLogo />
        <div className={styles.header}>
          <h1>{step === "details" ? "إنشاء حساب" : "تأكيد البريد الإلكتروني"}</h1>
          <p>الخطوة {step === "details" ? 1 : 2} من 2</p>
        </div>

        {error && <ErrorBanner message={error} />}
        {notice && (
          <p className={styles.helperText} role="status">
            {notice}
          </p>
        )}

        {step === "details" && (
          <form onSubmit={requestCode}>
            <div className={styles.fields}>
              <AuthField
                id="email"
                label="البريد الإلكتروني"
                icon={<MailIcon />}
                ltr
                type="email"
                autoComplete="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
              <PasswordInput
                id="password"
                label="كلمة المرور (8 أحرف على الأقل)"
                value={password}
                onChange={setPassword}
                autoComplete="new-password"
                minLength={8}
                placeholder="أدخلي كلمة المرور"
                required
              />
            </div>
            <div className="legal-consents" role="group" aria-label={words.terms}>
              {legal?.terms && (
                <label className="legal-consent">
                  <input type="checkbox" checked={acceptTerms} onChange={(e) => setAcceptTerms(e.target.checked)} data-testid="register-accept-terms" />
                  <span>
                    {words.terms} (<Link href={legal.terms.url} target="_blank">{words.read}</Link>)
                  </span>
                </label>
              )}
              {legal?.privacy && (
                <label className="legal-consent">
                  <input type="checkbox" checked={acceptPrivacy} onChange={(e) => setAcceptPrivacy(e.target.checked)} data-testid="register-accept-privacy" />
                  <span>
                    {words.privacy} (<Link href={legal.privacy.url} target="_blank">{words.read}</Link>)
                  </span>
                </label>
              )}
            </div>
            <button className={styles.button} type="submit" disabled={loading || !allTicked || !legal} data-testid="register-submit">
              <span className={styles.buttonArrow}>←</span>
              {loading ? "جارٍ الإرسال..." : "إرسال رمز التأكيد"}
            </button>
          </form>
        )}

        {step === "code" && (
          <form onSubmit={verify}>
            <p className={styles.helperText}>
              أدخلي الرمز المكوّن من 6 أرقام المرسل إلى <bdi dir="ltr">{email}</bdi>. صلاحيته 10 دقائق ويُستخدم مرة واحدة.
              إن لم يصلك، تفقّدي مجلد الرسائل غير المرغوب فيها.
            </p>
            <div className={styles.fields}>
              <AuthField
                id="code"
                label="رمز التأكيد"
                icon={<MessageCodeIcon />}
                ltr
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(codeDigits(e.target.value))}
                required
              />
            </div>
            <div className="legal-consents" role="group" aria-label={words.terms}>
              {legal?.terms && (
                <label className="legal-consent">
                  <input type="checkbox" checked={acceptTerms} onChange={(e) => setAcceptTerms(e.target.checked)} data-testid="register-accept-terms" />
                  <span>{words.terms} (<Link href={legal.terms.url} target="_blank">{words.read}</Link>)</span>
                </label>
              )}
              {legal?.privacy && (
                <label className="legal-consent">
                  <input type="checkbox" checked={acceptPrivacy} onChange={(e) => setAcceptPrivacy(e.target.checked)} data-testid="register-accept-privacy" />
                  <span>{words.privacy} (<Link href={legal.privacy.url} target="_blank">{words.read}</Link>)</span>
                </label>
              )}
            </div>
            <button className={styles.button} type="submit" disabled={loading || code.length !== 6 || !allTicked || !legal}>
              <span className={styles.buttonArrow}>←</span>
              {loading ? "جارٍ التأكيد..." : "تأكيد وإنشاء الحساب"}
            </button>
            <div className={styles.linkRow}>
              <button type="button" className={styles.textButton} onClick={resend} disabled={loading || wait > 0}>
                {wait > 0 ? `إرسال رمز جديد بعد ${wait} ثانية` : "إرسال رمز جديد"}
              </button>
              {" · "}
              <button type="button" className={styles.textButton} onClick={changeEmail}>
                تعديل البريد
              </button>
            </div>
          </form>
        )}

        <div className={styles.divider}>
          <span />
          <p>أو</p>
          <span />
        </div>

        <p className={styles.bottomLink}>
          لديك حساب؟ <Link href="/login">تسجيل الدخول</Link>
        </p>
        <p className={styles.bottomLink}>
          لديك دعوة للعمل في متجر؟{" "}
          <Link href="/join-team" data-testid="join-team-entry">انضمام إلى فريق متجر</Link>
        </p>
      </div>
    </div>
  );
}

export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <RegisterForm />
    </Suspense>
  );
}
