import { FileText, Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { FormsNav, PurposeBadge, StatusBadge, VersionLabel } from "@/components/forms/form-bits";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { listTemplates } from "@/lib/forms/templates";
import { formatDateTime } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Forms · HRMS" };

export default function FormsPage(props: PageProps<"/forms">) {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <FormsContent searchParams={props.searchParams} />
    </Suspense>
  );
}

async function FormsContent({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fforms&reason=expired");
  if (!auth.permissions.has("form:read")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Forms" />
        <NoAccess what="see forms" />
      </div>
    );
  }
  const archived = (await searchParams).show === "archived";
  const canManage = auth.permissions.has("form:manage");
  const db = getAuthRuntime().db;
  const [forms, tz] = await Promise.all([listTemplates(db, auth, { status: archived ? "ARCHIVED" : "ACTIVE" }), attendanceTimezone(db, auth)]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Forms"
        description="Outlet audits, supervision checks, vouchers and other forms your team fills in."
        actions={
          canManage && (
            <Button asChild>
              <Link href="/forms/new">
                <Plus aria-hidden />
                New form
              </Link>
            </Button>
          )
        }
      />
      <FormsNav active={archived ? "archived" : "list"} canManage={canManage} />
      <Card>
        {forms.length === 0 ? (
          <EmptyState icon={FileText} title={archived ? "No archived forms" : "No forms yet"}
            description={archived ? "Forms you archive appear here." : canManage ? "Create the first form, for example an opening checklist." : "HR has not created any forms yet."} />
        ) : (
          <ul className="divide-y divide-border">
            {forms.map((f) => (
              <li key={f.id}>
                <Link href={`/forms/${f.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-surface-muted">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{f.title}</p>
                    <p className="mt-0.5 text-xs text-fg-muted">
                      {f.fieldCount} field{f.fieldCount === 1 ? "" : "s"} · changed {formatDateTime(f.updatedAt, tz)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <VersionLabel current={f.currentVersion} changes={f.hasUnpublishedChanges} />
                    <PurposeBadge purpose={f.purpose} />
                    <StatusBadge status={f.status} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function PageSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-8 w-40" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
