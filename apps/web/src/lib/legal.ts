"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "./api";

/**
 * «الموافقة على الشروط والخصوصية» (2026-12-04): the current versions of the
 * platform documents (the server decides them) and the shopper's own
 * acceptances. The documents' text lives on /terms and /privacy.
 */
// A document that is not published is null: no box, nothing asked. Today
// only the terms of use are published (the privacy policy has no approved
// text yet, so it is never shown or asked for until the server publishes it).
export interface LegalCurrent {
  terms: { version: string; url: string } | null;
  privacy: { version: string; url: string } | null;
}

export interface MyLegalAcceptances {
  required: boolean;
  terms: { current_version: string; accepted: boolean; url: string } | null;
  privacy: { current_version: string; accepted: boolean; url: string } | null;
}

/** The current versions (public), or null while loading / on failure. */
export function useLegalCurrent(): LegalCurrent | null {
  const [data, setData] = useState<LegalCurrent | null>(null);
  useEffect(() => {
    let live = true;
    apiFetch<LegalCurrent>("/legal/current", { auth: false })
      .then((d) => {
        if (live) setData(d);
      })
      .catch(() => {
        /* the form shows the boxes without a version - the server refuses a stale one */
      });
    return () => {
      live = false;
    };
  }, []);
  return data;
}

/** One box per published document, never pre-ticked - she ticks each herself. */
export const LEGAL_TEXT = {
  ar: {
    terms: "أوافق على شروط الاستخدام",
    privacy: "قرأتُ سياسة الخصوصية",
    read: "اقرئيها",
    required: "يجب الموافقة على ما هو مطلوب أدناه لإنشاء الحساب.",
    changed: "تغيّرت إحدى وثائق المنصة - أعيدي تحميل الصفحة ووافقي من جديد.",
  },
  en: {
    terms: "I agree to the terms of use",
    privacy: "I have read the privacy policy",
    read: "read it",
    required: "Accept what is required below to create the account.",
    changed: "A platform document changed - reload the page and accept again.",
  },
} as const;
