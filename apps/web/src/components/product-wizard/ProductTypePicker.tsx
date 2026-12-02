"use client";

import { useId, useMemo, useState } from "react";
import { fill } from "@/lib/offerWizardText";
import {
  categoriesForAudience,
  effectiveType,
  labelOf,
  searchTypes,
  typesForAudience,
  type Audience,
} from "@/lib/productTypes";
import type { KidsGender, TaxonomyDto } from "@/lib/taxonomy";

/**
 * Phase 2: «نوع المنتج» - the unified taxonomy in the merchant's wizard.
 * One search box over the audience's product types (Arabic and English
 * names and their aliases, whatever the page language); with nothing typed,
 * the types under their categories. One tap chooses; the legacy category is
 * derived by the caller. For a kids product, the gender (girls / boys /
 * unisex) is asked only when the type can be more than one.
 */
export function ProductTypePicker({
  taxonomy,
  audience,
  productType,
  category,
  kidsGender,
  locked,
  lang,
  t,
  error,
  genderError,
  onChoose,
  onGender,
}: {
  taxonomy: TaxonomyDto | null;
  audience: Audience | null;
  productType: string | null;
  category: string | null;
  kidsGender: KidsGender | null;
  locked: boolean;
  lang: string;
  t: (k: string) => string;
  error: string | null;
  genderError: string | null;
  onChoose: (code: string) => void;
  onGender: (gender: KidsGender) => void;
}) {
  const uid = useId();
  const [query, setQuery] = useState("");
  const [changing, setChanging] = useState(false);
  const types = useMemo(() => typesForAudience(taxonomy, audience), [taxonomy, audience]);
  const chosen = effectiveType(taxonomy, productType, category);
  const chosenFits = chosen && audience ? Boolean(chosen.audiences[audience]) : false;
  const shown = useMemo(() => searchTypes(taxonomy, types, query), [taxonomy, types, query]);
  const cats = useMemo(() => (audience ? categoriesForAudience(taxonomy, audience) : []), [taxonomy, audience]);
  const catOf = (code: string) => taxonomy?.product_categories?.find((c) => c.code === code) ?? null;
  const grpOf = (code: string) => taxonomy?.groups?.find((g) => g.code === code) ?? null;
  const choose = (code: string) => {
    onChoose(code);
    setChanging(false);
    setQuery("");
  };
  const genders = (taxonomy?.kids_genders ?? []).filter((g) => chosen?.kids_genders.includes(g.code));

  const option = (code: string, name: string) => {
    const on = chosen?.code === code;
    return (
      <button
        key={code}
        type="button"
        role="radio"
        aria-checked={on}
        disabled={locked}
        className={`wz-chip${on ? " wz-chip-on" : ""}`}
        onClick={() => choose(code)}
        data-testid={`wz-type-option-${code}`}
      >
        {name}
      </button>
    );
  };

  return (
    <div className="wz-field" data-testid="wz-category" data-value={category ?? ""} data-type={chosen?.code ?? ""}>
      <span className="wz-field-label" id={`${uid}-l`}>
        {t("wz.ptype.label")} <span className="wz-req">*</span>
      </span>
      {!audience ? (
        <p className="wz-hint" data-testid="wz-category-audience-first">{t("wz.ptype.audience_first")}</p>
      ) : chosen && chosenFits && (!changing || locked) ? (
        <div className="wz-chosen">
          <span className="wz-cat-chosen" data-testid="wz-type-chosen">✓ {labelOf(chosen, lang)}</span>
          <span className="wz-hint" data-testid="wz-type-path">
            {labelOf(grpOf(chosen.group), lang)} › {labelOf(catOf(chosen.category), lang)}
          </span>
          {!locked && (
            <button type="button" className="button-link" onClick={() => setChanging(true)} data-testid="wz-type-change">
              {t("wz.ptype.change")}
            </button>
          )}
        </div>
      ) : (
        <div className="wz-cat-pick">
          <input
            type="search"
            dir="auto"
            autoComplete="off"
            aria-labelledby={`${uid}-l`}
            aria-controls={`${uid}-list`}
            placeholder={t("wz.ptype.search")}
            value={query}
            disabled={locked}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter takes the best match - «جاكيت» + Enter is enough
              if (e.key === "Enter" && query.trim() && shown.length > 0) {
                e.preventDefault();
                choose(shown[0].code);
              }
            }}
            data-testid="wz-type-search"
          />
          <div id={`${uid}-list`} role="radiogroup" aria-labelledby={`${uid}-l`} className="wz-type-list" data-testid="wz-type-list">
            {query.trim() ? (
              <div className="wz-chip-row">
                {shown.map((x) => option(x.code, `${labelOf(x, lang)} · ${labelOf(catOf(x.category), lang)}`))}
              </div>
            ) : (
              cats.map((c) => (
                <div key={c.code} className="wz-type-cat" data-testid={`wz-type-cat-${c.code}`}>
                  <span className="wz-type-cat-name">{labelOf(c, lang)}</span>
                  <div className="wz-chip-row">{types.filter((x) => x.category === c.code).map((x) => option(x.code, labelOf(x, lang)))}</div>
                </div>
              ))
            )}
          </div>
          {query.trim() !== "" && shown.length === 0 && (
            <p className="wz-hint" role="status" data-testid="wz-type-no-match">{t("wz.ptype.no_match")}</p>
          )}
          {chosen && chosenFits && changing && (
            <button type="button" className="button-link" onClick={() => { setChanging(false); setQuery(""); }} data-testid="wz-type-keep">
              {fill(t("wz.ptype.keep"), { name: labelOf(chosen, lang) })}
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="wz-field-error" role="alert">{error}</p>
      )}

      {/* Kids: girls / boys / unisex - asked only when the type can be more than one */}
      {audience === "KIDS" && chosen && chosenFits && genders.length > 0 && (
        genders.length === 1 ? (
          <p className="wz-hint" data-testid="wz-kids-gender-fixed">{fill(t("wz.kids.fixed"), { gender: labelOf(genders[0], lang) })}</p>
        ) : (
          <fieldset className="wz-field" data-testid="wz-kids-gender" data-value={kidsGender ?? ""}>
            <legend>
              {t("wz.kids.gender")} <span className="wz-req">*</span>
            </legend>
            <div className="wz-choice-row" role="radiogroup">
              {genders.map((g) => (
                <label key={g.code} className={`wz-choice${kidsGender === g.code ? " wz-choice-on" : ""}`} data-testid={`wz-kids-gender-${g.code}`}>
                  <input type="radio" name={`${uid}-gender`} checked={kidsGender === g.code} disabled={locked} onChange={() => onGender(g.code)} />
                  {labelOf(g, lang)}
                </label>
              ))}
            </div>
            <p className="wz-hint">{t("wz.kids.gender_note")}</p>
            {genderError && <p className="wz-field-error" role="alert">{genderError}</p>}
          </fieldset>
        )
      )}
    </div>
  );
}
