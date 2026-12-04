"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { apiErrorMessage } from "@/lib/apiErrors";
import { pickText } from "@/lib/localized";
import "@/lib/offerWizardText";
import { useTaxonomy } from "@/lib/taxonomy";
import { useLang, useT } from "@/lib/useLang";

/**
 * «سلامة تصنيف المنتجات المنشورة» - «يحتاج استكمال التصنيف»: on the owner's
 * product details page, an unclassified product (an older one taken off the
 * public pages, or one never classified) is classified HERE - its audience(s)
 * and a category of the fixed taxonomy that fits them (no free text, nothing
 * guessed) - then published again when the publish check is clear. The
 * server decides (PUT .../classification, the publish gate); this only asks.
 */
export function ClassifyProductPanel({
  vendorId,
  offerId,
  status,
  missing,
  onChanged,
}: {
  vendorId: string;
  offerId: string;
  status: string;
  /** the publish check's missing list, once classified (null = not loaded) */
  missing: string[] | null;
  onChanged: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const taxonomy = useTaxonomy();
  const [audiences, setAudiences] = useState<string[]>([]);
  const [category, setCategory] = useState("");
  const [season, setSeason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tax = taxonomy.data;
  const categories = (tax?.categories ?? []).filter((c) => audiences.length > 0 && c.audiences.some((a) => audiences.includes(a)));
  const toggle = (code: string) => {
    setAudiences((cur) => (cur.includes(code) ? cur.filter((a) => a !== code) : [...cur, code]));
    setCategory("");
  };
  const lacking = [!audiences.length && t("classify.need_audience"), !category && t("classify.need_category")].filter(Boolean) as string[];

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/vendors/${vendorId}/offers/${offerId}/classification`, {
        method: "PUT",
        body: JSON.stringify({ audiences, categories: [category], ...(season ? { season } : {}) }),
      });
      onChanged();
    } catch (err) {
      setError(apiErrorMessage(err, lang === "en" ? "en" : "ar"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="owner-card owner-classify" aria-labelledby="d-classify" data-testid="details-classify">
      <h2 id="d-classify">{t("classify.title")}</h2>
      <p>{t("classify.why")}</p>
      {error && <p className="wz-field-error" role="alert">{error}</p>}
      {!tax ? (
        <p className="muted">{taxonomy.status === "error" ? taxonomy.error : t("classify.loading")}</p>
      ) : (
        <div className="owner-classify-form">
          <fieldset>
            <legend>{t("classify.audience")}</legend>
            {tax.audiences.map((a) => (
              <label key={a.code} className="owner-classify-choice">
                <input type="checkbox" checked={audiences.includes(a.code)} onChange={() => toggle(a.code)} data-testid={`classify-audience-${a.code}`} />
                {pickText(lang, a.name_en, a.name_ar)}
              </label>
            ))}
          </fieldset>
          <label className="owner-classify-field">
            <span>{t("classify.category")}</span>
            <select value={category} disabled={audiences.length === 0} onChange={(e) => setCategory(e.target.value)} data-testid="classify-category">
              <option value="">{audiences.length === 0 ? t("classify.pick_audience_first") : t("classify.pick_category")}</option>
              {categories.map((c) => (
                <option key={c.code} value={c.code}>{pickText(lang, c.name_en, c.name_ar)}</option>
              ))}
            </select>
          </label>
          <label className="owner-classify-field">
            <span>{t("classify.season")}</span>
            <select value={season} onChange={(e) => setSeason(e.target.value)} data-testid="classify-season">
              <option value="">{t("classify.no_season")}</option>
              {tax.seasons.map((s) => (
                <option key={s.code} value={s.code}>{pickText(lang, s.name_en, s.name_ar)}</option>
              ))}
            </select>
          </label>
          {lacking.length > 0 && <p className="wz-hint" role="status">{t("classify.missing")} {lacking.join("، ")}</p>}
          <button type="button" className="button owner-primary" disabled={busy || lacking.length > 0} onClick={() => void save()} data-testid="classify-save">
            {t("classify.save")}
          </button>
        </div>
      )}
      {status === "INACTIVE" && missing && <p className="muted">{t("classify.after")}</p>}
    </section>
  );
}

/** After classifying: put it back on the public pages (the server's publish gate decides). */
export function RepublishButton({ vendorId, offerId, onDone }: { vendorId: string; offerId: string; onDone: () => void }) {
  const t = useT();
  const lang = useLang();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="owner-republish">
      <button
        type="button"
        className="button owner-primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await apiFetch(`/vendors/${vendorId}/offers/${offerId}/status`, { method: "PATCH", body: JSON.stringify({ status: "ACTIVE" }) });
            onDone();
          } catch (err) {
            setError(apiErrorMessage(err, lang === "en" ? "en" : "ar"));
          } finally {
            setBusy(false);
          }
        }}
        data-testid="details-republish"
      >
        {t("classify.republish")}
      </button>
      {error && <span className="wz-field-error" role="alert"> {error}</span>}
    </span>
  );
}

/**
 * A classified product whose colour or size was typed as free text (an older
 * product): it is not published until its options come from the list. Nothing
 * is converted for her - she rebuilds them as list options.
 */
export function UnstructuredOptionsNote() {
  const t = useT();
  return (
    <section className="owner-card owner-classify" aria-labelledby="d-options" data-testid="details-unstructured-options">
      <h2 id="d-options">{t("classify.options_title")}</h2>
      <p>{t("classify.options_why")}</p>
      <p className="wz-hint">{t("classify.options_how")}</p>
    </section>
  );
}
