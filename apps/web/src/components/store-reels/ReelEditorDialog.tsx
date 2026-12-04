"use client";

import { useEffect, useRef, useState } from "react";
import SafeImage from "@/components/SafeImage";
import { pickText } from "@/lib/localized";
import { fmt } from "@/lib/shopText";
import {
  REEL_LIMITS,
  REEL_MAX_PRODUCTS,
  REEL_MIN_PRODUCTS,
  VIDEO_ACCEPT,
  captureVideoPoster,
  clock,
  errorCode,
  precheckVideo,
  publishReel,
  reelPickerProducts,
  setReelProducts,
  uploadMedia,
  type MediaProduct,
  type OwnerReel,
} from "@/lib/storeMedia";
import { mediaErrorText } from "@/lib/storeMediaText";
import { useLang, useT } from "@/lib/useLang";
import MediaDialog from "./MediaDialog";

/**
 * «+ إضافة ريل» (no `reel`) or «تعديل المنتجات» (`reel`). New: the video is
 * uploaded and checked by the API first (a draft exists from then on), its
 * still is captured by the browser from the local file, then 1-10 published
 * products are chosen; «حفظ كمسودة» / «حفظ ونشر».
 */
export default function ReelEditorDialog({
  vendorId,
  reel,
  onClose,
  onSaved,
}: {
  vendorId: string;
  reel: OwnerReel | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const [reelId, setReelId] = useState<string | null>(reel?.id ?? null);
  const [uploadedMs, setUploadedMs] = useState<number | null>(reel?.duration_ms ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<MediaProduct[] | null>(null);
  const [chosen, setChosen] = useState<MediaProduct[]>(reel?.products ?? []);
  const fileRef = useRef<HTMLInputElement>(null);
  const errText = (code: string) => mediaErrorText(t, code, { video: true });

  useEffect(() => {
    if (!reelId) return;
    let live = true;
    const timer = setTimeout(() => {
      reelPickerProducts(vendorId, q)
        .then((r) => live && setResults(r.items))
        .catch(() => live && setResults([]));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [vendorId, reelId, q]);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    const pre = await precheckVideo(file, REEL_LIMITS);
    if (pre) {
      setError(errText(pre));
      return;
    }
    setBusy(true);
    try {
      const created = await uploadMedia<{ id: string; duration_ms: number }>(`/vendors/${vendorId}/reels`, file, file.name || "reel.mp4");
      setReelId(created.id);
      setUploadedMs(created.duration_ms);
      // the card's still - optional: a failure only leaves the first frame
      const still = await captureVideoPoster(file);
      if (still) await uploadMedia(`/vendors/${vendorId}/reels/${created.id}/poster`, still, "poster.jpg").catch(() => null);
    } catch (err) {
      setError(errText(errorCode(err)));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function toggle(p: MediaProduct) {
    setChosen((list) => (list.some((c) => c.id === p.id) ? list.filter((c) => c.id !== p.id) : list.length >= REEL_MAX_PRODUCTS ? list : [...list, p]));
  }

  function moveUp(i: number) {
    setChosen((list) => {
      if (i <= 0) return list;
      const next = [...list];
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      return next;
    });
  }

  async function save(publish: boolean) {
    if (!reelId) return;
    setBusy(true);
    setError(null);
    try {
      await setReelProducts(vendorId, reelId, chosen.map((c) => c.id));
      if (publish) await publishReel(vendorId, reelId);
      onSaved();
    } catch (err) {
      setError(errText(errorCode(err)));
    } finally {
      setBusy(false);
    }
  }

  const name = (p: MediaProduct) => pickText(lang, p.title_en, p.title_ar);
  const editing = reel !== null;

  return (
    <MediaDialog title={editing ? t("srl.ed.title_products") : t("srl.ed.title_new")} onClose={onClose} busy={busy} testId="reel-editor" wide>
      {!editing && (
        <section className="srl-ed-step">
          <h3>{t("srl.ed.step_video")}</h3>
          <p className="srl-muted">{t("srl.limits")}</p>
          {uploadedMs !== null ? (
            <p className="srl-ok" role="status">{fmt(t("srl.ed.uploaded"), { secs: clock(uploadedMs) })}</p>
          ) : (
            <label className={`button button-secondary srl-file${busy ? " is-busy" : ""}`}>
              {busy ? t("srl.ed.uploading") : t("srl.ed.choose_video")}
              <input ref={fileRef} type="file" accept={VIDEO_ACCEPT} disabled={busy} onChange={(e) => void onFile(e.target.files?.[0])} data-testid="reel-file" />
            </label>
          )}
        </section>
      )}
      {reelId && (
        <section className="srl-ed-step">
          {!editing && <h3>{t("srl.ed.step_products")}</h3>}
          <p className="srl-muted">{t("srl.ed.products_hint")}</p>
          <h4 className="srl-ed-sub">{fmt(t("srl.ed.chosen"), { n: chosen.length })}</h4>
          {chosen.length > 0 && (
            <ol className="srl-chosen">
              {chosen.map((p, i) => (
                <li key={p.id}>
                  <span className="srl-product-img">{p.image_url ? <SafeImage src={p.image_url} alt="" /> : null}</span>
                  <span className="srl-chosen-name">
                    {name(p)}
                    {p.status && p.status !== "ACTIVE" && <small className="srl-product-note"> · {t("srl.ed.hidden_product")}</small>}
                  </span>
                  <button type="button" className="srl-icon-btn" disabled={i === 0 || busy} onClick={() => moveUp(i)} aria-label={fmt(t("srl.ed.up"), { name: name(p) })}>↑</button>
                  <button type="button" className="srl-icon-btn" disabled={busy} onClick={() => toggle(p)} aria-label={fmt(t("srl.ed.remove"), { name: name(p) })}>×</button>
                </li>
              ))}
            </ol>
          )}
          <input type="search" className="srl-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("srl.ed.search")} aria-label={t("srl.ed.search")} />
          {chosen.length >= REEL_MAX_PRODUCTS && <p className="srl-muted" role="status">{t("srl.ed.max_reached")}</p>}
          {chosen.length < REEL_MIN_PRODUCTS && <p className="srl-muted" role="status" data-testid="reel-min-two">{t("srl.ed.min_two")}</p>}
          <ul className="srl-pick" aria-busy={results === null}>
            {(results ?? []).map((p) => {
              const on = chosen.some((c) => c.id === p.id);
              return (
                <li key={p.id}>
                  <label className={`srl-pick-row${on ? " is-on" : ""}`}>
                    <input type="checkbox" checked={on} disabled={busy || (!on && chosen.length >= REEL_MAX_PRODUCTS)} onChange={() => toggle(p)} />
                    <span className="srl-product-img">{p.image_url ? <SafeImage src={p.image_url} alt="" loading="lazy" /> : null}</span>
                    <span>{name(p)}</span>
                  </label>
                </li>
              );
            })}
            {results !== null && results.length === 0 && <li className="srl-muted">{t("srl.ed.no_products")}</li>}
          </ul>
        </section>
      )}
      {error && <p className="srl-error" role="alert">{error}</p>}
      <div className="srl-dialog-actions">
        {reelId && editing && (
          <button type="button" className="button" disabled={busy || chosen.length < REEL_MIN_PRODUCTS} onClick={() => void save(false)} data-testid="reel-save">
            {t("srl.ed.save")}
          </button>
        )}
        {reelId && !editing && (
          <>
            <button type="button" className="button" disabled={busy || chosen.length < REEL_MIN_PRODUCTS} onClick={() => void save(true)} data-testid="reel-save-publish">
              {t("srl.ed.save_publish")}
            </button>
            <button type="button" className="button button-secondary" disabled={busy || chosen.length < REEL_MIN_PRODUCTS} onClick={() => void save(false)} data-testid="reel-save-draft">
              {t("srl.ed.save_draft")}
            </button>
          </>
        )}
        <button type="button" className="button button-secondary" disabled={busy} onClick={reelId && !editing ? onSaved : onClose}>
          {t("srl.close")}
        </button>
      </div>
    </MediaDialog>
  );
}
