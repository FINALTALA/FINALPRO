"use client";

import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/States";
import { apiFetch, newIdempotencyKey } from "@/lib/api";
import { apiErrorMessage } from "@/lib/apiErrors";
import "@/lib/returnsCycleText";
import { useLang, useT } from "@/lib/useLang";

const MAX = 200;

/**
 * «دورة الإرجاعات V1» (2026-11-26): the branch's street address inside
 * «إعدادات الفرع» - shown, with the opening hours, to a shopper who returns
 * a piece to this branch. Owner only (the page and the API).
 */
export default function BranchAddressSection({ vendorId, branchId }: { vendorId: string; branchId: string }) {
  const t = useT();
  const lang = useLang();
  const url = `/vendors/${vendorId}/branches/${branchId}/address`;
  const [loaded, setLoaded] = useState(false);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [tooLong, setTooLong] = useState(false);
  const [notice, setNotice] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    apiFetch<{ address: string | null }>(url).then(
      (res) => {
        if (!alive) return;
        setAddress(res.address ?? "");
        setLoaded(true);
      },
      (err: unknown) => {
        if (alive) setError(err);
      },
    );
    return () => {
      alive = false;
    };
  }, [url]);

  async function save() {
    setError(null);
    setNotice(false);
    if (address.trim().length > MAX) return setTooLong(true);
    setSaving(true);
    try {
      await apiFetch(url, { method: "PUT", body: { address: address.trim() || null }, idempotencyKey: newIdempotencyKey("branch-address") });
      setNotice(true);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="br-card br-min" aria-labelledby="br-addr-title" data-testid="br-address">
      <h2 id="br-addr-title">{t("rb.v1.addr.title")}</h2>
      <p className="muted br-min-lead">{t("rb.v1.addr.hint")}</p>
      {error !== null && <ErrorBanner message={apiErrorMessage(error, lang)} />}
      {!loaded && error === null && <div className="skeleton" style={{ height: 44, width: "100%", maxWidth: 420 }} />}
      {loaded && (
        <form
          className="br-min-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="field br-min-field">
            <label htmlFor="br-addr-input">{t("rb.v1.addr.title")}</label>
            <input
              id="br-addr-input"
              dir="auto"
              maxLength={MAX}
              value={address}
              placeholder={t("rb.v1.addr.placeholder")}
              aria-invalid={tooLong || undefined}
              onChange={(e) => {
                setAddress(e.target.value);
                setTooLong(false);
                setNotice(false);
              }}
              data-testid="br-address-input"
            />
            {tooLong && <p className="error-text" role="alert">{t("rb.v1.addr.too_long")}</p>}
          </div>
          <button type="submit" className="button" disabled={saving} aria-busy={saving} data-testid="br-address-save">
            {t("rb.v1.addr.save")}
          </button>
          {notice && (
            <span className="muted" role="status" data-testid="br-address-saved">
              {t("rb.v1.addr.saved")}
            </span>
          )}
        </form>
      )}
    </section>
  );
}
