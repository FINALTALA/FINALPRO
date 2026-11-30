"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import SafeImage from "@/components/SafeImage";
import { pickText } from "@/lib/localized";
import { fmt, priceRangeLabel } from "@/lib/shopText";
import type { PublicStory } from "@/lib/storeMedia";
import { useLang, useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./storeStories.css";

const IMAGE_MS = 5000;
const VIDEO_VIEW_AFTER_MS = 2000;

export interface StoryControls {
  pause: (on: boolean) => void;
}

/**
 * «قصص المتجر»: the store's active stories, oldest first, one at a time with
 * progress bars. An image stays 5 s, a video its own length; then the next
 * one, and the viewer closes after the last. A view counts when an image is
 * opened, a video after 2 s of playing (onViewed, once per story).
 */
export default function StoryViewer({
  stories,
  startIndex = 0,
  slug,
  storeName,
  logoUrl,
  onClose,
  onViewed,
  extra,
}: {
  stories: PublicStory[];
  startIndex?: number;
  slug: string;
  storeName: string;
  logoUrl: string | null;
  onClose: () => void;
  onViewed?: (story: PublicStory) => void;
  extra?: (story: PublicStory, controls: StoryControls) => ReactNode;
}) {
  const t = useT();
  const lang = useLang();
  const [index, setIndex] = useState(startIndex);
  const [progress, setProgress] = useState(0);
  const [userPaused, setUserPaused] = useState(false);
  const [held, setHeld] = useState(false);
  /** «قبل … س» is read against the moment the viewer opened. */
  const [openedAt] = useState(() => Date.now());
  const paused = userPaused || held;
  const closeRef = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sent = useRef(new Set<string>());
  const played = useRef<{ id: string; ms: number; last: number | null }>({ id: "", ms: 0, last: null });
  const story = stories[index];
  const rtl = lang === "ar";

  const indexRef = useRef(index);
  useEffect(() => {
    indexRef.current = index;
  }, [index]);
  const next = () => {
    const i = indexRef.current;
    if (i + 1 >= stories.length) {
      onClose();
      return;
    }
    indexRef.current = i + 1;
    setProgress(0);
    setIndex(i + 1);
  };
  const prev = () => {
    const i = Math.max(0, indexRef.current - 1);
    indexRef.current = i;
    setProgress(0);
    setIndex(i);
  };

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") (rtl ? next : prev)();
      else if (e.key === "ArrowRight") (rtl ? prev : next)();
      else if (e.key === " ") {
        e.preventDefault();
        setUserPaused((p) => !p);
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
  }, [onClose, rtl]);

  // An image: counted when shown; advances after 5 s (paused = frozen).
  useEffect(() => {
    if (!story || story.media_type !== "IMAGE") return;
    if (onViewed && !sent.current.has(story.id)) {
      sent.current.add(story.id);
      onViewed(story);
    }
    if (paused) return;
    const started = performance.now() - progress * IMAGE_MS;
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - started) / IMAGE_MS);
      setProgress(p);
      if (p >= 1) next();
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story?.id, paused]);

  // A video follows its own clock.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || story?.media_type !== "VIDEO") return;
    if (paused) v.pause();
    else void v.play().catch(() => null);
  }, [paused, story?.id, story?.media_type]);

  if (!story) return null;

  function onVideoTime() {
    const v = videoRef.current;
    if (!v) return;
    if (v.duration > 0) setProgress(v.currentTime / v.duration);
    const p = played.current;
    if (p.id !== story.id) {
      p.id = story.id;
      p.ms = 0;
      p.last = null;
    }
    const now = v.currentTime * 1000;
    if (p.last !== null && now > p.last && now - p.last < 1000) p.ms += now - p.last;
    p.last = now;
    if (onViewed && p.ms >= VIDEO_VIEW_AFTER_MS && !sent.current.has(story.id)) {
      sent.current.add(story.id);
      onViewed(story);
    }
  }

  const ago = Math.max(0, openedAt - new Date(story.published_at).getTime());
  const agoText = ago < 3_600_000 ? fmt(t("sst.ago_m"), { n: Math.max(1, Math.round(ago / 60_000)) }) : fmt(t("sst.ago_h"), { n: Math.round(ago / 3_600_000) });
  const product = story.product;

  return createPortal(
    <div
      className="sst-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={fmt(t("sst.viewer"), { n: index + 1, total: stories.length })}
      data-testid="story-viewer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sst-frame">
        <div className="sst-bars" aria-hidden="true">
          {stories.map((s, i) => (
            <span key={s.id} className="sst-bar">
              <span style={{ transform: `scaleX(${i < index ? 1 : i === index ? progress : 0})` }} />
            </span>
          ))}
        </div>
        <div className="sst-head">
          <span className="sst-head-logo">{logoUrl ? <SafeImage src={logoUrl} alt="" /> : storeName.slice(0, 1)}</span>
          <span className="sst-head-name">{storeName}</span>
          <small className="sst-head-ago">{agoText}</small>
          <button type="button" className="sst-icon" onClick={() => setUserPaused((p) => !p)} aria-pressed={userPaused} aria-label={userPaused ? t("sst.play") : t("sst.pause")}>
            {userPaused ? (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor" /></svg>
            )}
          </button>
          <button ref={closeRef} type="button" className="sst-icon" onClick={onClose} aria-label={t("srl.close")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="sst-media">
          {story.media_type === "IMAGE" ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={story.id} src={story.media_url} alt="" />
          ) : (
            <video
              key={story.id}
              ref={videoRef}
              src={story.media_url}
              poster={story.poster_url ?? undefined}
              autoPlay
              muted
              playsInline
              onTimeUpdate={onVideoTime}
              onEnded={next}
              onError={next}
            />
          )}
          <button type="button" className="sst-tap sst-tap-prev" onClick={prev} aria-label={t("sst.prev")} disabled={index === 0} />
          <button type="button" className="sst-tap sst-tap-next" onClick={next} aria-label={t("sst.next")} />
        </div>
        <div className="sst-foot">
          {product && (
            <Link className="sst-product" href={`/store/${slug}/products/${product.id}`} onClick={onClose} aria-label={`${t("sst.product")}: ${pickText(lang, product.title_en, product.title_ar)}`}>
              <span className="srl-product-img">{product.image_url ? <SafeImage src={product.image_url} alt="" /> : null}</span>
              <span className="srl-product-text">
                <span className="srl-product-name">{pickText(lang, product.title_en, product.title_ar)}</span>
                {product.availability === "sold_out" ? (
                  <small className="srl-product-note">{t("srl.sold_out")}</small>
                ) : product.min_price ? (
                  <small className="srl-product-price" dir="ltr">{priceRangeLabel(lang, product.min_price, product.max_price)}</small>
                ) : null}
              </span>
            </Link>
          )}
          {extra?.(story, { pause: setHeld })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
