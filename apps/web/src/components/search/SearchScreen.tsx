"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ProductCard, { cardKey } from "@/components/ProductCard";
import SizeLabel from "@/components/SizeLabel";
import StoreCircle from "@/components/StoreCircle";
import { SkeletonGrid } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { translate } from "@/lib/i18n";
import { pickText, sizeName } from "@/lib/localized";
import {
  clearDrawer,
  drawerFilterCount,
  EMPTY_SEARCH,
  rememberSearch,
  searchStateToApi,
  searchStateToQuery,
  showsResults,
  useSearchState,
  type SearchAudience,
  type SearchSort,
  type SearchState,
} from "@/lib/searchQuery";
import { fmt } from "@/lib/shopText";
import { useTaxonomy } from "@/lib/taxonomy";
import type { ComparisonCardDto } from "@/lib/types";
import { useLang } from "@/lib/useLang";
import "@/lib/searchText";
import SearchBox from "./SearchBox";
import SearchPortal from "./SearchPortal";
import styles from "./search.module.css";

const PAGE_SIZE = 24;
const SECTIONS: SearchAudience[] = ["WOMEN", "MEN", "KIDS"];
const SECTION_PAGES: Record<SearchAudience, string> = { WOMEN: "/women", MEN: "/men", KIDS: "/kids" };

/** An exact VIA ID / VIA Variant ID: the one product it names, in its store. */
interface CodeMatch {
  store_slug: string;
  offer_id: string;
  color: string | null;
  size: string | null;
}

interface ProductsPage {
  code_match?: CodeMatch | null;
  total: number;
  page: number;
  has_more: boolean;
  sort: SearchSort;
  items: ComparisonCardDto[];
  category_counts: Record<string, number>;
  audience_counts: Record<string, number>;
  /** The text the results are for, when a misspelled category word was corrected («فسطان» -> «فستان»). */
  corrected_query: string | null;
  /** The categories the query names («فستان» = «فساتين»), ranked first by the API. */
  category_intent: { code: string; name_ar: string; name_en: string; audiences: SearchAudience[] }[];
}

/** The store's product page, on the version the code names (the page reads ?color and ?size). */
function codeMatchHref(m: CodeMatch): string {
  const p = new URLSearchParams();
  if (m.color) p.set("color", m.color);
  if (m.size) p.set("size", m.size);
  const query = p.toString();
  return `/store/${encodeURIComponent(m.store_slug)}/products/${m.offer_id}${query ? `?${query}` : ""}`;
}

const subscribeNever = () => () => {};

type Results =
  | { status: "loading"; key: string }
  | { status: "error"; key: string; tooShort: boolean }
  | { status: "ready" | "more"; key: string; data: ProductsPage };

/**
 * «تجربة البحث النصي وشاشة البحث الكبيرة» (/search): before a search, a
 * shopping portal of the taxonomy's sections and categories (SearchPortal);
 * while typing,
 * suggestions; after a search, products (canonical and store cards, the
 * same card as every list), matching stores, sections / categories with
 * counts, the drawer filters and the order. Everything is the URL.
 */
