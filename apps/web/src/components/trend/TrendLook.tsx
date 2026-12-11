"use client";

import { IBM_Plex_Sans_Arabic, Inter_Tight } from "next/font/google";
import Link from "next/link";
import ProductCard from "@/components/ProductCard";
import type { ComparisonCardDto } from "@/lib/types";
import TrendEditorialHead from "./TrendEditorialHead";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pickText, refOf, useManagedSection } from "@/lib/contentStudio";
import { useLang } from "@/lib/useLang";
// The /women stylesheet (all of it is scoped under .women-*), so the cards
// below are the women page's cards with the women page's styles.
import "@/app/women/women.css";
import "./trend-look.css";

// Same faces as the sections above (identical options share the font files).
const interTight = Inter_Tight({ subsets: ["latin"], weight: ["600", "900"], variable: "--tp-font-display" });
const plex = IBM_Plex_Sans_Arabic({ subsets: ["arabic"], weight: ["400", "500", "600", "700"], variable: "--ts-font-ar" });

// "Shop the look": the look's pieces in a grid of women's-page cards beside a
// sticky vertical film (REF/20261025-1449-36.6680092.mp4), opened by the
// page's editorial header (STREET EDIT). Mirrored for RTL: the film column
// sits on the right.
//
// The cards are the women page's ProductCard, filled with real Via
// products: the published TRENDING «Look of the Week» (Content Studio)
// names 1-8 store offers in the admin's order; the API keeps only the
// public ones (active, not held, live store with an active subscription,
// a real product photo), once each, with their real card (name, price,
// availability, photo), and each card opens that product in its store.
// Every card carries the one neutral label «من الإطلالة» - nothing claims
// the product is the very item in the film. No published look, or no
// public product left: the section leaves the page.

type Piece = { key: string; href?: string; card: ComparisonCardDto };

const LOOK_LABEL = { ar: "من الإطلالة", en: "From the look" };

