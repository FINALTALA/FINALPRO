"use client";

import { REACTIONS, type ReactionTotals } from "@/lib/storeMedia";
import { useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./storeStories.css";

/** The owner's view: how many of each reaction - never who. */
export default function ReactionTotalsView({ totals, tone = "light" }: { totals: ReactionTotals; tone?: "light" | "dark" }) {
  const t = useT();
  return (
    <div className={`sst-totals is-${tone}`} aria-label={t("rx.totals")} data-testid="reaction-totals">
      {REACTIONS.map((r) => (
        <span key={r.emoji} className="sst-total" title={t(`rx.${r.emoji}`)}>
          <span aria-hidden="true">{r.glyph}</span>
          <span className="sr-only">{t(`rx.${r.emoji}`)}</span>
          <b dir="ltr">{totals[r.emoji] ?? 0}</b>
        </span>
      ))}
    </div>
  );
}
