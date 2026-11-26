"use client";

import { useEffect, useRef, useState } from "react";
import MediaDialog from "@/components/store-reels/MediaDialog";
import { pickText } from "@/lib/localized";
import {
  STILL_ACCEPT,
  STILL_MAX_BYTES,
  STORY_VIDEO_LIMITS,
  VIDEO_ACCEPT,
  captureVideoPoster,
  errorCode,
  precheckVideo,
  publishStory,
  reelPickerProducts,
  removeStory,
  setStoryProduct,
  uploadMedia,
  type MediaProduct,
} from "@/lib/storeMedia";
import { mediaErrorText } from "@/lib/storeMediaText";
import { useLang, useT } from "@/lib/useLang";
import "./storeStories.css";

/**
 * «إضافة قصة» (owner): an image or a short vertical video, checked by the API
 * on upload (a draft from then on), an optional published product, then
 * «نشر القصة» - it ends 24 hours later. «تجاهل» discards the draft.
 */
export default function StoryAddDialog({ vendorId, onClose, onPublished }: { vendorId: string; onClose: () => void; onPublished: () => void }) {
  const t = useT();
  const lang = useLang();
  const [draft, setDraft] = useState<{ id: string; preview: string; video: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [products, setProducts] = useState<MediaProduct[]>([]);
  const [offerId, setOfferId] = useState<string>("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!draft) return;
    let live = true;
    reelPickerProducts(vendorId, "")
      .then((r) => live && setProducts(r.items))
      .catch(() => null);
    return () => {
      live = false;
    };
  }, [vendorId, draft]);

  useEffect(() => () => {
    if (draft) URL.revokeObjectURL(draft.preview);
  }, [draft]);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    const video = file.type === "video/mp4" || /\.mp4$/i.test(file.name);
    if (video) {
      const pre = await precheckVideo(file, STORY_VIDEO_LIMITS);
      if (pre) {
        setError(mediaErrorText(t, pre, { video: true }));
        return;
      }
    } else {
      if (!STILL_ACCEPT.split(",").includes(file.type)) {
        setError(mediaErrorText(t, "UNSUPPORTED_IMAGE_TYPE"));
        return;
      }
      if (file.size > STILL_MAX_BYTES) {
        setError(mediaErrorText(t, "IMAGE_TOO_LARGE"));
        return;
      }
    }
    setBusy(true);
    try {
      const created = await uploadMedia<{ id: string }>(`/vendors/${vendorId}/stories`, file, file.name || (video ? "story.mp4" : "story.jpg"));
      if (video) {
        const still = await captureVideoPoster(file);
        if (still) await uploadMedia(`/vendors/${vendorId}/stories/${created.id}/poster`, still, "poster.jpg").catch(() => null);
      }
      setDraft({ id: created.id, preview: URL.createObjectURL(file), video });
    } catch (err) {
      setError(mediaErrorText(t, errorCode(err), { video }));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function publish() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      if (offerId) await setStoryProduct(vendorId, draft.id, offerId);
      await publishStory(vendorId, draft.id);
      onPublished();
    } catch (err) {
      setError(mediaErrorText(t, errorCode(err)));
    } finally {
      setBusy(false);
    }
  }

  async function discard() {
    if (draft) {
      setBusy(true);
      await removeStory(vendorId, draft.id).catch(() => null);
      setBusy(false);
    }
    onClose();
  }

  return (
    <MediaDialog title={t("sst.ed.title")} onClose={() => void discard()} busy={busy} testId="story-add">
      <p className="srl-muted">{t("sst.ed.hint")}</p>
      {!draft ? (
        <label className={`button button-secondary srl-file${busy ? " is-busy" : ""}`}>
          {busy ? t("sst.ed.uploading") : t("sst.ed.choose")}
          <input ref={fileRef} type="file" accept={`${STILL_ACCEPT},${VIDEO_ACCEPT}`} disabled={busy} onChange={(e) => void onFile(e.target.files?.[0])} data-testid="story-file" />
        </label>
      ) : (
        <>
          <div className="sst-ed-preview">
            {draft.video ? (
              <video src={draft.preview} muted playsInline autoPlay loop aria-hidden="true" />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={draft.preview} alt="" />
            )}
          </div>
          <label className="sst-ed-field">
            <span>{t("sst.ed.product")}</span>
            <select value={offerId} onChange={(e) => setOfferId(e.target.value)} disabled={busy} data-testid="story-product">
              <option value="">{t("sst.ed.no_product")}</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>{pickText(lang, p.title_en, p.title_ar)}</option>
              ))}
            </select>
          </label>
        </>
      )}
      {error && <p className="srl-error" role="alert">{error}</p>}
      <div className="srl-dialog-actions">
        {draft && (
          <button type="button" className="button" disabled={busy} onClick={() => void publish()} data-testid="story-publish">
            {t("sst.ed.publish")}
          </button>
        )}
        <button type="button" className="button button-secondary" disabled={busy} onClick={() => void discard()}>
          {draft ? t("sst.ed.discard") : t("srl.close")}
        </button>
      </div>
    </MediaDialog>
  );
}
