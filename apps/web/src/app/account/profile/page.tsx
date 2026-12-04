"use client";

import Link from "next/link";
import { useState } from "react";
import { ErrorBanner, EmptyState } from "@/components/States";
import { ApiError, apiFetch, newIdempotencyKey } from "@/lib/api";
import { useFetch } from "@/lib/useFetch";
import { useLang } from "@/lib/useLang";
import { useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

const WORDS = {
  ar: {
    title: "الاسم الظاهر",
    lead: "الاسم الذي يظهر على تقييماتك عندما تختارين إظهار اسمك (الاسم الأول وأول حرف من الثاني، مثل «سارة م.»).",
    label: "الاسم الظاهر",
    hint: "من 2 إلى 50 حرفاً.",
    save: "حفظ",
    busy: "جارٍ الحفظ...",
    saved: "تم حفظ الاسم.",
    invalid: "الاسم من 2 إلى 50 حرفاً.",
    failed: "تعذّر حفظ الاسم - حاولي مرة أخرى.",
    login: "سجّلي الدخول لتعديل اسمك",
    login_action: "تسجيل الدخول",
    back: "رجوع إلى الإعدادات",
  },
  en: {
    title: "Display name",
    lead: "The name shown on your reviews when you choose to show it (first name and the next name's initial, e.g. «Sara M.»).",
    label: "Display name",
    hint: "2 to 50 characters.",
    save: "Save",
    busy: "Saving...",
    saved: "Name saved.",
    invalid: "The name must be 2 to 50 characters.",
    failed: "Couldn't save the name - try again.",
    login: "Sign in to edit your name",
    login_action: "Sign in",
    back: "Back to settings",
  },
} as const;

/** The same rule as the server (2-50 after trimming and joining spaces). */
const tidy = (v: string) => v.trim().replace(/\s+/g, " ");

/**
 * «الملف الشخصي» (2026-12-04): her own display name only (PATCH
 * /customers/me - no id, so no other account). The server decides; a
 * workspace tab is refused there (SHOPPING_REQUIRED).
 */
export default function ProfileNamePage() {
  const w = WORDS[useLang() === "en" ? "en" : "ar"];
  const loginLink = useLoginRedirectHref();
  const hydrated = useHydrated();
  const token = useSessionToken();
  useLoginWhenSessionLost(hydrated, token);
  const me = useFetch<{ display_name: string | null }>(token ? "/customers/me" : null, true);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const value = draft ?? me.data?.display_name ?? "";

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(false);
    const name = tidy(value);
    if (name.length < 2 || name.length > 50) return setError(w.invalid);
    setBusy(true);
    try {
      await apiFetch("/customers/me", { method: "PATCH", body: { display_name: name }, idempotencyKey: newIdempotencyKey("display-name") });
      setDraft(name);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 400 ? w.invalid : w.failed);
    } finally {
      setBusy(false);
    }
  }

  if (!hydrated) return <div className="page-shell"><div className="skeleton" style={{ height: 96, width: "100%", maxWidth: 480 }} /></div>;
  if (!token) return <div className="page-shell"><EmptyState title={w.login} actionHref={loginLink} actionLabel={w.login_action} /></div>;

  return (
    <div className="page-shell">
      <form className="card" onSubmit={(e) => void save(e)} data-testid="profile-name">
        <div className="brand">{w.title}</div>
        <p className="muted">{w.lead}</p>
        {error && <ErrorBanner message={error} />}
        {saved && <div className="notice-banner" role="status">{w.saved}</div>}
        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {w.label}
          <input value={value} onChange={(e) => { setDraft(e.target.value); setSaved(false); }} maxLength={80} dir="auto" data-testid="profile-name-input" />
          <span className="muted">{w.hint}</span>
        </label>
        <button className="button button-block" type="submit" disabled={busy || !me.data} style={{ marginTop: 12 }} data-testid="profile-name-save">
          {busy ? w.busy : w.save}
        </button>
        <p className="muted" style={{ textAlign: "center", marginBottom: 0 }}>
          <Link href="/profile?view=settings">{w.back}</Link>
        </p>
      </form>
    </div>
  );
}