export default function SearchScreen() {
  const lang = useLang();
  const t = useCallback((key: string) => translate(lang, key), [lang]);
  const { state, setState } = useSearchState();
  const router = useRouter();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const resultsMode = showsResults(state);
  // false while hydrating: the URL is not read yet, so a results link still looks like the portal
  const hydrated = useSyncExternalStore(subscribeNever, () => true, () => false);
  const key = searchStateToQuery(state);

  function search(q: string) {
    rememberSearch(q);
    setState({ ...state, q });
  }
  function chooseCategory(audience: SearchAudience, category: string) {
    setState({ ...EMPTY_SEARCH, audience, category });
  }
  function chooseSection(audience: SearchAudience) {
    setState({ ...EMPTY_SEARCH, audience });
  }

  // --- results ---
  const [results, setResults] = useState<Results | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const load = useCallback(
    (s: SearchState, page: number, previous: ProductsPage | null, k: string) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      apiFetch<ProductsPage>(searchStateToApi(s, page, PAGE_SIZE), { auth: false, signal: controller.signal })
        .then((data) => {
          // an exact code opens its product (the skeleton stays meanwhile);
          // «back» then returns to where the shopper was before searching
          if (data.code_match) {
            router.replace(codeMatchHref(data.code_match));
            return;
          }
          setResults({
            status: "ready",
            key: k,
            data: previous ? { ...data, items: [...previous.items, ...data.items] } : data,
          });
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setResults({ status: "error", key: k, tooShort: err instanceof ApiError && err.code === "QUERY_TOO_SHORT" });
        });
    },
    [router],
  );
  // A new state shows the skeleton by itself (`current` is null until an
  // answer for this key arrives); "more" and "retry" say so first.
  useEffect(() => {
    if (!resultsMode) {
      // back to the sections: drop any search still under way (an old
      // answer is never shown, `current` below checks its key)
      controllerRef.current?.abort();
      return;
    }
    load(state, 1, null, key);
    // `key` is the whole state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, resultsMode, load]);
  function loadMore(previous: ProductsPage) {
    setResults({ status: "more", key, data: previous });
    load(state, previous.page + 1, previous, key);
  }
  function retry() {
    setResults({ status: "loading", key });
    load(state, 1, null, key);
  }

  const [stores, setStores] = useState<{ q: string; items: { slug: string; display_name: string; logo_url: string | null }[] } | null>(null);
  useEffect(() => {
    if (!state.q) return;
    const controller = new AbortController();
    apiFetch<{ items: { slug: string; display_name: string; logo_url: string | null }[] }>(
      `/search/stores?q=${encodeURIComponent(state.q)}&limit=6`,
      { auth: false, signal: controller.signal },
    )
      .then((data) => setStores({ q: state.q, items: data.items }))
      .catch(() => setStores({ q: state.q, items: [] }));
    return () => controller.abort();
  }, [state.q]);
  const matchingStores = stores && stores.q === state.q ? stores.items : [];

  const current = results && results.key === key ? results : null;
  const data = current && (current.status === "ready" || current.status === "more") ? current.data : null;

  return (
    <div className={styles.page}>
      <div className={styles.inner}>
        <header className={styles.top}>
          <h1 className={styles.visuallyHidden}>{t("srch.title")}</h1>
          <SearchBox initial={state.q} place={key} onSearch={search} onCategory={chooseCategory} autoFocus={hydrated && !resultsMode} />
        </header>

        {!resultsMode ? (
          <SearchPortal onSection={chooseSection} onCategory={chooseCategory} />
        ) : (
          <ResultsView
            state={state}
            setState={setState}
            current={current}
            data={data}
            stores={matchingStores}
            onMore={() => data && loadMore(data)}
            onRetry={retry}
            drawerOpen={drawerOpen}
            setDrawerOpen={setDrawerOpen}
          />
        )}
      </div>
    </div>
  );
}

function ResultsView({
  state,
  setState,
  current,
  data,
  stores,
  onMore,
  onRetry,
  drawerOpen,
  setDrawerOpen,
}: {
  state: SearchState;
  setState: (next: SearchState) => void;
  current: Results | null;
  data: ProductsPage | null;
  stores: { slug: string; display_name: string; logo_url: string | null }[];
  onMore: () => void;
  onRetry: () => void;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy().data;
  const filters = drawerFilterCount(state);
  const sort: SearchSort = state.sort || (state.q ? "relevance" : "newest");
  const sorts: SearchSort[] = state.q
    ? ["relevance", "newest", "price-asc", "price-desc", "discounts"]
    : ["newest", "price-asc", "price-desc", "discounts"];

  const intent = useMemo(() => new Set((data?.category_intent ?? []).map((c) => c.code)), [data]);
  const categoryChips = useMemo(() => {
    if (!taxonomy || !data) return [];
    return taxonomy.categories
      .filter((c) => (data.category_counts[c.code] ?? 0) > 0 || c.code === state.category)
      .filter((c) => !state.audience || c.audiences.includes(state.audience))
      .sort((a, b) => Number(intent.has(b.code)) - Number(intent.has(a.code)) || a.sort_order - b.sort_order)
      .map((c) => ({ code: c.code, label: pickText(lang, c.name_en, c.name_ar), count: data.category_counts[c.code] ?? 0 }));
  }, [taxonomy, data, state.category, state.audience, lang, intent]);

  // The title: the search text; or, with no text, the chosen category /
  // section by its taxonomy name.
  const chosenCategory = taxonomy?.categories.find((c) => c.code === state.category);
  const sectionName = state.audience ? t(`srch.section.${state.audience}`) : "";
  const corrected = state.q ? (data?.corrected_query ?? null) : null;
  const heading = corrected
    ? fmt(t("srch.corrected"), { q: corrected })
    : state.q
    ? fmt(t("srch.results_for"), { q: state.q })
    : chosenCategory
      ? sectionName
        ? fmt(t("srch.category_in_section"), { category: pickText(lang, chosenCategory.name_en, chosenCategory.name_ar), section: sectionName })
        : pickText(lang, chosenCategory.name_en, chosenCategory.name_ar)
      : sectionName || t("srch.results_browse");
  const intentCategories = state.q && data ? data.category_intent : [];

  return (
    <section className={styles.results} aria-label={heading}>
      <div className={styles.resultsHead}>
        <h2 className={styles.resultsTitle} dir="auto">{heading}</h2>
        {data && <span className={styles.count} role="status">{fmt(t("srch.count"), { n: data.total })}</span>}
        <button type="button" className={styles.backLink} onClick={() => setState(EMPTY_SEARCH)}>{t("srch.back_to_sections")}</button>
        {corrected && (
          <p className={styles.corrected} dir="auto" data-testid="search-corrected">{fmt(t("srch.corrected_from"), { q: state.q })}</p>
        )}
      </div>

      {intentCategories.length > 0 && (
        <div className={styles.intent}>
          <span className={styles.storesLabel}>{t("srch.intent_in")}</span>
          {intentCategories.map((c) => (
            <button
              key={c.code}
              type="button"
              className={styles.chip}
              aria-pressed={state.category === c.code}
              onClick={() => setState({ ...state, category: state.category === c.code ? "" : c.code })}
            >
              {pickText(lang, c.name_en, c.name_ar)}
            </button>
          ))}
        </div>
      )}

      {stores.length > 0 && (
        <div className={styles.stores} aria-label={t("srch.stores")}>
          <span className={styles.storesLabel}>{t("srch.stores")}</span>
          <ul>
            {stores.map((s) => (
              <li key={s.slug}>
                <Link href={`/store/${s.slug}`} className={styles.storeChip}>
                  <StoreCircle name={s.display_name} logoUrl={s.logo_url} size={28} />
                  <span dir="auto">{s.display_name}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.chipRow} role="group" aria-label={t("srch.sections")}>
          <button type="button" className={styles.chip} aria-pressed={state.audience === ""} onClick={() => setState({ ...state, audience: "", category: "" })}>
            {t("srch.all_sections")}
          </button>
          {SECTIONS.map((s) => (
            <button
              key={s}
              type="button"
              className={styles.chip}
              aria-pressed={state.audience === s}
              onClick={() => setState({ ...state, audience: state.audience === s ? "" : s, category: "" })}
            >
              {t(`srch.section.${s}`)}
              {data && <span className={styles.chipCount}>{data.audience_counts[s] ?? 0}</span>}
            </button>
          ))}
        </div>
        <div className={styles.toolbarEnd}>
          <button type="button" className={styles.filterButton} aria-expanded={drawerOpen} aria-controls="search-filters" onClick={() => setDrawerOpen(true)}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M5.5 10h9M8 15h4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
            {t("srch.filters")}{filters > 0 ? ` (${filters})` : ""}
          </button>
          <label className={styles.sortLabel}>
            <span>{t("srch.sort")}</span>
            <select value={sort} onChange={(e) => setState({ ...state, sort: e.target.value as SearchSort })}>
              {sorts.map((s) => <option key={s} value={s}>{t(`srch.sort.${s}`)}</option>)}
            </select>
          </label>
        </div>
      </div>

      {categoryChips.length > 0 && (
        <div className={styles.chipRow} role="group" aria-label={t("srch.all_categories")}>
          <button type="button" className={styles.chip} aria-pressed={state.category === ""} onClick={() => setState({ ...state, category: "" })}>
            {t("srch.all_categories")}
          </button>
          {categoryChips.map((c) => (
            <button
              key={c.code}
              type="button"
              className={styles.chip}
              aria-pressed={state.category === c.code}
              onClick={() => setState({ ...state, category: state.category === c.code ? "" : c.code })}
            >
              {c.label}
              <span className={styles.chipCount}>{c.count}</span>
            </button>
          ))}
        </div>
      )}

      {drawerOpen && <FilterDrawer state={state} setState={setState} onClose={() => setDrawerOpen(false)} />}

      {(current === null || current.status === "loading") && <SkeletonGrid count={8} />}

      {current?.status === "error" && (
        <div className={styles.empty} role="alert">
          <p>{current.tooShort ? t("srch.too_short") : t("srch.error")}</p>
          {!current.tooShort && <button type="button" className={styles.primary} onClick={onRetry}>{t("srch.retry")}</button>}
        </div>
      )}

      {data && data.items.length === 0 && (
        <div className={styles.empty} data-testid="search-empty">
          <h3>{t("srch.empty_title")}</h3>
          <p>{filters > 0 ? t("srch.empty_filtered") : t("srch.empty_text")}</p>
          <div className={styles.emptyActions}>
            {filters > 0 && (
              <button type="button" className={styles.primary} onClick={() => setState(clearDrawer(state))}>{t("srch.clear_filters")}</button>
            )}
            {SECTIONS.map((s) => (
              <Link key={s} href={SECTION_PAGES[s]} className={styles.secondary}>
                {fmt(t("srch.visit_section"), { section: t(`srch.section.${s}`) })}
              </Link>
            ))}
          </div>
        </div>
      )}

      {data && data.items.length > 0 && (
        <>
          <div className={styles.grid}>
            {data.items.map((card) => <ProductCard key={cardKey(card)} card={card} />)}
          </div>
          {data.has_more && (
            <div className={styles.moreRow}>
              <button type="button" className={styles.secondary} onClick={onMore} disabled={current?.status === "more"}>
                {current?.status === "more" ? t("srch.loading") : t("srch.more")}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function FilterDrawer({
  state,
  setState,
  onClose,
}: {
  state: SearchState;
  setState: (next: SearchState) => void;
  onClose: () => void;
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const taxonomy = useTaxonomy().data;
  const [draft, setDraft] = useState<SearchState>(state);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const byOrder = <T extends { sort_order: number }>(list: T[]) => [...list].sort((a, b) => a.sort_order - b.sort_order);
  const sizes = taxonomy
    ? byOrder(taxonomy.sizes).filter((s) =>
        state.audience === "KIDS" ? s.group === "KIDS_AGE" : state.audience ? s.group === "ADULT" : true,
      )
    : [];
  const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  const priceValue = (raw: string) => {
    if (raw.trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  return (
    <>
      <button type="button" className={styles.scrim} aria-label={t("srch.close_filters")} onClick={onClose} />
      <aside id="search-filters" className={styles.drawer} aria-label={t("srch.filters")} role="dialog" aria-modal="true">
        <div className={styles.drawerHead}>
          <h2>{t("srch.filters")}</h2>
          <button ref={closeRef} type="button" className={styles.drawerClose} aria-label={t("srch.close_filters")} onClick={onClose}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className={styles.drawerBody}>
          <fieldset className={styles.group}>
            <legend>{t("srch.color")}</legend>
            <div className={styles.options}>
              {taxonomy && byOrder(taxonomy.colors).map((c) => (
                <button key={c.code} type="button" aria-pressed={draft.colors.includes(c.code)} onClick={() => setDraft({ ...draft, colors: toggle(draft.colors, c.code) })}>
                  {c.hex && <span className={styles.swatch} style={{ backgroundColor: c.hex }} aria-hidden="true" />}
                  {pickText(lang, c.name_en, c.name_ar)}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className={styles.group}>
            <legend>{t("srch.size")}</legend>
            <div className={styles.options}>
              {sizes.map((s) => (
                <button key={s.code} type="button" aria-pressed={draft.sizes.includes(s.code)} onClick={() => setDraft({ ...draft, sizes: toggle(draft.sizes, s.code) })}>
                  <SizeLabel label={sizeName(s.code, s.label, lang) ?? s.label} />
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className={styles.group}>
            <legend>{t("srch.season")}</legend>
            <div className={styles.options}>
              {taxonomy && byOrder(taxonomy.seasons).map((s) => (
                <button key={s.code} type="button" aria-pressed={draft.seasons.includes(s.code)} onClick={() => setDraft({ ...draft, seasons: toggle(draft.seasons, s.code) })}>
                  {pickText(lang, s.name_en, s.name_ar)}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className={styles.group}>
            <legend>{t("srch.price")}</legend>
            <div className={styles.priceRow}>
              <label>
                <span>{t("srch.price_min")}</span>
                <input type="number" inputMode="decimal" min={0} value={draft.minPrice ?? ""} onChange={(e) => setDraft({ ...draft, minPrice: priceValue(e.target.value) })} />
              </label>
              <label>
                <span>{t("srch.price_max")}</span>
                <input type="number" inputMode="decimal" min={0} value={draft.maxPrice ?? ""} onChange={(e) => setDraft({ ...draft, maxPrice: priceValue(e.target.value) })} />
              </label>
            </div>
          </fieldset>
          <label className={styles.check}>
            <input type="checkbox" checked={draft.availableOnly} onChange={(e) => setDraft({ ...draft, availableOnly: e.target.checked })} />
            <span>{t("srch.available_only")}</span>
          </label>
        </div>
        <div className={styles.drawerActions}>
          <button type="button" className={styles.secondary} onClick={() => setDraft(clearDrawer(draft))}>{t("srch.clear_filters")}</button>
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              let { minPrice, maxPrice } = draft;
              if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) [minPrice, maxPrice] = [maxPrice, minPrice];
              setState({ ...state, colors: draft.colors, sizes: draft.sizes, seasons: draft.seasons, minPrice, maxPrice, availableOnly: draft.availableOnly });
              onClose();
            }}
          >
            {t("srch.apply")}
          </button>
        </div>
      </aside>
    </>
  );
}
