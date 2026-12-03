import { ReceiptIndianRupee } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { RaiseForForm } from "@/components/forms/voucher-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Card, CardBody } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { raiseForOptions } from "@/lib/forms/vouchers";

export const metadata: Metadata = { title: "Raise a voucher for someone · HRMS" };

export default function RaiseForPage() {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <RaiseForContent />
    </Suspense>
  );
}

async function RaiseForContent() {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fvouchers%2Fnew&reason=expired");
  if (!auth.permissions.has("form:review")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Raise a voucher for someone" />
        <NoAccess what="raise vouchers for others" />
      </div>
    );
  }
  const o = await raiseForOptions(getAuthRuntime().db, auth);
  return (
    <div className="space-y-6">
      <PageHeader title="Raise a voucher for someone"
        description="For a staff member without a login. You fill it in for them; another approver decides it."
        actions={<Link href="/vouchers" className="text-[13px] font-medium text-accent hover:underline">Back to Vouchers</Link>} />
      <Card>
        {o.templates.length === 0 || o.employees.length === 0 ? (
          <EmptyState icon={ReceiptIndianRupee} title={o.templates.length === 0 ? "No voucher form is published" : "Everyone has a login"}
            description={o.templates.length === 0 ? "Publish a voucher form in the Form Builder first." : "Staff with a login raise their own vouchers from My forms."} />
        ) : (
          <CardBody><RaiseForForm templates={o.templates} employees={o.employees} outlets={o.outlets} /></CardBody>
        )}
      </Card>
    </div>
  );
}
