"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import "./storeReels.css";

/**
 * A real modal (native <dialog>) for the reels / stories forms: focus stays
 * inside, Escape closes (unless busy), the page behind is inert; a bottom
 * sheet on a phone (storeReels.css).
 */
export default function MediaDialog({
  title,
  onClose,
  busy,
  children,
  testId,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
  testId: string;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (d?.open) d.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`srl-dialog${wide ? " is-wide" : ""}`}
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2 id={titleId} className="srl-dialog-title">{title}</h2>
      {children}
    </dialog>
  );
}
