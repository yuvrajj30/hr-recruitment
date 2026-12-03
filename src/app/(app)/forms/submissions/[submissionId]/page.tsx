import { FileQuestion } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { PurposeBadge } from "@/components/forms/form-bits";
import { AnswersView, EventsList, SubmissionBadge } from "@/components/forms/internal-bits";
import { CancelFormButton, DecisionPanel } from "@/components/forms/internal-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { submissionDetail, type SubmissionDetail } from "@/lib/forms/internal";
import { RecruitmentError } from "@/lib/recruitment/errors";
import { formatDateTime } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Form record · HRMS" };

export default function RecordPage(props: PageProps<"/forms/submissions/[submissionId]">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <RecordContent params={props.params} />
    </Suspense>
  );
}

async function RecordContent({ params }: { params: Promise<{ submissionId: string }> }) {
  const { submissionId } = await params;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/forms/submissions/${submissionId}`)}&reason=expired`);
  if (!auth.permissions.has("form:review")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form record" />
        <NoAccess what="see form records" />
      </div>
    );
  }
  const db = getAuthRuntime().db;
  let s: SubmissionDetail | null = null;
  try {
    s = await submissionDetail(db, auth, submissionId);
  } catch (error) {
    if (!(error instanceof RecruitmentError && error.code === "not_found")) throw error;
  }
  if (!s) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form record" />
        <Card>
          <EmptyState icon={FileQuestion} title="Record not found" description="The link may be wrong." />
        </Card>
      </div>
    );
  }
  const tz = await attendanceTimezone(db, auth);
  const revisions = [...s.revisions].reverse();
  // The person who raised it or the employee it is about may not review or cancel it as HR (design D9); the person who
  // raised it cancels their own draft from My forms.
  const canDecide = s.status === "SUBMITTED" && s.review === "HR_REVIEW" && !s.ownForm;
  const canCancel = !s.ownForm && (s.status === "DRAFT" || s.status === "CHANGES_REQUESTED" || (s.status === "SUBMITTED" && s.review === "HR_REVIEW"));

  return (
    <div className="space-y-6">
      <PageHeader title={s.number ? `${s.number} · ${s.title}` : s.title}
        description={`About ${s.subjectLabel}${s.raisedBy ? ` · filled in by ${s.raisedBy}` : ""}`}
        actions={<Link href="/forms/submissions" className="text-[13px] font-medium text-accent hover:underline">Back to Form records</Link>} />
      <div className="flex flex-wrap items-center gap-2">
        <PurposeBadge purpose={s.purpose} />
        <SubmissionBadge status={s.status} />
      </div>

      {canDecide && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Review</CardTitle>
              <CardDescription>You are reviewing revision {s.currentRevision}. Someone other than the person checked and the person who filled it in must review it.</CardDescription>
            </div>
          </CardHeader>
          <CardBody>
            <DecisionPanel submissionId={s.id} revision={s.currentRevision} />
          </CardBody>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-6">
          {(s.status === "DRAFT" || s.status === "CHANGES_REQUESTED") && Object.keys(s.draftAnswers).length > 0 && (
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Draft, not sent</CardTitle>
                  <CardDescription>What the person has saved so far. It may still change.</CardDescription>
                </div>
              </CardHeader>
              <CardBody>
                <AnswersView fields={s.fields} answers={s.draftAnswers} files={s.files} />
              </CardBody>
            </Card>
          )}
          {revisions.length === 0 ? (
            <Card>
              <EmptyState icon={FileQuestion} title="Not sent yet" description="The person has not submitted this form." />
            </Card>
          ) : (
            revisions.map((r, i) => (
              <Card key={r.revision}>
                <CardHeader>
                  <div>
                    <CardTitle>{i === 0 ? `Latest answers (revision ${r.revision})` : `Revision ${r.revision}`}</CardTitle>
                    <CardDescription>Sent {formatDateTime(r.at, tz)}{r.by ? ` by ${r.by}` : ""}</CardDescription>
                  </div>
                </CardHeader>
                <CardBody>
                  <AnswersView fields={s.fields} answers={r.answers} files={s.files} />
                </CardBody>
              </Card>
            ))
          )}
        </div>
        <Card>
          <CardHeader>
            <CardTitle>History</CardTitle>
          </CardHeader>
          <CardBody className="space-y-4">
            <EventsList events={s.events} tz={tz} />
            {canCancel && <CancelFormButton submissionId={s.id} needReason />}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
