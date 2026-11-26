"use client";

import { useState } from "react";
import MediaDialog from "@/components/store-reels/MediaDialog";
import { REPORT_REASONS, errorCode, reportContent, type MediaKind, type ReportReason } from "@/lib/storeMedia";
import { useSessionToken } from "@/lib/useSession";
import { useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./storeStories.css";

/** «إبلاغ» - a signed-in shopper reports a reel / story to the platform team. */
export default function ReportButton({
  kind,
  id,
  tone = "light",
  onOpenChange,
}: {
  kind: MediaKind;
  id: string;
  tone?: "light" | "dark";
  /** The story viewer pauses while the form is open. */
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const token = useSessionToken();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ReportReason>("INAPPROPRIATE");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!token) return null;

  const toggle = (on: boolean) => {
    setOpen(on);
    onOpenChange?.(on);
    if (on) {
      setDone(false);
      setError(null);
    }
  };

  async function send() {
    if (reason === "OTHER" && note.trim().length < 10) {
      setError(t("rp.err.REPORT_NOTE_REQUIRED"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await reportContent(kind, id, reason, note);
      setDone(true);
    } catch (err) {
      const code = errorCode(err);
      const key = `rp.err.${code}`;
      const text = t(key);
      setError(text === key ? t("srl.err.default") : text);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className={`sst-report is-${tone}`} onClick={() => toggle(true)} data-testid={`${kind}-report`}>
        {t("rp.open")}
      </button>
      {open && (
        <MediaDialog title={t("rp.title")} onClose={() => toggle(false)} busy={busy} testId="content-report">
          {done ? (
            <p className="srl-ok" role="status">{t("rp.sent")}</p>
          ) : (
            <fieldset className="sst-report-reasons">
              <legend className="srl-muted">{t("rp.title")}</legend>
              {REPORT_REASONS.map((r) => (
                <label key={r}>
                  <input type="radio" name={`report-${id}`} checked={reason === r} onChange={() => setReason(r)} />
                  {t(`rp.reason.${r}`)}
                </label>
              ))}
              {reason === "OTHER" && (
                <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={3} placeholder={t("rp.note")} aria-label={t("rp.note")} />
              )}
            </fieldset>
          )}
          {error && <p className="srl-error" role="alert">{error}</p>}
          <div className="srl-dialog-actions">
            {!done && (
              <button type="button" className="button" disabled={busy} onClick={() => void send()}>
                {t("rp.send")}
              </button>
            )}
            <button type="button" className="button button-secondary" disabled={busy} onClick={() => toggle(false)}>
              {t("srl.close")}
            </button>
          </div>
        </MediaDialog>
      )}
    </>
  );
}
