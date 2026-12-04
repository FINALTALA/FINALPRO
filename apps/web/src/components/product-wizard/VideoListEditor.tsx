"use client";

import { useEffect, useState } from "react";
import { apiErrorMessage } from "@/lib/apiErrors";
import { uploadProductVideo } from "@/lib/productVideos";
import { ownerMediaObjectUrl, VIDEO_ACCEPT } from "@/lib/storeMedia";

/**
 * «فيديوهات المنتج»: one list of product videos inside the product entry -
 * a colour's own videos, or the ones shared by every colour. Uploaded once
 * here; the draft keeps their ids. One video of the whole product may be its
 * «الريل الإعلاني الأساسي» (`primary`, shared by every list of the product).
 */
export function VideoListEditor({
  vendorId,
  ids,
  max,
  title,
  onChange,
  primary,
  onPrimary,
  t,
  lang,
  testid,
}: {
  vendorId: string;
  ids: string[];
  max: number;
  title: string;
  onChange: (f: (ids: string[]) => string[]) => void;
  primary: string | null;
  onPrimary: (id: string | null) => void;
  t: (k: string) => string;
  lang: string;
  testid: string;
}) {
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function add(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    const list = Array.from(files).slice(0, Math.max(0, max - ids.length));
    if (list.length < files.length) setError(t("wz.videos.limit"));
    for (const file of list) {
      setBusy((b) => b + 1);
      try {
        const up = await uploadProductVideo(vendorId, file);
        onChange((cur) => (cur.length < max && !cur.includes(up.id) ? [...cur, up.id] : cur));
      } catch (err) {
        const code = (err as { code?: string }).code;
        setError(code === "VIDEO_NOT_SUPPORTED" ? t("wz.videos.not_supported") : apiErrorMessage(err, lang === "en" ? "en" : "ar"));
      } finally {
        setBusy((b) => b - 1);
      }
    }
  }

  const move = (i: number, d: number) =>
    onChange((cur) => {
      const j = i + d;
      if (j < 0 || j >= cur.length) return cur;
      const next = cur.slice();
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  return (
    <div className="wz-videos" data-testid={testid}>
      <div className="wz-color-card-head">
        <span>{title}</span>
        <span className="muted">{ids.length}/{max}</span>
      </div>
      {error && <p className="wz-field-error" role="alert">{error}</p>}
      <ol className="wz-images">
        {ids.map((id, i) => (
          <li key={id} className="wz-image wz-video" data-testid={`${testid}-video`}>
            <OwnerPoster vendorId={vendorId} id={id} label={`${title} ${i + 1}`} />
            <span className="wz-video-play" aria-hidden="true">▶</span>
            {primary === id && <span className="wz-image-badge">★ {t("wz.videos.primary")}</span>}
            <div className="wz-image-tools">
              {primary === id ? (
                <button type="button" onClick={() => onPrimary(null)} data-testid={`${testid}-unprimary-${i}`}>{t("wz.videos.unprimary")}</button>
              ) : (
                <button type="button" onClick={() => onPrimary(id)} data-testid={`${testid}-primary-${i}`}>★ {t("wz.videos.make_primary")}</button>
              )}
              <button type="button" aria-label={t("wz.images.earlier")} disabled={i === 0} onClick={() => move(i, -1)}>{lang === "en" ? "←" : "→"}</button>
              <button type="button" aria-label={t("wz.images.later")} disabled={i === ids.length - 1} onClick={() => move(i, 1)}>{lang === "en" ? "→" : "←"}</button>
              <button
                type="button"
                aria-label={t("wz.videos.remove")}
                onClick={() => {
                  if (primary === id) onPrimary(null);
                  onChange((cur) => cur.filter((x) => x !== id));
                }}
                data-testid={`${testid}-remove-${i}`}
              >
                ✕
              </button>
            </div>
          </li>
        ))}
        {ids.length < max && (
          <li className="wz-image wz-image-add">
            <label>
              <input type="file" accept={VIDEO_ACCEPT} className="visually-hidden" onChange={(e) => { void add(e.target.files); e.target.value = ""; }} data-testid={`${testid}-upload`} />
              <span>{busy ? t("wz.videos.uploading") : `+ ${t("wz.videos.add")}`}</span>
            </label>
          </li>
        )}
      </ol>
    </div>
  );
}

/** The owner's still of her video (read with her session - the file may not be public yet). */
function OwnerPoster({ vendorId, id, label }: { vendorId: string; id: string; label: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    ownerMediaObjectUrl(`/vendors/${vendorId}/product-videos/${id}/poster`)
      .then((u) => {
        made = u;
        if (live) setUrl(u);
        else URL.revokeObjectURL(u);
      })
      .catch(() => null);
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [vendorId, id]);
  // eslint-disable-next-line @next/next/no-img-element
  return url ? <img src={url} alt={label} /> : <span className="wz-video-blank" role="img" aria-label={label} />;
}
