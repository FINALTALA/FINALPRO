"use client";

import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import StockBoard from "@/components/branch-stock/StockBoard";
import CountSessionView from "@/components/branch-stock/tools/CountSessionView";
import LossReportView from "@/components/branch-stock/tools/LossReportView";
import StockLogView from "@/components/branch-stock/tools/StockLogView";
import StockToolsBar, { STOCK_VIEWS, type StockView } from "@/components/branch-stock/tools/StockToolsBar";
import "@/components/branch-stock/branchStock.css";
import "@/components/branch-stock/tools/stockTools.css";
import { useBranchWorkspace } from "@/components/owner/BranchWorkspace";
import { loginRedirectHref } from "@/lib/loginRedirect";
import { fetchCountCurrent } from "@/lib/stockTools";
import { useHydrated, useSessionToken } from "@/lib/useSession";
import { useT } from "@/lib/useLang";

/**
 * «إدارة مخزون الفرع» (2026-11-22, v1): the branch's stock board - summary,
 * search, filters, the list, the chosen line (numbers, threshold, the safe
 * movements, its log) - see StockBoard. Owner: any branch; employee: her
 * own branch only (another branch's link shows a safe message, and the
 * server refuses it anyway). No manual sale: a sale is the cashier's.
 *
 * 2026-11-26: «أدوات المخزون» above it - the movement log + CSV, the owner's
 * loss report and the full count by scanning, each a view (`?view=`).
 */
export default function BranchStockPage() {
  const params = useParams<{ vendorId: string; branchId: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const hydrated = useHydrated();
  const token = useSessionToken();
  const t = useT();
  const ws = useBranchWorkspace(params.vendorId);
  const raw = sp.get("view");
  const view: StockView = STOCK_VIEWS.includes(raw as StockView) ? (raw as StockView) : "board";
  const [countOpen, setCountOpen] = useState(false);
  const foreign = ws.ready && !ws.isOwner && ws.ownBranchId !== null && ws.ownBranchId !== params.branchId;

  useEffect(() => {
    if (hydrated && !token) router.replace(loginRedirectHref());
  }, [hydrated, token, router]);

  const refreshCountOpen = useCallback(() => {
    if (!ws.ready || foreign) return;
    fetchCountCurrent(params.vendorId, params.branchId).then(
      (c) => setCountOpen(Boolean(c.session)),
      () => setCountOpen(false),
    );
  }, [ws.ready, foreign, params.vendorId, params.branchId]);
  useEffect(() => {
    refreshCountOpen();
  }, [refreshCountOpen, view]);

  const onView = (v: StockView) => router.replace(v === "board" ? pathname : `${pathname}?view=${v}`, { scroll: false });

  if (!hydrated || !token) return <div className="skeleton" style={{ height: 320, width: "100%" }} />;
  const bar = ws.ready && !foreign ? <StockToolsBar view={view} isOwner={ws.isOwner} countOpen={countOpen} onView={onView} /> : null;
  let body;
  if (view === "board" || foreign) body = <StockBoard vendorId={params.vendorId} branchId={params.branchId} />;
  else if (!ws.ready) body = <div className="skeleton" style={{ height: 320, width: "100%" }} />;
  else if (view === "log") body = <StockLogView vendorId={params.vendorId} branchId={params.branchId} isOwner={ws.isOwner} branches={ws.active} />;
  else if (view === "loss")
    body = ws.isOwner ? (
      <LossReportView vendorId={params.vendorId} branchId={params.branchId} branches={ws.active} />
    ) : (
      <p className="st-note" role="status" data-testid="stock-loss-owner-only">{t("st.loss.owner_only")}</p>
    );
  else body = <CountSessionView vendorId={params.vendorId} branchId={params.branchId} onChanged={refreshCountOpen} />;
  return (
    <>
      {bar}
      {body}
    </>
  );
}
