"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { FormEvent, Suspense, useEffect, useState } from "react";
import AuthField from "@/components/AuthField";
import AuthLogo from "@/components/AuthLogo";
import { MailIcon, PhoneIcon } from "@/components/AuthIcons";
import PasswordInput from "@/components/PasswordInput";
import { ErrorBanner } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { safeNextPath } from "@/lib/loginRedirect";
import { setSessionToken } from "@/lib/session";
import { hasPendingGuestLines } from "@/lib/guestCart";
import styles from "../auth-pages.module.css";
import { apiErrorMessage } from "@/lib/apiErrors";
import { emailAuthError } from "@/lib/emailAuth";
import { normalizePhoneInput } from "@/lib/phone";

// Only a same-site path is honoured for ?next= (TB-34: lib/loginRedirect.ts
// is the one rule - no absolute URL, "//", "/\\", backslash or control
// character, so no open redirect); anything else goes home.
function safeNext(raw: string | null): string {
  return safeNextPath(raw) ?? "/";
}

// «هوية البريد» (2026-12-09): an account signs in with its confirmed email
// and password - no code at sign-in. Accounts from before email sign-in
// keep their phone + password sign-in, one tap away (?method=phone opens
// it directly); once inside they are asked to add an email.
type Method = "email" | "phone";

function LoginForm() {
  const router = useRouter();
  const search = useSearchParams();
  const next = safeNext(search.get("next"));
  const [method, setMethod] = useState<Method>(search.get("method") === "phone" ? "phone" : "email");
  const [email, setEmail] = useState("");
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null);
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deactivated, setDeactivated] = useState(false);
  const [loading, setLoading] = useState(false);

  // 2026-11-24: the sign-in page is always the whole site's page - never a
  // form inside the account overlay or the store's management window. Loaded
  // inside one of this site's frames, it moves the top window here (the same
  // address, `next` kept); everything around it closes with that load.
  useEffect(() => {
    try {
      if (window.top && window.top !== window.self) {
        const url = new URL(window.location.href);
        const nextParam = url.searchParams.get("next");
        if (nextParam) {
          // a frame's own `?embed=` layout must not come back as the whole page
          const n = new URL(nextParam, url.origin);
          n.searchParams.delete("embed");
          url.searchParams.set("next", `${n.pathname}${n.search}${n.hash}`);
        }
        window.top.location.replace(`${url.pathname}${url.search}`);
      }
    } catch {
      // a foreign parent: stay as we are
    }
  }, []);

  function switchMethod(to: Method) {
    setMethod(to);
    setError(null);
    setDeactivated(false);
    setUnverifiedEmail(null);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDeactivated(false);
    setUnverifiedEmail(null);
    setLoading(true);
    try {
      const res =
        method === "email"
          ? await apiFetch<{ session_token: string }>("/auth/email/login", {
              method: "POST",
              auth: false,
              body: { email: email.trim(), password },
            })
          : await apiFetch<{ session_token: string }>("/auth/login", {
              method: "POST",
              auth: false,
              body: { phone: normalizePhoneInput(phone), password },
            });
      setSessionToken(res.session_token);
      // «سلة الزائرة»: what she added as a visitor joins her cart there (and
      // she sees the result); otherwise back to where she was
      router.push(hasPendingGuestLines() ? "/cart" : next);
    } catch (err) {
      // Phase A++ (item 8): the central words, never the API's English sentence.
      setError(method === "email" ? emailAuthError(err) : apiErrorMessage(err, "ar"));
      if (err instanceof ApiError && err.code === "EMAIL_NOT_VERIFIED") {
        setUnverifiedEmail(email.trim());
      }
      // Sprint 22 (FR-AUTH-014): a deactivated account's own login
      // attempt must still lead somewhere - without this, the
      // reactivation flow (/reactivate) would be undiscoverable.
      if (err instanceof ApiError && err.code === "ACCOUNT_DEACTIVATED") {
        setDeactivated(true);
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={styles.page}>
      <form className={styles.card} onSubmit={onSubmit}>
        <AuthLogo />
        <div className={styles.header}>
          <h1>تسجيل الدخول</h1>
          <p>
            {method === "email"
              ? "أهلاً بعودتك! سجّلي دخولك ببريدك الإلكتروني وكلمة المرور"
              : "الدخول برقم الهاتف للحسابات المسجّلة به سابقًا"}
          </p>
        </div>

        {error && <ErrorBanner message={error} />}
        {deactivated && (
          <div className={styles.linkRow}>
            <Link href="/reactivate">استرجاع الحساب المعطّل</Link>
          </div>
        )}
        {unverifiedEmail && (
          <div className={styles.linkRow}>
            <Link href={`/register?verify=${encodeURIComponent(unverifiedEmail)}`} data-testid="login-confirm-email">
              تأكيد البريد الإلكتروني
            </Link>
          </div>
        )}

        <div className={styles.fields}>
          {method === "email" ? (
          <AuthField
            id="email"
            label="البريد الإلكتروني"
            icon={<MailIcon />}
            ltr
            type="email"
            autoComplete="username"
            placeholder="name@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          ) : (
          <AuthField
            id="phone"
            label="رقم الهاتف"
            icon={<PhoneIcon />}
            ltr
            type="tel"
            autoComplete="username"
            placeholder="+970 59 XXX XXXX"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            required
          />
          )}
          <PasswordInput
            id="password"
            label="كلمة المرور"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            placeholder="أدخل كلمة المرور"
            required
          />
        </div>

        <button className={styles.button} type="submit" disabled={loading}>
          <span className={styles.buttonArrow}>←</span>
          {loading ? "جارٍ الدخول..." : "تسجيل الدخول"}
        </button>

        <div className={styles.linkRow}>
          <Link href={method === "email" ? "/forgot-password" : "/reset-password"}>نسيتِ كلمة المرور؟</Link>
        </div>

        <div className={styles.linkRow}>
          <button
            type="button"
            className={styles.textButton}
            onClick={() => switchMethod(method === "email" ? "phone" : "email")}
            data-testid="login-method-switch"
          >
            {method === "email" ? "حساب قديم برقم الهاتف؟ الدخول برقم الهاتف" : "الدخول بالبريد الإلكتروني"}
          </button>
        </div>

        <div className={styles.divider}>
          <span />
          <p>أو</p>
          <span />
        </div>

        <p className={styles.bottomLink}>
          ليس لديك حساب؟ <Link href="/register">إنشاء حساب</Link>
        </p>
        <p className={styles.bottomLink}>
          لديك دعوة للعمل في متجر؟{" "}
          <Link href="/join-team" data-testid="join-team-entry">انضمام إلى فريق متجر</Link>
        </p>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
