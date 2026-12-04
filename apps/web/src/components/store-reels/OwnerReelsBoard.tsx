"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { pickText } from "@/lib/localized";
import { fmt } from "@/lib/shopText";
import {
  convertReelToProductVideo,
  deleteReel,
  errorCode,
  hideReel,
  listOwnerReels,
  ownerMediaObjectUrl,
  publishReel,
  type OwnerReel,
} from "@/lib/storeMedia";
import { mediaErrorText } from "@/lib/storeMediaText";
import { useLang, useT } from "@/lib/useLang";
import MediaDialog from "./MediaDialog";
import ReelCard from "./ReelCard";
import ReelEditorDialog from "./ReelEditorDialog";
import StoreReelViewer, { type ViewerReel } from "./StoreReelViewer";
import "./storeReels.css";

/** Her own still of a reel that is not public (read through her session). */
function useOwnerPoster(vendorId: string, reel: OwnerReel): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const publicPoster = reel.shown_now ? reel.poster_url : null;
  useEffect(() => {
    if (publicPoster || !reel.has_poster) return;
    let made: string | null = null;
    let live = true;
    ownerMediaObjectUrl(`/vendors/${vendorId}/reels/${reel.id}/poster`)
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
  }, [vendorId, reel.id, reel.has_poster, publicPoster]);
  return publicPoster ?? url;
}

