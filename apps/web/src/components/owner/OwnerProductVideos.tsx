"use client";

import { useCallback, useEffect, useState } from "react";
import { apiErrorMessage } from "@/lib/apiErrors";
import { deleteProductVideo, hideProductVideo, listOfferVideos, showProductVideo, type OwnerProductVideo } from "@/lib/productVideos";
import { clock } from "@/lib/storeMedia";
import { fill } from "@/lib/offerWizardText";
import "@/lib/offerWizardText";
import { useLang, useT } from "@/lib/useLang";

/**
 * «فيديوهات المنتج» on the owner's product details page: the product's
 * videos (its colours' and the shared ones), which is the «الريل الإعلاني
 * الأساسي», and the immediate actions - hide / show / delete. Adding,
 * ordering and choosing the main reel happen in «تعديل المنتج» (with the
 * images). Hiding or deleting the main reel leaves the product without one.
 */
export function OwnerProductVideos({ vendorId, offerId }: { vendorId: string; offerId: string }) {
  const t = useT();
  const lang = useLang();
  const [items, setItems] = useState<OwnerProductVideo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    listOfferVideos(vendorId, offerId)
      .then((r) => setItems(r.items))
      .catch(() => setItems([]));
  }, [vendorId, offerId]);
  useEffect(load, [load]);

  async function act(id: string, f: () => Promise<unknown>, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(id);
    setError(null);
    try {
      await f();
      load();
    } catch (err) {
      setError(apiErrorMessage(err, lang === "en" ? "en" : "ar"));
    } finally {
      setBusy(null);
    }
  }

  if (!items || items.length === 0) return null;
  return (
    <section className="owner-card" aria-labelledby="d-videos" data-testid="details-videos">
      <div className="owner-card-head">
        <h2 id="d-videos">{t("details.videos")}</h2>
      </div>
      <p className="muted">{t("details.videos_note")}</p>
      {error && <p className="wz-field-error" role="alert">{error}</p>}
      <ul className="owner-videos">
        {items.map((v, i) => (
          <li key={v.id} data-testid="details-video" data-status={v.status}>
            <span>
              {fill(t("details.video_n"), { n: i + 1 })} · {v.color_name_ar ?? t("details.video_shared")} · <bdi dir="ltr">{clock(v.duration_ms)}</bdi>
              {v.is_primary && <strong className="owner-video-primary"> · ★ {t("wz.videos.primary")}</strong>}
              {v.status === "HIDDEN" && <span className="muted"> · {t("details.video_hidden")}</span>}
            </span>
            <span className="owner-video-actions">
              {v.status === "HIDDEN" ? (
                <button type="button" className="button button-secondary" disabled={busy !== null} onClick={() => void act(v.id, () => showProductVideo(vendorId, v.id))} data-testid="details-video-show">{t("details.video_show")}</button>
              ) : (
                <button type="button" className="button button-secondary" disabled={busy !== null} onClick={() => void act(v.id, () => hideProductVideo(vendorId, v.id), v.is_primary ? t("details.video_primary_warn") : undefined)} data-testid="details-video-hide">{t("details.video_hide")}</button>
              )}
              <button type="button" className="button button-secondary" disabled={busy !== null} onClick={() => void act(v.id, () => deleteProductVideo(vendorId, v.id), v.is_primary ? t("details.video_primary_warn") : t("details.video_delete_confirm"))} data-testid="details-video-delete">{t("details.video_delete")}</button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
