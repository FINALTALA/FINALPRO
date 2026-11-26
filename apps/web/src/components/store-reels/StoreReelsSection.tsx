"use client";

import { pickText } from "@/lib/localized";
import type { PublicReel } from "@/lib/storeMedia";
import { useLang, useT } from "@/lib/useLang";
import ReelCard from "./ReelCard";
import "@/lib/storeMediaText";
import "./storeReels.css";

/**
 * «ريلز المتجر» for shoppers and visitors: a plain titled strip of the
 * store's public reels, newest first (the «الكل» page only - the store page
 * decides). Opening one plays the viewer from there.
 */
export default function StoreReelsSection({ reels, onOpen }: { reels: PublicReel[]; onOpen: (index: number) => void }) {
  const t = useT();
  const lang = useLang();
  if (reels.length === 0) return null;
  return (
    <section className="srl-section" aria-labelledby="srl-section-title" data-testid="store-reels-section">
      <h2 id="srl-section-title" className="srl-section-title">{t("srl.section")}</h2>
      <div className="srl-strip">
        {reels.map((r, i) => (
          <ReelCard
            key={r.id}
            poster={r.poster_url}
            video={r.video_url}
            durationMs={r.duration_ms}
            label={r.products.map((p) => pickText(lang, p.title_en, p.title_ar)).join("، ")}
            onOpen={() => onOpen(i)}
          />
        ))}
      </div>
    </section>
  );
}
