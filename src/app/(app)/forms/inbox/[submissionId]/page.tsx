import { FileQuestion } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { PurposeBadge } from "@/components/forms/form-bits";
import { AnswersView, SubmissionBadge } from "@/components/forms/internal-bits";
import { CancelFormButton, FillForm } from "@/components/forms/internal-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Alert } from "@/components/ui/alert";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { submissionDetail, type SubmissionDetail } from "@/lib/forms/internal";
import { RecruitmentError } from "@/lib/recruitment/errors";

export const metadata: Metadata = { title: "Form · HRMS" };

export default function FillPage(props: PageProps<"/forms/inbox/[submissionId]">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <FillContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}

async function FillContent({ params, searchParams }: {
  params: Promise<{ submissionId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { submissionId } = await params;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/forms/inbox/${submissionId}`)}&reason=expired`);
  // The same permissions submissionDetail asks for, checked here so the answer is "no access", not the error page.
  if (!auth.permissions.has("self:form") && !auth.permissions.has("form:review")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form" />
        <NoAccess what="fill in or review forms" />
      </div>
    );
  }
  let s: SubmissionDetail | null = null;
  try {
    s = await submissionDetail(getAuthRuntime().db, auth, submissionId);
  } catch (error) {
    if (!(error instanceof RecruitmentError && error.code === "not_found")) throw error;
  }
  if (!s || !s.mine) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form" />
        <Card>
          <EmptyState icon={FileQuestion} title="Form not found" description="It may have been cancelled, or it is not yours." />
        </Card>
      </div>
    );
  }
  const submitted = (await searchParams).submitted;
  const editable = s.status === "DRAFT" || s.status === "CHANGES_REQUESTED";
  // A voucher may also be cancelled by the person who raised it while it waits for approval.
  const cancellable = editable || (s.purpose === "VOUCHER" && s.status === "PENDING_APPROVAL");
  const rejection = s.status === "REJECTED" ? ([...s.events].reverse().find((e) => e.kind === "REJECTED")?.note ?? null) : null;
  const latest = s.revisions.at(-1);

  return (
    <div className="space-y-6">
      <PageHeader title={s.number ? `${s.number} · ${s.title}` : s.title} description={`About ${s.subjectLabel}${s.dueOn ? ` · due ${s.dueOn}` : ""}`}
        actions={<Link href="/forms/inbox" className="text-[13px] font-medium text-accent hover:underline">Back to My forms</Link>} />
      <div className="flex flex-wrap items-center gap-2">
        <PurposeBadge purpose={s.purpose} />
        <SubmissionBadge status={s.status} needsPayment={s.needsPayment} />
      </div>
      {typeof submitted === "string" && <Alert tone="success">Submitted as {submitted}.</Alert>}
      {s.changeNote && <Alert tone="warning">{s.purpose === "VOUCHER" ? (s.needsPayment === false ? "The signer" : "The approver") : "HR"} asked for changes: “{s.changeNote}”</Alert>}
      {rejection && <Alert tone="danger">Rejected: “{rejection}”</Alert>}

      <Card>
        <CardHeader>
          <CardTitle>{editable ? "Your answers" : "What you sent"}</CardTitle>
        </CardHeader>
        <CardBody>
          {editable ? (
            <FillForm submissionId={s.id} revision={s.currentRevision} fields={s.fields} initialAnswers={s.draftAnswers}
              files={s.files.map((f) => ({ id: f.id, fieldKey: f.fieldKey, name: f.name, locked: f.firstRevision !== null }))} />
          ) : latest ? (
            <AnswersView fields={s.fields} answers={latest.answers} files={s.files} />
          ) : (
            <p className="text-[13px] text-fg-muted">This form was cancelled before it was sent.</p>
          )}
        </CardBody>
      </Card>
      {cancellable && <CancelFormButton submissionId={s.id} needReason={false} />}
    </div>
  );
}
