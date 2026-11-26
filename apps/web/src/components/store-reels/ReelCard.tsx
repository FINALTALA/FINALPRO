"use client";

import { type ReactNode } from "react";
import { clock } from "@/lib/storeMedia";
import { useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./storeReels.css";

/** One vertical reel card: its still (or the video's first frame), its length, a play mark. */
export default function ReelCard({
  poster,
  video,
  durationMs,
  label,
  onOpen,
  children,
  testId = "reel-card",
}: {
  poster: string | null;
  /** Used for the first frame when there is no still (public reels only). */
  video: string | null;
  durationMs: number;
  label: string;
  onOpen: () => void;
  children?: ReactNode;
  testId?: string;
}) {
  const t = useT();
  return (
    <div className="srl-card" data-testid={testId}>
      <button type="button" className="srl-card-media" onClick={onOpen} aria-label={`${t("srl.open")}: ${label}`}>
        {poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={poster} alt="" loading="lazy" />
        ) : video ? (
          <video src={`${video}#t=0.1`} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true" />
        ) : (
          <span className="srl-card-blank" aria-hidden="true" />
        )}
        <span className="srl-card-play" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
        </span>
        <span className="srl-card-time" dir="ltr">{clock(durationMs)}</span>
      </button>
      {children}
    </div>
  );
}
