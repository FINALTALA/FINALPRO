"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { MyLegalAcceptances } from "@/lib/legal";
import { useLang } from "@/lib/useLang";

/** Pages where the prompt is not shown: the store / platform workspaces and the documents themselves. */
const QUIET = [/^\/vendor(\/|$)/, /^\/admin(\/|$)/, /^\/workspaces(\/|$)/, /^\/account\/consent/, /^\/terms/, /^\/privacy/, /^\/login/, /^\/register/];

/**
 * «الموافقة على الشروط» (2026-12-04): after signing in, an account that has
 * not accepted the CURRENT version of every published platform document (an
 * older account, or a new version) sees this request on every shopping page. It
 * never blocks browsing; the server is what refuses checkout until then.
 */
export default function LegalPrompt({ token }: { token: string | null }) {
  const pathname = usePathname();
  const en = useLang() === "en";
  const [state, setState] = useState<{ token: string; required: boolean } | null>(null);
  const quiet = QUIET.some((r) => r.test(pathname));

  useEffect(() => {
    if (!token || quiet) return;
    let live = true;
    const load = () =>
      apiFetch<MyLegalAcceptances>("/customers/me/legal-acceptances")
        .then((d) => {
          if (live) setState({ token, required: d.required });
        })
        .catch(() => {
          /* a workspace tab / a lost session: nothing to ask here */
        });
    void load();
    const onAccepted = () => void load();
    window.addEventListener("finalpro:legal-accepted", onAccepted);
    return () => {
      live = false;
      window.removeEventListener("finalpro:legal-accepted", onAccepted);
    };
  }, [token, quiet]);

  if (!token || quiet || state?.token !== token || !state.required) return null;
  return (
    <div className="notice-banner legal-prompt" role="status" data-testid="legal-prompt">
      {en
        ? "There is a version of the platform's terms you haven't accepted yet - you can browse, but accept it before your next order. "
        : "لديك نسخة من شروط المنصة لم توافقي عليها بعد - يمكنك التصفح، لكن وافقي عليها قبل طلبك القادم. "}
      <Link href={`/account/consent?next=${encodeURIComponent(pathname)}`} data-testid="legal-prompt-link">
        {en ? "Review and accept" : "مراجعة وموافقة"}
      </Link>
    </div>
  );
}