export default function TrendLook() {
  // Only the published look, only real products with their own photo (the
  // API already drops the rest; checked again here): no stand-in cards and
  // no Studio title or image in place of the product's own.
  const lang = useLang();
  const managed = useManagedSection("trend.look");
  const pieces = useMemo(() => {
    if (managed.mode !== "managed") return [];
    const out: Piece[] = [];
    const seen = new Set<string>();
    for (const it of managed.section.items) {
      const product = refOf(it.fields.product);
      const card = product?.card;
      if (!card?.image_url || seen.has(card.cheapest_offer.offer_id)) continue;
      seen.add(card.cheapest_offer.offer_id);
      out.push({ key: it.id, href: product?.href, card });
    }
    return out;
  }, [managed]);
  const head =
    managed.mode === "managed"
      ? {
          words: pickText(managed.section.fields.heading, "en", "LOOK OF THE WEEK").split(/\s+/).filter(Boolean),
          ar: pickText(managed.section.fields.heading, "ar", "إطلالة الأسبوع"),
        }
      : { words: ["LOOK", "OF", "THE", "WEEK"], ar: "إطلالة الأسبوع" };
  const rootRef = useRef<HTMLElement>(null);
  const filmRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fillRef = useRef<HTMLSpanElement>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  // userPaused: the visitor stopped the film; scrolling back must not restart it.
  const st = useRef({ visible: false, userPaused: false, reduced: false, raf: 0 });

  const sync = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    setTime(v.currentTime);
  }, []);

  // Smooth progress line (the time label follows timeupdate / seeked; the
  // line itself is drawn every frame).
  const drawRef = useRef<() => void>(() => {});
  const draw = useCallback(() => {
    const v = videoRef.current;
    const s = st.current;
    if (v && fillRef.current && v.duration) fillRef.current.style.transform = `scaleX(${v.currentTime / v.duration})`;
    s.raf = v && !v.paused ? requestAnimationFrame(() => drawRef.current()) : 0;
  }, []);
  useEffect(() => {
    drawRef.current = draw;
  }, [draw]);

  const autoplay = useCallback(() => {
    const v = videoRef.current;
    const s = st.current;
    if (!v) return;
    if (s.visible && !document.hidden && !s.userPaused && !s.reduced) v.play().catch(() => undefined);
    else v.pause();
  }, []);

  // The section renders only once real pieces have arrived (see the return
  // below), so the film/reveal wiring must run again at that moment: on mount
  // the refs are still empty.
  const shown = managed.mode === "managed" && pieces.length > 0;
  useEffect(() => {
    const v = videoRef.current;
    const root = rootRef.current;
    if (!shown || !v || !root) return;
    const s = st.current;
    s.reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const onPlay = () => {
      setPlaying(true);
      cancelAnimationFrame(s.raf);
      s.raf = requestAnimationFrame(draw);
    };
    const onPause = () => {
      setPlaying(false);
      draw();
    };
    const onMeta = () => {
      setDuration(v.duration);
      sync();
      draw();
    };
    const onSeeked = () => {
      sync();
      draw();
    };
    v.addEventListener("timeupdate", sync);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    if (v.readyState >= 1) onMeta();

    const io = new IntersectionObserver(([e]) => {
      s.visible = e.isIntersecting;
      if (e.isIntersecting) root.setAttribute("data-in", "");
      autoplay();
    }, { threshold: 0.25 });
    io.observe(filmRef.current ?? root);
    document.addEventListener("visibilitychange", autoplay);
    return () => {
      v.removeEventListener("timeupdate", sync);
      v.removeEventListener("seeked", onSeeked);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      io.disconnect();
      document.removeEventListener("visibilitychange", autoplay);
      cancelAnimationFrame(s.raf);
    };
  }, [shown, autoplay, draw, sync]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      st.current.userPaused = false;
      v.play().catch(() => undefined);
    } else {
      st.current.userPaused = true;
      v.pause();
    }
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  };

  const fullscreen = () => {
    const el = filmRef.current as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null;
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else if (el?.requestFullscreen) el.requestFullscreen().catch(() => undefined);
    else if (el?.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else v?.webkitEnterFullscreen?.();
  };

  /** Progress line: click / keyboard seeking (RTL: it fills from the right). */
  const scrub = (e: React.MouseEvent<HTMLDivElement>) => {
    const v = videoRef.current;
    if (!v || !v.duration) return;
    const r = e.currentTarget.getBoundingClientRect();
    v.currentTime = Math.min(Math.max((r.right - e.clientX) / r.width, 0), 1) * v.duration;
  };
  const scrubKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const v = videoRef.current;
    if (!v || !v.duration) return;
    const step = e.key === "ArrowLeft" ? 1 : e.key === "ArrowRight" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    v.currentTime = Math.min(Math.max(v.currentTime + step, 0), v.duration - 0.05);
  };

  /** Header link: glide to this section's products grid. */
  const toGrid = (e: React.MouseEvent<HTMLAnchorElement>) => {
    const grid = document.getElementById("tl-grid");
    if (!grid) return;
    e.preventDefault();
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Not scrollIntoView: the site's scroll-padding leaves room for a header
    // that has already left by this point of the page.
    window.scrollTo({ top: grid.getBoundingClientRect().top + window.scrollY - 24, behavior: smooth ? "smooth" : "auto" });
  };

  const total = duration || 7.5;
  // Not published / switched off / no public product left (or still
  // loading): the section leaves the page (the shell stays).
  if (!shown) return null;

  return (
    <section ref={rootRef} className={`tl ${interTight.variable} ${plex.variable}`} aria-labelledby="tl-title">
      <TrendEditorialHead
        id="tl-title"
        words={head.words}
        label={`${head.words.join(" ")} - ${head.ar}`}
        arTitle={head.ar}
        count={pieces.length}
        link={{ href: "#tl-grid", label: "تسوّقي الإطلالة", onClick: toGrid }}
        fit
      />

      <div className="tl-layout">
        {/* ------------------------------------------------ film column */}
        <aside className="tl-film-col" aria-label="فيلم الإطلالة">
          <figure ref={filmRef} className="tl-film">
            <video
              ref={videoRef}
              className="tl-video"
              src="/trend/look/film.mp4"
              poster="/trend/look/film-poster.webp"
              muted
              loop
              playsInline
              preload="metadata"
              aria-label="فيلم قصير للعارضة بإطلالة العنّابي في الشارع"
            />
            <span className="tl-tag tl-latin"><i aria-hidden="true" />VIA FILM · 9:16</span>
            <span className="tl-clock tl-latin" aria-hidden="true"><bdi>{time.toFixed(1)}s / {total.toFixed(1)}s</bdi></span>

            <div className="tl-film-foot">
              <div
                className="tl-progress"
                role="slider"
                tabIndex={0}
                aria-label="موضع الفيلم"
                aria-valuemin={0}
                aria-valuemax={Math.round(total * 10) / 10}
                aria-valuenow={Math.round(time * 10) / 10}
                aria-valuetext={`${time.toFixed(1)} من ${total.toFixed(1)} ثانية`}
                onClick={scrub}
                onKeyDown={scrubKey}
              >
                <span className="tl-progress-fill" ref={fillRef} />
              </div>
              <div className="tl-controls">
                <button type="button" className="tl-ctl" onClick={togglePlay} aria-label={playing ? "إيقاف الفيلم" : "تشغيل الفيلم"}>
                  {playing ? (
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6v12M15 6v12" /></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z" className="is-fill" /></svg>
                  )}
                </button>
                <button type="button" className="tl-ctl" onClick={toggleMute} aria-pressed={!muted} aria-label={muted ? "تشغيل الصوت" : "كتم الصوت"}>
                  {muted ? (
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4zM16 9.5l5 5M21 9.5l-5 5" /></svg>
                  ) : (
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4zM16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" /></svg>
                  )}
                </button>
                <span className="tl-scene tl-latin" aria-hidden="true">VIA STREET SCENE</span>
                <button type="button" className="tl-ctl" onClick={fullscreen} aria-label="ملء الشاشة">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5h5v5M10 19H5v-5M19 5l-6 6M5 19l6-6" /></svg>
                </button>
              </div>
            </div>
          </figure>

        </aside>

        {/* --------------------------------------- the pieces (women cards) */}
        <div className="tl-main">
          <div id="tl-grid" className="women-page tl-women">
            <ul className="tl-grid">
              {pieces.map((p) => (
                <li key={p.key}>
                  <ProductCard
                    card={p.card}
                    presentation="women"
                    href={p.href}
                    overlay={<span className="tl-badge tl-badge-look">{lang === "ar" ? LOOK_LABEL.ar : LOOK_LABEL.en}</span>}
                  />
                </li>
              ))}
            </ul>
          </div>

          <div className="tl-foot">
            <span className="tl-foot-count"><bdi className="tl-latin">{pieces.length}</bdi> قطع في هذه الإطلالة</span>
            <Link href="/women" className="tl-cta">
              تصفّحي مجموعة النساء
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M10 7l-5 5 5 5" /></svg>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
