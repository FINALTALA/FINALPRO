"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import SafeImage from "@/components/SafeImage";
import SaveButton from "@/components/saves/SaveButton";
import ReactionBar from "@/components/store-stories/ReactionBar";
import { homeReelHref } from "@/lib/saves";
import { pickText } from "@/lib/localized";
import { availabilityLabel, priceRangeLabel } from "@/lib/shopText";
import { recordReelView, type DiscoveryReel } from "@/lib/storeMedia";
import { useLang, useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./discoveryReels.css";

const VIEW_AFTER_MS = 2000;

/**
 * «ريلز المتجر» beside the home discovery grid (2026-11-26): one vertical
 * reel with its store, its products (name, price, availability) and
 * «عرض المنتج». ▼ another one, ▲ back (useReelDeck). Plays muted and loops;
 * a view counts after 2 s of playing (no name kept).
 * «الحفظ وأحببته»: under the reel, ❤️ «أحببته» (the reactions - her interest
 * only) and 🔖 «حفظ» (watch it again later) - the store viewer's own two
 * actions and API; a visitor signs in and comes back to the HOME page on THIS
 * reel (/?reel=<id>).
 */
export default function DiscoveryReelPanel({
  reel,
  canPrev,
  canNext,
  onPrev,
  onNext,
}: {
  reel: DiscoveryReel;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const [muted, setMuted] = useState(true);
  const [failedId, setFailedId] = useState<string | null>(null);
  const played = useRef<{ id: string; ms: number; last: number | null; sent: Set<string> }>({ id: "", ms: 0, last: null, sent: new Set() });

  function onTime(v: HTMLVideoElement) {
    const p = played.current;
    if (p.id !== reel.id) {
      p.id = reel.id;
      p.ms = 0;
      p.last = null;
    }
    const now = v.currentTime * 1000;
    if (p.last !== null && now > p.last && now - p.last < 1000) p.ms += now - p.last;
    p.last = now;
    if (p.ms >= VIEW_AFTER_MS && !p.sent.has(reel.id)) {
      p.sent.add(reel.id);
      void recordReelView(reel.store.slug, reel.id);
    }
  }

  return (
    <div className="drl-card" data-testid="home-reel">
      <div className="drl-frame">
        {failedId === reel.id ? (
          <p className="drl-msg">{t("srl.play_error")}</p>
        ) : (
          <video
            key={reel.id}
            className="drl-video"
            src={reel.video_url}
            poster={reel.poster_url ?? undefined}
            autoPlay
            loop
            muted={muted}
            playsInline
            preload="metadata"
            onTimeUpdate={(e) => onTime(e.currentTarget)}
            onError={() => setFailedId(reel.id)}
            onClick={(e) => {
              const v = e.currentTarget;
              if (v.paused) void v.play();
              else v.pause();
            }}
          />
        )}
        <Link className="drl-store" href={`/store/${reel.store.slug}`}>
          <span className="drl-store-logo" aria-hidden="true">
            {reel.store.logo_url ? <SafeImage src={reel.store.logo_url} alt="" /> : reel.store.name.slice(0, 1)}
          </span>
          <span className="drl-store-name">{reel.store.name}</span>
        </Link>
        <button type="button" className="drl-round drl-sound" onClick={() => setMuted((m) => !m)} aria-pressed={!muted} aria-label={muted ? t("srl.sound_on") : t("srl.sound_off")}>
          {muted ? (
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" /><path d="M17 9l4 6M21 9l-4 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          ) : (
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" /><path d="M16.5 8.5a5 5 0 010 7" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
          )}
        </button>
        <div className="drl-nav">
          <button type="button" className="drl-round" onClick={onPrev} disabled={!canPrev} aria-label={t("drl.prev")} data-testid="home-reel-prev">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 12l5-5 5 5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
          </button>
          <button type="button" className="drl-round" onClick={onNext} disabled={!canNext} aria-label={t("drl.next")} data-testid="home-reel-next">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 8l5 5 5-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
          </button>
        </div>
      </div>
      <div className="drl-actions" key={reel.id}>
        <ReactionBar kind="reel" id={reel.id} signInNext={homeReelHref(reel.id)} />
        <SaveButton kind="reel" id={reel.id} signInNext={homeReelHref(reel.id)} variant="reel" />
      </div>
      <ul className="drl-products" aria-label={t("srl.products_title")}>
        {reel.products.map((p) => {
          const title = pickText(lang, p.title_en, p.title_ar);
          return (
            <li key={p.id} className="drl-product">
              <span className="drl-product-img">{p.image_url ? <SafeImage src={p.image_url} alt="" loading="lazy" /> : null}</span>
              <span className="drl-product-text">
                <span className="drl-product-name">{title}</span>
                <span className="drl-product-meta">
                  {p.min_price && <b dir="ltr">{priceRangeLabel(lang, p.min_price, p.max_price)}</b>}
                  <small>{p.availability === "sold_out" ? t("srl.sold_out") : availabilityLabel(lang, p.availability ?? "available")}</small>
                </span>
              </span>
              <Link className="drl-product-link" href={`/store/${reel.store.slug}/products/${p.id}`} aria-label={`${t("drl.view_product")}: ${title}`}>
                {t("drl.view_product")}
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
