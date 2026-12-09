import { ClipboardList } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { PurposeBadge } from "@/components/forms/form-bits";
import { SubmissionBadge } from "@/components/forms/internal-bits";
import { StartOwnForm } from "@/components/forms/internal-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { myForms } from "@/lib/forms/internal";
import { startAssignmentAction } from "@/app/(app)/forms/internal-actions";
import { formatDateTime } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "My forms · HRMS" };

export default function MyFormsPage(props: PageProps<"/forms/inbox">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <MyFormsContent searchParams={props.searchParams} />
    </Suspense>
  );
}

async function MyFormsContent({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fforms%2Finbox&reason=expired");
  if (!auth.permissions.has("self:form")) {
    return (
      <div className="space-y-6">
        <PageHeader title="My forms" />
        <NoAccess what="fill in forms" />
      </div>
    );
  }
  const db = getAuthRuntime().db;
  const [mine, tz, { notice }] = await Promise.all([myForms(db, auth), attendanceTimezone(db, auth), searchParams]);
  const todo = mine.assignments.filter((a) => a.status === "OPEN" && (a.submissionStatus === null || a.submissionStatus === "DRAFT" || a.submissionStatus === "CHANGES_REQUESTED"));
  const changes = mine.submissions.filter((s) => s.status === "CHANGES_REQUESTED");
  const drafts = mine.submissions.filter((s) => s.status === "DRAFT" && !s.fromAssignment);
  const sent = mine.submissions.filter((s) => s.status === "SUBMITTED" || s.status === "REVIEWED");
  const startable = mine.startable.filter((t) => t.subject === "NONE" || t.subject === "OUTLET");

  return (
    <div className="space-y-6">
      <PageHeader title="My forms" description="Audits, checks and other forms to fill in, and the ones you have sent." />
      {notice === "unavailable" && (
        <Alert tone="warning">That form could not be opened. It may have just been cancelled or given to someone else.</Alert>
      )}

      <Card>
        <CardHeader>
          <div>
            <CardTitle>To fill in</CardTitle>
            <CardDescription>Forms HR has given you, and forms sent back for changes.</CardDescription>
          </div>
        </CardHeader>
        {todo.length === 0 && changes.filter((c) => !todo.some((t) => t.submissionId === c.id)).length === 0 ? (
          <EmptyState icon={ClipboardList} title="Nothing to fill in" description="When HR gives you a form, it appears here." />
        ) : (
          <ul className="divide-y divide-border">
            {todo.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-fg">{a.title}</p>
                  <p className="mt-0.5 text-xs text-fg-muted">About {a.subjectLabel}{a.dueOn ? ` · due ${a.dueOn}` : ""}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <PurposeBadge purpose={a.purpose} />
                  {a.submissionStatus && <SubmissionBadge status={a.submissionStatus} />}
                  <form action={startAssignmentAction}>
                    <input type="hidden" name="assignmentId" value={a.id} />
                    <Button type="submit" size="sm">{a.submissionId ? "Continue" : "Start"}</Button>
                  </form>
                </div>
              </li>
            ))}
            {changes.filter((c) => !todo.some((t) => t.submissionId === c.id)).map((s) => (
              <li key={s.id}>
                <Link href={`/forms/inbox/${s.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-surface-muted">
                  <span className="text-sm font-medium text-fg">{s.number} {s.title}</span>
                  <SubmissionBadge status={s.status} needsPayment={s.needsPayment} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {(startable.length > 0 || drafts.length > 0) && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Start a form yourself</CardTitle>
              <CardDescription>Forms anyone can fill in, for example a suggestion.</CardDescription>
            </div>
          </CardHeader>
          <CardBody className="space-y-4">
            {drafts.map((d) => (
              <p key={d.id} className="text-[13px]">
                <Link href={`/forms/inbox/${d.id}`} className="font-medium text-accent hover:underline">Continue your draft: {d.title}</Link>
              </p>
            ))}
            {startable.map((t) => (
              <div key={t.id} className="flex flex-wrap items-end justify-between gap-3 border-t border-border pt-3 first:border-0 first:pt-0">
                <p className="text-sm font-medium text-fg">{t.title}</p>
                <StartOwnForm templateId={t.id} title={t.title} outlets={t.subject === "OUTLET" ? mine.outlets : null} />
              </div>
            ))}
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Sent</CardTitle>
        </CardHeader>
        {sent.length === 0 ? (
          <EmptyState icon={ClipboardList} title="Nothing sent yet" description="Forms you submit appear here with their number." />
        ) : (
          <ul className="divide-y divide-border">
            {sent.map((s) => (
              <li key={s.id}>
                <Link href={`/forms/inbox/${s.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 hover:bg-surface-muted">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{s.number} · {s.title}</p>
                    <p className="mt-0.5 text-xs text-fg-muted">About {s.subjectLabel} · {formatDateTime(s.updatedAt, tz)}</p>
                  </div>
                  <SubmissionBadge status={s.status} needsPayment={s.needsPayment} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
