import { Plus, ReceiptIndianRupee } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { SubmissionBadge } from "@/components/forms/internal-bits";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { formatRupees } from "@/lib/forms/voucher-rules";
import { type VoucherListItem, voucherQueue } from "@/lib/forms/vouchers";
import { formatDay } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Vouchers · HRMS" };

export default function VouchersPage() {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <VouchersContent />
    </Suspense>
  );
}

async function VouchersContent() {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fvouchers&reason=expired");
  if (!auth.permissions.has("voucher:approve") && !auth.permissions.has("voucher:pay")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Vouchers" />
        <NoAccess what="approve or pay vouchers" />
      </div>
    );
  }
  const q = await voucherQueue(getAuthRuntime().db, auth);
  return (
    <div className="space-y-6">
      <PageHeader title="Vouchers" description="Vouchers to approve and pay, or to sign off. Nobody decides or pays their own."
        actions={auth.permissions.has("form:review") && (
          <Button asChild variant="secondary">
            <Link href="/vouchers/new"><Plus aria-hidden />Raise for someone</Link>
          </Button>
        )} />
      <Section title="Waiting for approval or sign-off" description="Open one to see what was sent and decide." items={q.waiting} empty="Nothing is waiting." />
      <Section title="Approved, to pay" description="Record the payment once the money has gone out." items={q.toPay} empty="Nothing to pay." />
      <Section title="Done" description="Paid, signed off, rejected and cancelled vouchers (latest 100)." items={q.done} empty="No finished vouchers yet." />
    </div>
  );
}

function Section({ title, description, items, empty }: { title: string; description: string; items: VoucherListItem[]; empty: string }) {
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
      </CardHeader>
      {items.length === 0 ? (
        <EmptyState icon={ReceiptIndianRupee} title={empty} description="" />
      ) : (
        <ul className="divide-y divide-border">
          {items.map((v) => (
            <li key={v.id}>
              <Link href={`/vouchers/${v.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-surface-muted">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-fg">{v.number} · {v.amount ? formatRupees(v.amount) : "—"}</p>
                  <p className="mt-0.5 text-xs text-fg-muted">{v.requester}{v.spentOn ? ` · spent ${formatDay(v.spentOn)}` : ""}{v.revision > 1 ? ` · revision ${v.revision}` : ""}</p>
                </div>
                <div className="flex items-center gap-2">
                  {v.needsAnotherApprover && <Badge tone="warning">Needs another approver</Badge>}
                  <SubmissionBadge status={v.status} needsPayment={v.needsPayment} />
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
