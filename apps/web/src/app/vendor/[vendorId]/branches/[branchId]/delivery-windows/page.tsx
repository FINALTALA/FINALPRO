"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect } from "react";
import DeliveryCalendar from "@/components/branch-delivery/DeliveryCalendar";
import { loginRedirectHref } from "@/lib/loginRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";

/**
 * «التوصيل v2»: the branch's delivery calendar by date - week / month, the
 * weekly copy template and the preparation time (see DeliveryCalendar). Owner: any
 * branch, every action; the branch employee: her own branch, read only (the
 * server refuses every write from her anyway).
 */
export default function BranchDeliveryWindowsPage() {
  const params = useParams<{ vendorId: string; branchId: string }>();
  const router = useRouter();
  const hydrated = useHydrated();
  const token = useSessionToken();

  useEffect(() => {
    if (hydrated && !token) router.replace(loginRedirectHref());
  }, [hydrated, token, router]);

  if (!hydrated || !token) return <div className="skeleton" style={{ height: 320, width: "100%" }} />;
  return <DeliveryCalendar vendorId={params.vendorId} branchId={params.branchId} />;
}
