"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import AuthField from "@/components/AuthField";
import AuthLogo from "@/components/AuthLogo";
import { MailIcon, MessageCodeIcon } from "@/components/AuthIcons";
import PasswordInput from "@/components/PasswordInput";
import { ErrorBanner } from "@/components/States";
import { apiFetch } from "@/lib/api";
import { codeDigits, emailAuthError } from "@/lib/emailAuth";
import { setSessionToken } from "@/lib/session";
import styles from "../auth-pages.module.css";

type Step = "email" | "code";

const RESEND_WAIT_SECONDS = 60;

// «هوية البريد» (2026-12-09): a forgotten password, by a code sent to the
// account's confirmed email (POST /auth/email/password/reset-request ->
// /reset-confirm). The answer to the request is the same whether or not
// the email has an account. Accounts that sign in with a phone number keep
// their own page (/reset-password).
export default function ForgotPasswordPage() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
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
      setError(emailAuthError(err));
    } finally {
      setLoading(false);
    }
  }

  function request(e?: FormEvent) {
    e?.preventDefault();
    void run(async () => {
      await apiFetch("/auth/email/password/reset-request", {
        method: "POST",
        auth: false,
        body: { email: email.trim() },
      });
      setCode("");
      setStep("code");
      setWait(RESEND_WAIT_SECONDS);
      if (!e) setNotice("أُرسل طلب رمز جديد. استخدمي آخر رمز يصلك.");
    });
  }

  function confirm(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const res = await apiFetch<{ session_token: string }>("/auth/email/password/reset-confirm", {
        method: "POST",
        auth: false,
        body: { email: email.trim(), code, new_password: password },
      });
      setSessionToken(res.session_token);
      router.push("/");
    });
  }

  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <AuthLogo />
        <div className={styles.header}>
          <h1>نسيتِ كلمة المرور؟</h1>
          <p>الخطوة {step === "email" ? 1 : 2} من 2</p>
        </div>

        {error && <ErrorBanner message={error} />}
        {notice && (
          <p className={styles.helperText} role="status">
            {notice}
          </p>
        )}

        {step === "email" && (
          <form onSubmit={request}>
            <div className={styles.fields}>
              <AuthField
                id="email"
                label="البريد الإلكتروني للحساب"
                icon={<MailIcon />}
                ltr
                type="email"
                autoComplete="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <button className={styles.button} type="submit" disabled={loading}>
              <span className={styles.buttonArrow}>←</span>
              {loading ? "جارٍ الإرسال..." : "إرسال رمز إعادة التعيين"}
            </button>
          </form>
        )}

        {step === "code" && (
          <form onSubmit={confirm}>
            <p className={styles.helperText}>
              إن كان <bdi dir="ltr">{email}</bdi> بريدًا مؤكَّدًا لحساب، فقد أرسلنا إليه رمزًا من 6 أرقام صالحًا لمدة 10 دقائق.
              عند تغيير كلمة المرور يُسجَّل الخروج من الأجهزة الأخرى.
            </p>
            <div className={styles.fields}>
              <AuthField
                id="code"
                label="الرمز"
                icon={<MessageCodeIcon />}
                ltr
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(codeDigits(e.target.value))}
                required
              />
              <PasswordInput
                id="new-password"
                label="كلمة المرور الجديدة (8 أحرف على الأقل)"
                value={password}
                onChange={setPassword}
                autoComplete="new-password"
                minLength={8}
                placeholder="أدخلي كلمة المرور الجديدة"
                required
              />
            </div>
            <button className={styles.button} type="submit" disabled={loading || code.length !== 6}>
              <span className={styles.buttonArrow}>←</span>
              {loading ? "جارٍ الحفظ..." : "حفظ كلمة المرور الجديدة"}
            </button>
            <div className={styles.linkRow}>
              <button type="button" className={styles.textButton} onClick={() => request()} disabled={loading || wait > 0}>
                {wait > 0 ? `إرسال رمز جديد بعد ${wait} ثانية` : "إرسال رمز جديد"}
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
          تذكّرتِ كلمة المرور؟ <Link href="/login">تسجيل الدخول</Link>
        </p>
        <p className={styles.bottomLink}>
          حساب قديم يدخل برقم الهاتف؟ <Link href="/reset-password">استعادة كلمة المرور برقم الهاتف</Link>
        </p>
      </div>
    </div>
  );
}
