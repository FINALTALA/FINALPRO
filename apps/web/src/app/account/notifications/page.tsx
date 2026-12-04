"use client";

import Link from "next/link";
import { useState } from "react";
import { ErrorBanner, EmptyState } from "@/components/States";
import { apiFetch } from "@/lib/api";
import { useFetch } from "@/lib/useFetch";
import { useLang } from "@/lib/useLang";
import { useLoginRedirectHref, useLoginWhenSessionLost } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

type AlertType = "PRICE_DROP" | "BACK_IN_STOCK" | "NEW_OFFER" | "FOLLOWED_NEW_PRODUCT" | "FOLLOWED_DISCOUNT";
interface Preference {
  alert_type: AlertType;
  group: "saved" | "followed";
  enabled: boolean;
}

const WORDS = {
  ar: {
    title: "تفضيلات الإشعارات",
    lead: "اختاري التنبيهات التي تصلك. يسري التغيير على الإشعارات القادمة فقط، ولا يحذف ما وصلك.",
    saved: "المنتجات المحفوظة",
    followed: "المتاجر التي تتابعينها",
    always_title: "تصلك دائماً",
    always: "إشعارات الطلبات والاستلام والإرجاعات والدفع، وأمان الحساب (كلمة المرور، الخروج من الأجهزة، إغلاق الحساب)، وطلبات «أعلميني عند التوفر» التي طلبتِها بنفسك - هذه ضرورية ولا يمكن إيقافها.",
    failed: "تعذّر حفظ التفضيل - حاولي مرة أخرى.",
    login: "سجّلي الدخول لإدارة إشعاراتك",
    login_action: "تسجيل الدخول",
    back: "رجوع إلى الإعدادات",
    PRICE_DROP: "انخفاض السعر",
    BACK_IN_STOCK: "عودة التوفر",
    NEW_OFFER: "عرض جديد لمنتج محفوظ",
    FOLLOWED_NEW_PRODUCT: "منتج جديد",
    FOLLOWED_DISCOUNT: "خصم جديد",
  },
  en: {
    title: "Notification preferences",
    lead: "Choose the alerts you get. A change applies to future notifications only; nothing you already received is removed.",
    saved: "Saved products",
    followed: "Stores you follow",
    always_title: "Always sent",
    always: "Notifications about your orders, pickup, returns and payment, account security (password, signing out devices, closing the account), and the «tell me when it's back» requests you made yourself - these are necessary and can't be turned off.",
    failed: "Couldn't save the preference - try again.",
    login: "Sign in to manage your notifications",
    login_action: "Sign in",
    back: "Back to settings",
    PRICE_DROP: "Price drop",
    BACK_IN_STOCK: "Back in stock",
    NEW_OFFER: "A new offer on a saved product",
    FOLLOWED_NEW_PRODUCT: "New product",
    FOLLOWED_DISCOUNT: "New discount",
  },
} as const;

/**
 * «إدارة إشعارات المتسوقة» (2026-12-04): her switchable alerts (the server
 * owns the list: saved-product and followed-store alerts) - every other
 * kind has no switch. Her own account only (no id in the path).
 */
export default function NotificationPreferencesPage() {
  const w = WORDS[useLang() === "en" ? "en" : "ar"];
  const loginLink = useLoginRedirectHref();
  const hydrated = useHydrated();
  const token = useSessionToken();
  useLoginWhenSessionLost(hydrated, token);
  const prefs = useFetch<Preference[]>(token ? "/customers/me/notification-preferences" : null, true);
  const [overrides, setOverrides] = useState<Partial<Record<AlertType, boolean>>>({});
  const [saving, setSaving] = useState<AlertType | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(p: Preference) {
    const next = !(overrides[p.alert_type] ?? p.enabled);
    setOverrides((o) => ({ ...o, [p.alert_type]: next }));
    setSaving(p.alert_type);
    setError(null);
    try {
      await apiFetch("/customers/me/notification-preferences", { method: "PATCH", body: { alert_type: p.alert_type, enabled: next } });
    } catch {
      setOverrides((o) => ({ ...o, [p.alert_type]: !next }));
      setError(w.failed);
    } finally {
      setSaving(null);
    }
  }

  if (!hydrated) return <div className="page-shell"><div className="skeleton" style={{ height: 96, width: "100%", maxWidth: 480 }} /></div>;
  if (!token) return <div className="page-shell"><EmptyState title={w.login} actionHref={loginLink} actionLabel={w.login_action} /></div>;

  const group = (g: "saved" | "followed") => (prefs.data ?? []).filter((p) => p.group === g);
  return (
    <div className="page-shell">
      <div className="card" data-testid="notification-preferences">
        <div className="brand">{w.title}</div>
        <p className="muted">{w.lead}</p>
        {error && <ErrorBanner message={error} />}
        {(["saved", "followed"] as const).map((g) => (
          <fieldset key={g} style={{ border: 0, padding: 0, margin: "14px 0" }}>
            <legend style={{ fontWeight: 700 }}>{w[g]}</legend>
            {group(g).map((p) => (
              <label key={p.alert_type} style={{ display: "flex", gap: 10, alignItems: "center", padding: "6px 0" }}>
                <input type="checkbox" role="switch" checked={overrides[p.alert_type] ?? p.enabled} disabled={saving === p.alert_type} onChange={() => void toggle(p)} data-testid={`pref-${p.alert_type}`} />
                {w[p.alert_type]}
              </label>
            ))}
          </fieldset>
        ))}
        <div className="notice-banner" role="note">
          <strong>{w.always_title}</strong>
          <p style={{ margin: "4px 0 0" }}>{w.always}</p>
        </div>
        <p className="muted" style={{ textAlign: "center", marginBottom: 0 }}>
          <Link href="/profile?view=settings">{w.back}</Link>
        </p>
      </div>
    </div>
  );
}
