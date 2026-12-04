"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ErrorBanner, EmptyState } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { LEGAL_TEXT, type MyLegalAcceptances } from "@/lib/legal";
import { useFetch } from "@/lib/useFetch";
import { useLang } from "@/lib/useLang";
import { safeNextPath, useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

const WORDS = {
  ar: {
    title: "شروط المنصة",
    lead: "للمتابعة في الشراء، اقرئي النسخة الحالية ووافقي عليها. التصفح متاح دون ذلك.",
    done: "وافقتِ على النسخ الحالية - يمكنك متابعة الشراء.",
    submit: "موافقة",
    busy: "جارٍ الحفظ...",
    failed: "تعذّر حفظ الموافقة - حاولي مرة أخرى.",
    login: "سجّلي الدخول أولاً",
    login_action: "تسجيل الدخول",
    back: "متابعة",
    version: "النسخة",
  },
  en: {
    title: "Platform terms",
    lead: "To keep buying, read the current versions and accept them. Browsing stays open without it.",
    done: "You accepted the current versions - you can keep buying.",
    submit: "Accept",
    busy: "Saving...",
    failed: "Couldn't save your acceptance - try again.",
    login: "Sign in first",
    login_action: "Sign in",
    back: "Continue",
    version: "Version",
  },
} as const;

/**
 * «الموافقة على الشروط والخصوصية» (2026-12-04): an account that has not
 * accepted the CURRENT versions (an older account, or after a new version)
 * accepts them here - two separate boxes, never pre-ticked. The server
 * records the versions and is the one that blocks checkout until then.
 */
export default function ConsentPage() {
  const lang = useLang() === "en" ? "en" : "ar";
  const w = WORDS[lang];
  const boxes = LEGAL_TEXT[lang];
  const router = useRouter();
  const loginLink = useLoginRedirectHref();
  const hydrated = useHydrated();
  const token = useSessionToken();
  useLoginWhenSessionLost(hydrated, token);
  const mine = useFetch<MyLegalAcceptances>(token ? "/customers/me/legal-acceptances" : null, true);
  const [terms, setTerms] = useState(false);
  const [privacy, setPrivacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);

  async function accept() {
    if (!mine.data) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/customers/me/legal-acceptances", {
        method: "POST",
        // only the PUBLISHED documents (a null one is not shown or sent)
        body: {
          ...(mine.data.terms ? { accept_terms: terms, terms_version: mine.data.terms.current_version } : {}),
          ...(mine.data.privacy ? { accept_privacy: privacy, privacy_version: mine.data.privacy.current_version } : {}),
        },
      });
      setAccepted(true);
      window.dispatchEvent(new Event("finalpro:legal-accepted"));
      const next = safeNextPath(new URLSearchParams(window.location.search).get("next"));
      if (next) router.push(next);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "LEGAL_VERSION_CHANGED" ? boxes.changed : w.failed);
    } finally {
      setBusy(false);
    }
  }

  if (!hydrated) return <div className="page-shell"><div className="skeleton" style={{ height: 96, width: "100%", maxWidth: 480 }} /></div>;
  if (!token) return <div className="page-shell"><EmptyState title={w.login} actionHref={loginLink} actionLabel={w.login_action} /></div>;

  const done = accepted || mine.data?.required === false;
  return (
    <div className="page-shell">
      <div className="card" data-testid="legal-consent">
        <div className="brand">{w.title}</div>
        {error && <ErrorBanner message={error} />}
        {done ? (
          <>
            <div className="notice-banner" role="status" data-testid="legal-consent-done">{w.done}</div>
            <p><Link href="/cart">{w.back}</Link></p>
          </>
        ) : mine.data ? (
          <>
            <p className="muted">{w.lead}</p>
            <div className="legal-consents">
              {mine.data.terms && (
                <label className="legal-consent">
                  <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} data-testid="consent-terms" />
                  <span>
                    {boxes.terms} - {w.version} {mine.data.terms.current_version} (<Link href={mine.data.terms.url} target="_blank">{boxes.read}</Link>)
                  </span>
                </label>
              )}
              {mine.data.privacy && (
                <label className="legal-consent">
                  <input type="checkbox" checked={privacy} onChange={(e) => setPrivacy(e.target.checked)} data-testid="consent-privacy" />
                  <span>
                    {boxes.privacy} - {w.version} {mine.data.privacy.current_version} (<Link href={mine.data.privacy.url} target="_blank">{boxes.read}</Link>)
                  </span>
                </label>
              )}
            </div>
            <button className="button button-block" disabled={busy || (!!mine.data.terms && !terms) || (!!mine.data.privacy && !privacy)} onClick={() => void accept()} data-testid="consent-submit">
              {busy ? w.busy : w.submit}
            </button>
          </>
        ) : (
          <div className="skeleton" style={{ height: 96 }} />
        )}
      </div>
    </div>
  );
}
