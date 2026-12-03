"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { EmptyState, ErrorBanner, SkeletonGrid } from "@/components/States";
import { BellIcon, BookmarkIcon } from "@/components/Icons";
import SafeImage from "@/components/SafeImage";
import { ApiError, apiFetch } from "@/lib/api";
import { clearSession } from "@/lib/session";
import { useFetch } from "@/lib/useFetch";
import { useHydrated, useSessionToken } from "@/lib/useSession";
import { registerTranslations, translate } from "@/lib/i18n";
import { useLang } from "@/lib/useLang";
import { apiErrorMessage } from "@/lib/apiErrors";
import { pickText } from "@/lib/localized";
import { loginRedirectHref } from "@/lib/loginRedirect";
import { fmt, priceRangeLabel } from "@/lib/shopText";
import { reelHref, setReelSaved, unsaveProduct, type SavedProductDto, type SavedReelDto } from "@/lib/saves";
import "@/components/saves/saves.css";

// The alert settings' own words (the alerts of saved products - unchanged behaviour).
registerTranslations({
  ar: {
    "favp.alert.PRICE_DROP": "انخفاض السعر",
    "favp.alert.BACK_IN_STOCK": "عودة المخزون",
    "favp.alert.NEW_OFFER": "عرض جديد لمنتج محفوظ",
    "favp.alerts_hint": "اختاري التنبيهات التي ترغبين باستلامها عن منتجاتك المحفوظة.",
    "favp.close": "إغلاق",
  },
  en: {
    "favp.alert.PRICE_DROP": "Price drop",
    "favp.alert.BACK_IN_STOCK": "Back in stock",
    "favp.alert.NEW_OFFER": "New offer for a saved product",
    "favp.alerts_hint": "Choose the alerts you'd like to receive about your saved products.",
    "favp.close": "Close",
  },
});

type AlertType = "PRICE_DROP" | "BACK_IN_STOCK" | "NEW_OFFER";
interface PreferenceDto {
  alert_type: AlertType;
  enabled: boolean;
}
const ALERT_TYPES: AlertType[] = ["PRICE_DROP", "BACK_IN_STOCK", "NEW_OFFER"];
type Tab = "products" | "reels";

/**
 * «الحفظ وأحببته» (2026-11-30): «المحفوظات» (was «المفضلة» / «أحببته») -
 * two tabs: the saved products (saved from their product pages; the older
 * favourites are shown here as saved, nothing lost) and the saved reels.
 * Every item can be unsaved here. A sold-out product stays, «نفدت الكمية»,
 * leading to its page (the restock alert is there). A saved reel that is not
 * public any more is not shown - only how many are unavailable now.
 * Private to the shopper (every read is her own session's).
 */
