"use client";

import Image from "next/image";
import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { translate } from "@/lib/i18n";
import { listingCategories } from "@/lib/listingCategories";
import type { SearchAudience } from "@/lib/searchQuery";
import { fmt } from "@/lib/shopText";
import { useTaxonomy } from "@/lib/taxonomy";
import { useLang } from "@/lib/useLang";
import "@/lib/searchText";
import styles from "./search.module.css";

const SECTIONS: SearchAudience[] = ["WOMEN", "MEN", "KIDS"];

interface CountsPage {
  category_counts: Record<string, number>;
  audience_counts: Record<string, number>;
}

/**
 * The big search screen before a search: a shopping portal led by the
 * taxonomy. The three sections (the taxonomy's audiences) on a rail; the
 * chosen section's categories - only the taxonomy's own, in its order and
 * with its names - in a wide grid: first those holding public products
 * (with their counts, and the listing's existing art where there is some),
 * then the section's other categories as a plain list. The taxonomy has no
 * level under the category, so none is shown.
 *
 * Choosing a section or a category opens its results on /search at once
 * (onSection / onCategory set the URL state; no text needed).
 */
export default function SearchPortal({
  onSection,
  onCategory,
}: {
  onSection: (audience: SearchAudience) => void;
  onCategory: (audience: SearchAudience, category: string) => void;
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy();
  const [section, setSection] = useState<SearchAudience>("WOMEN");

  // Products per section (one light request), and per category of each
  // section once it is opened (kept while the screen stays).
  const [totals, setTotals] = useState<Record<string, number> | null>(null);
  const [counts, setCounts] = useState<Partial<Record<SearchAudience, Record<string, number> | "failed">>>({});
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<CountsPage>("/search/products?page_size=1", { auth: false, signal: controller.signal })
      .then((data) => setTotals(data.audience_counts))
      .catch(() => {
        // the sections still work without their counts
      });
    return () => controller.abort();
  }, []);
  const sectionCounts = counts[section];
  useEffect(() => {
    if (sectionCounts !== undefined) return;
    const controller = new AbortController();
    apiFetch<CountsPage>(`/search/products?audience=${section}&page_size=1`, { auth: false, signal: controller.signal })
      .then((data) => setCounts((all) => ({ ...all, [section]: data.category_counts })))
      .catch(() => {
        if (!controller.signal.aborted) setCounts((all) => ({ ...all, [section]: "failed" }));
      });
    return () => controller.abort();
  }, [section, sectionCounts]);

  const categories = useMemo(() => {
    if (!taxonomy.data || sectionCounts === undefined) return null;
    const known = sectionCounts === "failed" ? null : sectionCounts;
    const all = listingCategories(section, taxonomy.data, known, lang);
    return known
      ? { withProducts: all.filter((c) => c.count > 0), others: all.filter((c) => c.count === 0) }
      : { withProducts: [], others: all };
  }, [taxonomy.data, sectionCounts, section, lang]);

  const sectionName = t(`srch.section.${section}`);
  const total = totals?.[section];

  return (
    <section className={styles.portal} aria-label={t("srch.portal_aria")}>
      <div className={styles.sectionRail} role="tablist" aria-label={t("srch.sections")}>
        {SECTIONS.map((s) => (
          <button
            key={s}
            id={`search-section-${s}`}
            type="button"
            role="tab"
            aria-selected={section === s}
            aria-controls="search-section-panel"
            className={styles.sectionButton}
            onClick={() => setSection(s)}
          >
            <span className={styles.sectionButtonName}>{t(`srch.section.${s}`)}</span>
            {totals && <span className={styles.sectionButtonCount}>{fmt(t("srch.section_count"), { n: totals[s] ?? 0 })}</span>}
          </button>
        ))}
      </div>

      <div
        id="search-section-panel"
        className={styles.sectionPanel}
        role="tabpanel"
        aria-labelledby={`search-section-${section}`}
      >
        <div className={styles.sectionPanelHead}>
          <h2 className={styles.sectionPanelTitle}>{fmt(t("srch.section_categories"), { section: sectionName })}</h2>
          <button type="button" className={styles.sectionAll} onClick={() => onSection(section)}>
            {fmt(t("srch.section_all"), { section: sectionName })}
            {total !== undefined && <span className={styles.chipCount}>{total}</span>}
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 5-5 5 5 5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>

        {categories === null ? (
          <ul className={styles.categoryGrid} aria-busy="true" aria-label={t("srch.loading_categories")}>
            {Array.from({ length: 8 }, (_, i) => (
              <li key={i} className={styles.categoryTileSkeleton} />
            ))}
          </ul>
        ) : (
          <>
            {categories.withProducts.length > 0 && (
              <>
                <h3 className={styles.portalSubhead}>{t("srch.section_has_products")}</h3>
                <ul className={styles.categoryGrid}>
                  {categories.withProducts.map((c) => (
                    <li key={c.slug}>
                      <button type="button" className={styles.categoryTile} onClick={() => onCategory(section, c.slug)}>
                        <span className={styles.categoryTileImage}>
                          {c.image ? (
                            <Image src={c.image} alt="" fill sizes="(max-width: 640px) 30vw, 160px" />
                          ) : (
                            <span aria-hidden="true">{c.label.slice(0, 1)}</span>
                          )}
                        </span>
                        <span className={styles.categoryTileName}>{c.label}</span>
                        <span className={styles.categoryTileCount}>{fmt(t("srch.section_count"), { n: c.count })}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {categories.withProducts.length === 0 && sectionCounts !== "failed" && (
              <p className={styles.muted}>{t("srch.no_categories")}</p>
            )}
            {categories.others.length > 0 && (
              <>
                <h3 className={styles.portalSubhead}>
                  {sectionCounts === "failed" ? fmt(t("srch.section_categories"), { section: sectionName }) : t("srch.section_other")}
                </h3>
                {sectionCounts !== "failed" && <p className={styles.portalNote}>{t("srch.section_other_note")}</p>}
                <ul className={styles.categoryColumns}>
                  {categories.others.map((c) => (
                    <li key={c.slug}>
                      <button type="button" onClick={() => onCategory(section, c.slug)}>{c.label}</button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
