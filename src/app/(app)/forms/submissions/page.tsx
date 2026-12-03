import { ClipboardList } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { PurposeBadge } from "@/components/forms/form-bits";
import { AssignmentBadge, SubmissionBadge } from "@/components/forms/internal-bits";
import { AssignmentAdmin } from "@/components/forms/internal-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Alert } from "@/components/ui/alert";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { INTERNAL_PURPOSES, type InternalPurpose, PURPOSE_LABELS } from "@/lib/forms/fields";
import { fillerOptions, internalRecords } from "@/lib/forms/internal";
import { STATUS_LABELS, SUBMISSION_STATUSES, type SubmissionStatus } from "@/lib/forms/internal-rules";
import { formatDateTime } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Form records · HRMS" };

export default function RecordsPage(props: PageProps<"/forms/submissions">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <RecordsContent searchParams={props.searchParams} />
    </Suspense>
  );
}

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

async function RecordsContent({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fforms%2Fsubmissions&reason=expired");
  if (!auth.permissions.has("form:review")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form records" />
        <NoAccess what="see form records" />
      </div>
    );
  }
  const sp = await searchParams;
  const purposeParam = one(sp.purpose);
  const statusParam = one(sp.status);
  const purpose = (INTERNAL_PURPOSES as readonly string[]).includes(purposeParam ?? "") && purposeParam !== "VOUCHER" ? (purposeParam as InternalPurpose) : undefined;
  const status = (SUBMISSION_STATUSES as readonly string[]).includes(statusParam ?? "") ? (statusParam as SubmissionStatus) : undefined;
  const db = getAuthRuntime().db;
  const [{ records, open }, tz] = await Promise.all([internalRecords(db, auth, { purpose, status }), attendanceTimezone(db, auth)]);
  // Who can take over work whose filler left.
  const unavailable = open.filter((a) => a.status === "FILLER_UNAVAILABLE");
  const fillers = unavailable.length ? await fillerOptions(db, auth) : [];

  return (
    <div className="space-y-6">
      <PageHeader title="Form records" description="Audits, supervision checks and other forms your team has filled in." />
      {one(sp.assigned) && <Alert tone="success">Assigned. The person has been told.</Alert>}

      <form className="flex flex-wrap items-end gap-3 text-[13px]" method="get">
        <label className="space-y-1">
          <span className="block font-medium text-fg-muted">Kind</span>
          <select name="purpose" defaultValue={purpose ?? ""} className="h-9 rounded-md border border-border-strong bg-surface px-2">
            <option value="">All</option>
            {INTERNAL_PURPOSES.filter((p) => p !== "VOUCHER").map((p) => <option key={p} value={p}>{PURPOSE_LABELS[p]}</option>)}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block font-medium text-fg-muted">Status</span>
          <select name="status" defaultValue={status ?? ""} className="h-9 rounded-md border border-border-strong bg-surface px-2">
            <option value="">All sent</option>
            {SUBMISSION_STATUSES.map((x) => <option key={x} value={x}>{STATUS_LABELS[x]}</option>)}
          </select>
        </label>
        <button type="submit" className="h-9 rounded-md border border-border-strong px-3 font-medium text-fg hover:bg-surface-muted">Show</button>
      </form>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>Waiting to be filled in</CardTitle>
            <CardDescription>Assigned forms not sent yet. If the person left, give the work to someone else or cancel it.</CardDescription>
          </div>
        </CardHeader>
        {open.length === 0 ? (
          <EmptyState icon={ClipboardList} title="Nothing waiting" description="Assign a published form from the Form Builder." />
        ) : (
          <ul className="divide-y divide-border">
            {open.map((a) => (
              <li key={a.id} className="space-y-3 px-5 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{a.title}</p>
                    <p className="mt-0.5 text-xs text-fg-muted">{a.filler} · about {a.subjectLabel}{a.dueOn ? ` · due ${a.dueOn}` : ""}</p>
                    {a.submissionId && (
                      <Link href={`/forms/submissions/${a.submissionId}`} className="text-xs font-medium text-accent hover:underline">See the draft</Link>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <PurposeBadge purpose={a.purpose} />
                    <AssignmentBadge status={a.status} />
                  </div>
                </div>
                <AssignmentAdmin assignmentId={a.id} unavailable={a.status === "FILLER_UNAVAILABLE"} fillers={fillers} />
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Records</CardTitle>
        </CardHeader>
        {records.length === 0 ? (
          <EmptyState icon={ClipboardList} title="No records" description="Forms appear here once they are sent." />
        ) : (
          <ul className="divide-y divide-border">
            {records.map((r) => (
              <li key={r.id}>
                <Link href={`/forms/submissions/${r.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-surface-muted">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{r.number ?? "Draft"} · {r.title}</p>
                    <p className="mt-0.5 text-xs text-fg-muted">
                      About {r.subjectLabel}{r.raisedBy ? ` · by ${r.raisedBy}` : ""} · {formatDateTime(r.updatedAt, tz)}{r.revision > 1 ? ` · revision ${r.revision}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <PurposeBadge purpose={r.purpose} />
                    <SubmissionBadge status={r.status} />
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
