"use client";

import Link from "next/link";
import { FormEvent, useEffect, useId, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { pickText } from "@/lib/localized";
import {
  clearRecentSearches,
  MAX_QUERY_LENGTH,
  readRecentSearches,
  SUGGEST_MIN_CHARS,
  type SearchAudience,
} from "@/lib/searchQuery";
import { fmt } from "@/lib/shopText";
import { useLang } from "@/lib/useLang";
import { translate } from "@/lib/i18n";
import StoreCircle from "@/components/StoreCircle";
import "@/lib/searchText";
import styles from "./search.module.css";

interface Suggestions {
  products: { name_ar: string; name_en: string | null }[];
  categories: {
    code: string;
    audience: SearchAudience;
    name_ar: string;
    name_en: string;
    audience_name_ar: string;
    audience_name_en: string;
  }[];
  stores: { slug: string; display_name: string; logo_url: string | null }[];
}

const DEBOUNCE_MS = 250;

/**
 * The big search field: suggestions while typing (after SUGGEST_MIN_CHARS,
 * debounced, the previous request cancelled - never one request per key),
 * and «آخر عمليات البحث» kept on this device only, with a clear button.
 * The panel opens only when the shopper asks for it - a click or Tab into
 * the field, typing, or the down arrow - never from the automatic focus,
 * and closes on a search, on any change of the page's URL state (`place`),
 * on a click outside and when the focus leaves.
 * Submitting (Enter or the button) runs the search.
 */
export default function SearchBox({
  initial,
  place,
  onSearch,
  onCategory,
  autoFocus,
}: {
  initial: string;
  /** The page's URL state: a change is a navigation, which closes the panel. */
  place: string;
  onSearch: (q: string) => void;
  onCategory: (audience: SearchAudience, category: string) => void;
  autoFocus?: boolean;
}) {
  const lang = useLang();
  const t = (key: string) => translate(lang, key);
  const [text, setText] = useState(initial);
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  // Suggestions are kept with the text they answer, so a stale answer is
  // never shown for newer text.
  const [answered, setAnswered] = useState<{ q: string; data: Suggestions } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // The field follows the URL (back/forward, a suggestion chosen).
  const [seenInitial, setSeenInitial] = useState(initial);
  if (initial !== seenInitial) {
    setSeenInitial(initial);
    setText(initial);
  }
  const [seenPlace, setSeenPlace] = useState(place);
  if (place !== seenPlace) {
    setSeenPlace(place);
    setOpen(false);
  }
  const autoFocusing = useRef(false);
  useEffect(() => {
    if (!autoFocus) return;
    autoFocusing.current = true;
    inputRef.current?.focus({ preventScroll: true });
    autoFocusing.current = false;
  }, [autoFocus]);

  function openPanel() {
    setRecent(readRecentSearches());
    setOpen(true);
  }

  const typed = text.trim();
  const suggestions = typed.length >= SUGGEST_MIN_CHARS && answered?.q === typed ? answered.data : null;
  useEffect(() => {
    if (typed.length < SUGGEST_MIN_CHARS) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      apiFetch<Suggestions>(`/search/suggest?q=${encodeURIComponent(typed)}`, { auth: false, signal: controller.signal })
        .then((data) => setAnswered({ q: typed, data }))
        .catch(() => {
          // suggestions are optional: a failure just shows none
        });
    }, DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [typed]);

  // Clicking outside closes the panel.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  function run(q: string) {
    const value = q.trim();
    if (!value) return;
    setOpen(false);
    inputRef.current?.blur();
    onSearch(value);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    run(text);
  }

  const hasSuggestions =
    suggestions !== null &&
    (suggestions.products.length > 0 || suggestions.categories.length > 0 || suggestions.stores.length > 0);
  const showRecent = typed.length === 0 && recent.length > 0;
  const panelOpen = open && (showRecent || (typed.length >= SUGGEST_MIN_CHARS && hasSuggestions));

  return (
    <div
      className={styles.box}
      ref={boxRef}
      onBlur={(event) => {
        // the focus moved elsewhere on the page (Tab); a click outside is handled above
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <form className={styles.form} role="search" onSubmit={submit}>
        <svg className={styles.formIcon} viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path d="m20 20-4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        <input
          ref={inputRef}
          className={styles.input}
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          maxLength={MAX_QUERY_LENGTH}
          placeholder={t("srch.placeholder")}
          aria-label={t("srch.input_aria")}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={panelOpen}
          aria-controls={listId}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            if (!open) openPanel();
          }}
          onClick={openPanel}
          onFocus={(event) => {
            // Tab from another control; not the automatic focus, nor the
            // window becoming active again (no relatedTarget)
            if (!autoFocusing.current && event.relatedTarget) openPanel();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setOpen(false);
            else if (event.key === "ArrowDown" && !open) openPanel();
          }}
          data-testid="search-input"
        />
        {text && (
          <button
            type="button"
            className={styles.clear}
            aria-label={t("srch.clear")}
            onClick={() => {
              setText("");
              openPanel();
              inputRef.current?.focus();
            }}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
          </button>
        )}
        <button type="submit" className={styles.submit}>{t("srch.submit")}</button>
      </form>

      {panelOpen && (
        <div className={styles.panel} id={listId}>
          {showRecent && (
            <section className={styles.panelGroup} aria-label={t("srch.recent")}>
              <div className={styles.panelHead}>
                <h2>{t("srch.recent")}</h2>
                <button
                  type="button"
                  onClick={() => {
                    clearRecentSearches();
                    setRecent([]);
                  }}
                >
                  {t("srch.recent_clear")}
                </button>
              </div>
              <ul className={styles.chips}>
                {recent.map((q) => (
                  <li key={q}><button type="button" onClick={() => run(q)} dir="auto">{q}</button></li>
                ))}
              </ul>
              <p className={styles.panelNote}>{t("srch.recent_note")}</p>
            </section>
          )}

          {!showRecent && suggestions && (
            <>
              {suggestions.categories.length > 0 && (
                <section className={styles.panelGroup} aria-label={t("srch.suggest_categories")}>
                  <h2>{t("srch.suggest_categories")}</h2>
                  <ul className={styles.suggestList}>
                    {suggestions.categories.map((c) => (
                      <li key={`${c.code}|${c.audience}`}>
                        <button
                          type="button"
                          className={styles.categorySuggest}
                          onClick={() => {
                            setOpen(false);
                            onCategory(c.audience, c.code);
                          }}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h7v7H4zM13 5h7v7h-7zM4 14h7v5H4zM13 14h7v5h-7z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>
                          <span>
                            <strong>{pickText(lang, c.name_en, c.name_ar)}</strong>
                            <small>{fmt(t("srch.suggest_section"), { audience: pickText(lang, c.audience_name_en, c.audience_name_ar) })}</small>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {suggestions.products.length > 0 && (
                <section className={styles.panelGroup} aria-label={t("srch.suggest_products")}>
                  <h2>{t("srch.suggest_products")}</h2>
                  <ul className={styles.suggestList}>
                    {suggestions.products.map((p) => {
                      const name = pickText(lang, p.name_en, p.name_ar);
                      return (
                        <li key={p.name_ar}>
                          <button type="button" onClick={() => run(name)} dir="auto">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="m19 19-3.5-3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
                            {name}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              {suggestions.stores.length > 0 && (
                <section className={styles.panelGroup} aria-label={t("srch.suggest_stores")}>
                  <h2>{t("srch.suggest_stores")}</h2>
                  <ul className={styles.suggestList}>
                    {suggestions.stores.map((s) => (
                      <li key={s.slug}>
                        <Link href={`/store/${s.slug}`} onClick={() => setOpen(false)}>
                          <StoreCircle name={s.display_name} logoUrl={s.logo_url} size={26} />
                          <span dir="auto">{s.display_name}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