function OwnerReelCard({
  vendorId,
  reel,
  busy,
  onOpen,
  onEdit,
  onConvert,
  onPublish,
  onHide,
  onDelete,
}: {
  vendorId: string;
  reel: OwnerReel;
  busy: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onConvert: () => void;
  onPublish: () => void;
  onHide: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const poster = useOwnerPoster(vendorId, reel);
  const label = reel.products.map((p) => pickText(lang, p.title_en, p.title_ar)).join("، ") || t(`srl.status.${reel.status}`);
  return (
    <ReelCard poster={poster} video={reel.shown_now ? reel.video_url : null} durationMs={reel.duration_ms} label={label} onOpen={onOpen} testId="owner-reel-card">
      <div className="srl-card-info">
        <span className={`srl-chip is-${reel.status.toLowerCase()}${reel.shown_now ? "" : " is-off"}`}>{t(`srl.status.${reel.status}`)}</span>
        <small>{fmt(t("srl.views"), { n: reel.view_count })} · {fmt(t("srl.n_products"), { n: reel.products.length })}</small>
        {reel.hidden_reason && <small className="srl-reason">{t(`srl.reason.${reel.hidden_reason}`)}</small>}
        {reel.needs_products && (
          <p className="srl-reason" role="note" data-testid="reel-legacy-single">
            <strong>{t("srl.legacy.title")}</strong> {t("srl.legacy.hint")}
          </p>
        )}
        <div className="srl-card-actions">
          {reel.status !== "PUBLISHED" && (
            <button type="button" className="srl-link-btn" disabled={busy} onClick={onPublish} data-testid="reel-publish">
              {reel.status === "HIDDEN" ? t("srl.show_again") : t("srl.publish")}
            </button>
          )}
          {reel.status === "PUBLISHED" && (
            <button type="button" className="srl-link-btn" disabled={busy} onClick={onHide} data-testid="reel-hide">{t("srl.hide")}</button>
          )}
          <button type="button" className="srl-link-btn" disabled={busy} onClick={onEdit}>{t("srl.edit_products")}</button>
          {reel.needs_products && reel.products.length === 1 && (
            <button type="button" className="srl-link-btn" disabled={busy} onClick={onConvert} data-testid="reel-convert">{t("srl.legacy.convert")}</button>
          )}
          <button type="button" className="srl-link-btn is-danger" disabled={busy} onClick={onDelete} data-testid="reel-delete">{t("srl.delete")}</button>
        </div>
      </div>
    </ReelCard>
  );
}

/**
 * «ريلز المتجر» in the OWNER's store page (her workspace): every reel she has
 * (drafts and hidden ones too), «+ إضافة ريل», publish / hide / delete,
 * products, and her own preview in the same viewer the shoppers get.
 */
export default function OwnerReelsBoard({
  vendorId,
  slug,
  ownerExtra,
}: {
  vendorId: string;
  slug: string;
  /** Package B: totals under the products in her preview. */
  ownerExtra?: (reel: OwnerReel) => ReactNode;
}) {
  const t = useT();
  const [items, setItems] = useState<OwnerReel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ reel: OwnerReel | null } | null>(null);
  const [confirm, setConfirm] = useState<OwnerReel | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewerAt, setViewerAt] = useState<number | null>(null);

  const load = useCallback(() => {
    listOwnerReels(vendorId)
      .then((r) => {
        setItems(r.items);
        setError(null);
      })
      .catch((err) => setError(errorCode(err)));
  }, [vendorId]);
  useEffect(load, [load]);

  async function act(reel: OwnerReel, run: () => Promise<unknown>) {
    setBusyId(reel.id);
    setError(null);
    try {
      await run();
      load();
    } catch (err) {
      setError(errorCode(err));
    } finally {
      setBusyId(null);
    }
  }

  const viewerReels: ViewerReel[] = (items ?? []).map((r) => ({
    id: r.id,
    src: r.shown_now ? r.video_url : null,
    poster: r.shown_now ? r.poster_url : null,
    width: r.width,
    height: r.height,
    products: r.products,
  }));

  return (
    <section className="srl-owner" aria-labelledby="srl-owner-title" data-testid="owner-reels-board">
      <div className="srl-owner-head">
        <h2 id="srl-owner-title" className="srl-section-title">{t("srl.section")}</h2>
        <p className="srl-muted">{t("srl.limits")}</p>
      </div>
      {error && <p className="srl-error" role="alert">{mediaErrorText(t, error)}</p>}
      <div className="srl-grid">
        <button type="button" className="srl-add-card" onClick={() => setEditor({ reel: null })} data-testid="reel-add">
          <span aria-hidden="true">+</span>
          {t("srl.add").replace(/^\+\s*/, "")}
        </button>
        {(items ?? []).map((r, i) => (
          <OwnerReelCard
            key={r.id}
            vendorId={vendorId}
            reel={r}
            busy={busyId === r.id}
            onOpen={() => setViewerAt(i)}
            onEdit={() => setEditor({ reel: r })}
            onConvert={() => {
              if (window.confirm(t("srl.legacy.convert_confirm"))) void act(r, () => convertReelToProductVideo(vendorId, r.id));
            }}
            onPublish={() => void act(r, () => publishReel(vendorId, r.id))}
            onHide={() => void act(r, () => hideReel(vendorId, r.id))}
            onDelete={() => setConfirm(r)}
          />
        ))}
      </div>
      {items !== null && items.length === 0 && <p className="srl-muted srl-empty">{t("srl.empty_owner")}</p>}

      {editor && (
        <ReelEditorDialog
          vendorId={vendorId}
          reel={editor.reel}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            load();
          }}
        />
      )}
      {confirm && (
        <MediaDialog title={t("srl.delete")} onClose={() => setConfirm(null)} busy={busyId === confirm.id} testId="reel-delete-confirm">
          <p>{t("srl.delete_confirm")}</p>
          <div className="srl-dialog-actions">
            <button
              type="button"
              className="button srl-danger"
              disabled={busyId === confirm.id}
              onClick={() => {
                const r = confirm;
                void act(r, () => deleteReel(vendorId, r.id)).then(() => setConfirm(null));
              }}
            >
              {t("srl.delete_yes")}
            </button>
            <button type="button" className="button button-secondary" onClick={() => setConfirm(null)}>{t("srl.cancel")}</button>
          </div>
        </MediaDialog>
      )}
      {viewerAt !== null && items && (
        <StoreReelViewer
          reels={viewerReels}
          startIndex={viewerAt}
          slug={slug}
          onClose={() => setViewerAt(null)}
          resolveSrc={(r) => ownerMediaObjectUrl(`/vendors/${vendorId}/reels/${r.id}/video`)}
          resolvePoster={(r) => {
            const own = items.find((x) => x.id === r.id);
            return own?.has_poster ? ownerMediaObjectUrl(`/vendors/${vendorId}/reels/${r.id}/poster`) : Promise.resolve(null);
          }}
          extra={(r) => {
            const own = items.find((x) => x.id === r.id);
            if (!own) return null;
            return (
              <div className="srl-owner-stats">
                <p>{fmt(t("srl.views"), { n: own.view_count })}</p>
                {ownerExtra?.(own)}
              </div>
            );
          }}
        />
      )}
    </section>
  );
}
