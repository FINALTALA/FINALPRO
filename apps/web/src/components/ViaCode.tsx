"use client";

import { useEffect, useRef, useState } from "react";
import { fmt } from "@/lib/shopText";
import { useT } from "@/lib/useLang";
import "@/lib/viaCodeText";
import styles from "./ViaCode.module.css";

/** A VIA ID / VIA Variant ID with its copy button (the label stays the caller's). */
export default function ViaCode({ code, testId = "via-code" }: { code: string; testId?: string }) {
  const t = useT();
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  async function copy() {
    let next: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      next = "failed"; // no permission, or not a secure address
    }
    setResult(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), 2500);
  }

  return (
    <span className={styles.code}>
      <bdi dir="ltr" className={styles.value} data-testid={testId}>{code}</bdi>
      <button type="button" className={styles.copy} onClick={copy} aria-label={fmt(t("via.copy_aria"), { code })} data-testid={`${testId}-copy`}>
        {result === "copied" ? t("via.copied") : t("via.copy")}
      </button>
      <span role="status" className={result === "failed" ? styles.status : styles.hidden}>
        {result === "failed" ? t("via.copy_failed") : result === "copied" ? t("via.copied") : ""}
      </span>
    </span>
  );
}