export default function FavoritesPage({ embedded = false }: { embedded?: boolean }) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const router = useRouter();
  const hydrated = useHydrated();
  const token = useSessionToken();
  const [tab, setTab] = useState<Tab>("products");
  const products = useFetch<{ items: SavedProductDto[] }>(token ? "/customers/me/saved-products" : null, true);
  const reels = useFetch<{ items: SavedReelDto[]; unavailable_count: number }>(token ? "/customers/me/saved-reels" : null, true);
  const preferences = useFetch<PreferenceDto[]>(token ? "/customers/me/notification-preferences" : null, true);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [removeError, setRemoveError] = useState<unknown>(null);
  const [overrides, setOverrides] = useState<Partial<Record<AlertType, boolean>>>({});
  const [savingAlert, setSavingAlert] = useState<AlertType | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);

  useEffect(() => {
    if (products.status === 401 || reels.status === 401 || preferences.status === 401) {
      clearSession();
      router.replace(loginRedirectHref());
    }
  }, [products.status, reels.status, preferences.status, router]);

  useEffect(() => {
    if (hydrated && !token) router.replace(loginRedirectHref());
  }, [hydrated, token, router]);

  useEffect(() => {
    if (!preferencesOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreferencesOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [preferencesOpen]);

  if (!hydrated || !token) {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 96, width: "100%", maxWidth: 1240 }} />
      </div>
    );
  }

  const localPrefs: Record<AlertType, boolean> | null = preferences.data
    ? (() => {
        const next: Record<AlertType, boolean> = { PRICE_DROP: true, BACK_IN_STOCK: true, NEW_OFFER: true };
        for (const p of preferences.data!) next[p.alert_type] = p.enabled;
        return { ...next, ...overrides };
      })()
    : null;
  const productItems = (products.data?.items ?? []).filter((p) => !removed.has(p.save_id));
  const reelItems = (reels.data?.items ?? []).filter((r) => !removed.has(r.save_id));

  async function remove(saveId: string, run: () => Promise<unknown>) {
    setRemoved((prev) => new Set(prev).add(saveId));
    setRemoveError(null);
    try {
      await run();
    } catch (err) {
      setRemoved((prev) => {
        const next = new Set(prev);
        next.delete(saveId);
        return next;
      });
      setRemoveError(err);
    }
  }

  async function toggleAlert(alertType: AlertType) {
    if (!localPrefs) return;
    const next = !localPrefs[alertType];
    setOverrides((prev) => ({ ...prev, [alertType]: next }));
    setSavingAlert(alertType);
    try {
      await apiFetch("/customers/me/notification-preferences", { method: "PATCH", body: { alert_type: alertType, enabled: next } });
    } catch (err) {
      setOverrides((prev) => ({ ...prev, [alertType]: !next }));
      if (!(err instanceof ApiError)) throw err;
    } finally {
      setSavingAlert(null);
    }
  }

  function productItem(p: SavedProductDto) {
    const name = pickText(lang, p.name_en, p.name_ar);
    const soldOut = p.availability === "sold_out";
    return (
      <article key={p.save_id} className={`saved-item${soldOut ? " is-sold-out" : ""}`} data-testid="saved-product">
        <Link href={p.href} className="saved-item-media" aria-label={name}>
          {p.image_url ? <SafeImage src={p.image_url} alt={name} loading="lazy" /> : <span className="product-card-noimage">{t("shop.no_image")}</span>}
          {soldOut && <span className="saved-item-badge">{t("saves.sold_out")}</span>}
        </Link>
        <button type="button" className="saved-item-remove" aria-label={`${t("saves.remove")}: ${name}`} title={t("saves.remove")}
          onClick={() => void remove(p.save_id, () => unsaveProduct(p.save_id))} data-testid="saved-product-remove">
          <BookmarkIcon />
        </button>
        <Link href={p.href} className="saved-item-name">{name}</Link>
        <div className="saved-item-meta">
          {soldOut ? <span title={t("saves.sold_out_hint")}>{t("saves.sold_out_hint")}</span>
            : p.min_price ? <b>{priceRangeLabel(lang, p.min_price, p.max_price)}</b> : <span />}
          <span>{p.store_count > 1 ? fmt(t("saves.in_n_stores"), { n: p.store_count }) : p.vendor_name}</span>
        </div>
      </article>
    );
  }

  function reelItem(r: SavedReelDto) {
    const href = reelHref(r.vendor_slug, r.reel_id);
    const label = fmt(t("saves.reel_of"), { store: r.vendor_name });
    return (
      <article key={r.save_id} className="saved-item" data-testid="saved-reel">
        <Link href={href} className="saved-item-media is-reel" aria-label={`${t("saves.watch")} - ${label}`}>
          {r.poster_url && <SafeImage src={r.poster_url} alt="" loading="lazy" />}
          <span className="saved-item-play" aria-hidden="true">▶</span>
        </Link>
        <button type="button" className="saved-item-remove" aria-label={`${t("saves.remove")}: ${label}`} title={t("saves.remove")}
          onClick={() => void remove(r.save_id, () => setReelSaved(r.reel_id, false))} data-testid="saved-reel-remove">
          <BookmarkIcon />
        </button>
        <Link href={href} className="saved-item-name">{label}</Link>
      </article>
    );
  }

  const shownError = tab === "products" ? products : reels;
  return (
    <div className={`favorites-page page-shell${embedded ? " favorites-page-embedded" : ""}`}>
      <div className="wide-shell">
        <div className={`favorites-page-heading${embedded ? " favorites-page-embedded-heading" : ""}`}>
          {!embedded && <div>
            <h1 className="page-title">{t("saves.title")}</h1>
            <p className="page-subtitle">{t("saves.subtitle")}</p>
          </div>}
          <button type="button" className="favorites-alerts-button" onClick={() => setPreferencesOpen(true)}
            aria-haspopup="dialog" aria-label={t("saves.alerts")} title={t("saves.alerts")}>
            {embedded ? <BellIcon /> : t("saves.alerts")}
          </button>
        </div>

        <div className="saves-tabs" role="tablist" aria-label={t("saves.title")}>
          {(["products", "reels"] as const).map((k) => (
            <button key={k} type="button" role="tab" id={`saves-tab-${k}`} aria-controls={`saves-panel-${k}`} aria-selected={tab === k}
              className="saves-tab" onClick={() => setTab(k)} data-testid={`saves-tab-${k}`}>
              {t(`saves.tab.${k}`)} <small>{k === "products" ? productItems.length : reelItems.length}</small>
            </button>
          ))}
        </div>

        {shownError.error && shownError.status !== 401 && <ErrorBanner message={apiErrorMessage(shownError.apiError, lang)} />}
        {removeError ? <ErrorBanner message={apiErrorMessage(removeError, lang)} /> : null}

        <section id={`saves-panel-${tab}`} role="tabpanel" aria-labelledby={`saves-tab-${tab}`}>
          {tab === "products" ? (
            products.loading ? <SkeletonGrid count={4} />
              : productItems.length === 0 ? (
                <EmptyState title={t("saves.empty_products")} message={t("saves.empty_products_hint")} actionHref="/discovery" actionLabel={t("saves.discover")} />
              ) : <div className="saves-grid">{productItems.map(productItem)}</div>
          ) : (
            <>
              {(reels.data?.unavailable_count ?? 0) > 0 && (
                <p className="saves-note" role="status">{fmt(t("saves.unavailable_reels"), { n: reels.data!.unavailable_count })}</p>
              )}
              {reels.loading ? <SkeletonGrid count={4} />
                : reelItems.length === 0 ? <EmptyState title={t("saves.empty_reels")} message={t("saves.empty_reels_hint")} />
                  : <div className="saves-grid">{reelItems.map(reelItem)}</div>}
            </>
          )}
        </section>

        <div style={{ marginTop: 20 }}>
          <Link href="/compare/sets" className="button-link">{t("saves.sets")}</Link>
        </div>
      </div>

      {preferencesOpen && (
        <div className="favorites-alerts-overlay" role="presentation" onMouseDown={() => setPreferencesOpen(false)}>
          <section className="favorites-alerts-dialog" role="dialog" aria-modal="true" aria-labelledby="favorites-alerts-title"
            onMouseDown={(event) => event.stopPropagation()}>
            <div className="favorites-alerts-dialog-heading">
              <div>
                <h2 id="favorites-alerts-title">{t("saves.alerts")}</h2>
                <p>{t("favp.alerts_hint")}</p>
              </div>
              <button type="button" onClick={() => setPreferencesOpen(false)} aria-label={t("favp.close")}>×</button>
            </div>
            {localPrefs ? (
              <div className="favorites-alert-options">
                {ALERT_TYPES.map((alertType) => (
                  <label key={alertType}>
                    <input type="checkbox" checked={localPrefs[alertType]} disabled={savingAlert === alertType} onChange={() => toggleAlert(alertType)} />
                    <span>{t(`favp.alert.${alertType}`)}</span>
                  </label>
                ))}
              </div>
            ) : <div className="skeleton" style={{ height: 106 }} />}
          </section>
        </div>
      )}
    </div>
  );
}
