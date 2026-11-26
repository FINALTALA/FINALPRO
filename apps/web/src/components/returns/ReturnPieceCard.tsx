"use client";

import SafeImage from "@/components/SafeImage";
import type { Lang } from "@/lib/i18n";
import { fmt } from "@/lib/returns";
import "./shopperReturn.css";

export interface ReturnPiece {
  title_ar: string | null;
  title_en: string | null;
  color_name_ar: string | null;
  color_name_en: string | null;
  color_hex: string | null;
  size_label: string | null;
  quantity?: number;
  image_url: string | null;
}

const pick = (lang: Lang, en: string | null, ar: string | null) => (lang === "en" ? en || ar : ar || en);

/** One piece as bought: image, name, colour, size, quantity (the order line's own snapshots). */
export default function ReturnPieceCard({ item, lang, t, testId }: { item: ReturnPiece; lang: Lang; t: (k: string) => string; testId?: string }) {
  const title = pick(lang, item.title_en, item.title_ar) ?? "—";
  const color = pick(lang, item.color_name_en, item.color_name_ar);
  return (
    <div className="sr-item" data-testid={testId}>
      <span className="sr-item-img" aria-hidden="true">
        {item.image_url ? <SafeImage src={item.image_url} alt="" width={72} height={72} /> : <span className="sr-item-ph" />}
      </span>
      <span className="sr-item-text">
        <span className="sr-item-title" dir="auto">{title}</span>
        <span className="sr-item-meta">
          {color && (
            <span>
              {item.color_hex && <span className="sr-swatch" style={{ background: item.color_hex }} aria-hidden="true" />}
              {t("ret.v1.color")}: <span dir="auto">{color}</span>
            </span>
          )}
          {item.size_label && (
            <span>
              {t("ret.v1.size")}: <span dir="auto">{item.size_label}</span>
            </span>
          )}
          {item.quantity !== undefined && <span>{fmt(t("ret.v1.qty"), { n: item.quantity })}</span>}
        </span>
      </span>
    </div>
  );
}
