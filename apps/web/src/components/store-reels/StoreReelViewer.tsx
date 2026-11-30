"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import SafeImage from "@/components/SafeImage";
import { pickText } from "@/lib/localized";
import { fmt, priceRangeLabel } from "@/lib/shopText";
import { useLang, useT } from "@/lib/useLang";
import type { MediaProduct } from "@/lib/storeMedia";
import "@/lib/storeMediaText";
import "./storeReels.css";

export interface ViewerReel {
  id: string;
  /** Public file URL; null when `resolveSrc` gives it (the owner's draft). */
  src: string | null;
  poster: string | null;
  width: number;
  height: number;
  products: MediaProduct[];
}

/** Seconds of real playing before a view counts (owner decision 2026-11-26). */
const VIEW_AFTER_MS = 2000;

/**
 * «ريلز المتجر»: one store's reels, one at a time, in a vertical frame in the
 * middle of the screen over a blurred backdrop. Up / down (buttons, arrow
 * keys, wheel, swipe) moves through them in the order given - newest first.
 * The products of the reel are listed beside it (under it on a phone), each
 * opening its page. Plays muted (sound is the viewer's choice), loops.
 */
export default function StoreReelViewer({
  reels,
  startIndex,
  slug,
  onClose,
  onViewed,
  resolveSrc,
  resolvePoster,
  extra,
}: {
  reels: ViewerReel[];
  startIndex: number;
  slug: string;
  onClose: () => void;
  /** Called once per reel per opening, after 2 s of playing. */
  onViewed?: (reel: ViewerReel) => void;
  resolveSrc?: (reel: ViewerReel) => Promise<string>;
  resolvePoster?: (reel: ViewerReel) => Promise<string | null>;
  /** Under the products: reactions / report (shopper) or totals (owner). */
  extra?: (reel: ViewerReel) => ReactNode;
}) {
  const t = useT();
  const lang = useLang();
  const [index, setIndex] = useState(() => Math.min(Math.max(startIndex, 0), Math.max(reels.length - 1, 0)));
  const [srcs, setSrcs] = useState<Record<string, string>>({});
  const [posters, setPosters] = useState<Record<string, string | null>>({});
  const [muted, setMuted] = useState(true);
  const [failedId, setFailedId] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const played = useRef<{ id: string; ms: number; last: number | null; sent: Set<string> }>({ id: "", ms: 0, last: null, sent: new Set() });
  const wheelLock = useRef(0);
  const touchY = useRef<number | null>(null);
  const reel = reels[index];

  const go = (delta: number) => {
    setIndex((i) => {
      const next = i + delta;
      return next < 0 || next >= reels.length ? i : next;
    });
  };

  // Focus into the viewer, Esc closes, arrows move; the page behind does not
  // scroll; focus goes back to what opened it.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowDown") {
        e.preventDefault();
        go(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        go(-1);
      }
    };
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      before?.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose]);

  // The owner's own drafts are read through her session (object URLs).
  useEffect(() => {
    if (!reel) return;
    if (resolveSrc && !reel.src && srcs[reel.id] === undefined) {
      resolveSrc(reel)
        .then((u) => setSrcs((m) => ({ ...m, [reel.id]: u })))
        .catch(() => setFailedId(reel.id));
    }
    if (resolvePoster && !reel.poster && posters[reel.id] === undefined) {
      resolvePoster(reel)
        .then((u) => setPosters((m) => ({ ...m, [reel.id]: u })))
        .catch(() => setPosters((m) => ({ ...m, [reel.id]: null })));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reel?.id]);

  // Object URLs made here are released when the viewer closes.
  const made = useRef<string[]>([]);
  useEffect(() => {
    made.current = [...Object.values(srcs), ...Object.values(posters).filter((p): p is string => !!p)];
  }, [srcs, posters]);
  useEffect(() => () => made.current.forEach((u) => u.startsWith("blob:") && URL.revokeObjectURL(u)), []);

  if (!reel) return null;
  const src = reel.src ?? srcs[reel.id] ?? null;
  const poster = reel.poster ?? posters[reel.id] ?? null;
  const failed = failedId === reel.id;

  function onTime() {
    const v = videoRef.current;
    if (!v || !onViewed) return;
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
      onViewed(reel);
    }
  }

  const ratio = reel.width > 0 && reel.height > 0 ? reel.width / reel.height : 9 / 16;

  return createPortal(
    <div
      className="srl-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={fmt(t("srl.viewer"), { n: index + 1, total: reels.length })}
      data-testid="reel-viewer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onWheel={(e) => {
        const now = Date.now();
        if (Math.abs(e.deltaY) < 30 || now - wheelLock.current < 700) return;
        wheelLock.current = now;
        go(e.deltaY > 0 ? 1 : -1);
      }}
      onTouchStart={(e) => {
        touchY.current = e.touches[0]?.clientY ?? null;
      }}
      onTouchEnd={(e) => {
        const start = touchY.current;
        const end = e.changedTouches[0]?.clientY;
        touchY.current = null;
        if (start === null || end === undefined || Math.abs(end - start) < 60) return;
        go(end < start ? 1 : -1);
      }}
    >
      <div className="srl-backdrop" aria-hidden="true" style={poster ? { backgroundImage: `url("${poster}")` } : undefined} />
      <button ref={closeRef} type="button" className="srl-close" onClick={onClose} aria-label={t("srl.close")}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
      </button>
      <div className="srl-stage">
        <div className="srl-frame" style={{ aspectRatio: String(ratio) }}>
          {src && !failed ? (
            <video
              key={reel.id}
              ref={videoRef}
              className="srl-video"
              src={src}
              poster={poster ?? undefined}
              autoPlay
              loop
              muted={muted}
              playsInline
              preload="auto"
              onTimeUpdate={onTime}
              onError={() => setFailedId(reel.id)}
              onClick={(e) => {
                const v = e.currentTarget;
                if (v.paused) void v.play();
                else v.pause();
              }}
              data-testid="reel-video"
            />
          ) : (
            <div className="srl-frame-msg">{failed ? t("srl.play_error") : t("srl.loading")}</div>
          )}
          <button type="button" className="srl-sound" onClick={() => setMuted((m) => !m)} aria-pressed={!muted} aria-label={muted ? t("srl.sound_on") : t("srl.sound_off")}>
            {muted ? (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" /><path d="M17 9l4 6M21 9l-4 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" /><path d="M16.5 8.5a5 5 0 010 7M19 6a8.5 8.5 0 010 12" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
            )}
          </button>
        </div>
        <div className="srl-nav">
          <button type="button" onClick={() => go(-1)} disabled={index === 0} aria-label={t("srl.prev")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 12l5-5 5 5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
          </button>
          <span className="srl-count" aria-live="polite" dir="ltr">{index + 1} / {reels.length}</span>
          <button type="button" onClick={() => go(1)} disabled={index === reels.length - 1} aria-label={t("srl.next")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 8l5 5 5-5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" /></svg>
          </button>
        </div>
        <aside className="srl-side" aria-label={t("srl.products_title")}>
          <h2 className="srl-side-title">{t("srl.products_title")}</h2>
          <ul className="srl-products">
            {reel.products.map((p) => {
              const title = pickText(lang, p.title_en, p.title_ar);
              const notPublic = p.status !== undefined && p.status !== "ACTIVE";
              const body = (
                <>
                  <span className="srl-product-img">
                    {p.image_url ? <SafeImage src={p.image_url} alt="" loading="lazy" /> : null}
                  </span>
                  <span className="srl-product-text">
                    <span className="srl-product-name">{title}</span>
                    {notPublic ? (
                      <small className="srl-product-note">{t("srl.not_public")}</small>
                    ) : p.availability === "sold_out" ? (
                      <small className="srl-product-note">{t("srl.sold_out")}</small>
                    ) : p.min_price ? (
                      <small className="srl-product-price" dir="ltr">{priceRangeLabel(lang, p.min_price, p.max_price)}</small>
                    ) : null}
                  </span>
                </>
              );
              return (
                <li key={p.id}>
                  {notPublic ? (
                    <span className="srl-product is-off">{body}</span>
                  ) : (
                    <Link className="srl-product" href={`/store/${slug}/products/${p.id}`} onClick={onClose} data-testid="reel-product">
                      {body}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
          {extra?.(reel)}
        </aside>
      </div>
    </div>,
    document.body,
  );
}
