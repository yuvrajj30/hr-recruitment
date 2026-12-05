import { Eye, FileQuestion, Send } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { FieldEditor } from "@/components/forms/field-editor";
import { FormsNav, PurposeBadge, StatusBadge, VersionLabel } from "@/components/forms/form-bits";
import { TemplateActions, TemplateDetailsForm } from "@/components/forms/template-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { REVIEW_LABELS, STARTER_LABELS, SUBJECT_LABELS } from "@/lib/forms/fields";
import { getTemplate, type TemplateDetail } from "@/lib/forms/templates";
import { RecruitmentError } from "@/lib/recruitment/errors";
import { formatDateTime } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Form · HRMS" };

export default function FormPage(props: PageProps<"/forms/[templateId]">) {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <FormContent params={props.params} />
    </Suspense>
  );
}

async function load(auth: NonNullable<Awaited<ReturnType<typeof getCurrentAuth>>>, id: string): Promise<TemplateDetail | null> {
  try {
    return await getTemplate(getAuthRuntime().db, auth, id);
  } catch (error) {
    if (error instanceof RecruitmentError && error.code === "not_found") return null;
    throw error;
  }
}

async function FormContent({ params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/forms/${templateId}`)}&reason=expired`);
  if (!auth.permissions.has("form:read")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form" />
        <NoAccess what="see forms" />
      </div>
    );
  }
  const t = await load(auth, templateId);
  if (!t) {
    return (
      <div className="space-y-6">
        <PageHeader title="Form" />
        <Card>
          <EmptyState icon={FileQuestion} title="Form not found" description="It may have been deleted, or the link is wrong." />
        </Card>
      </div>
    );
  }
  const tz = await attendanceTimezone(getAuthRuntime().db, auth);
  const canManage = auth.permissions.has("form:manage");
  const editable = canManage && t.status !== "ARCHIVED";
  const published = t.currentVersion !== null;
  const assignable = auth.permissions.has("form:review") && t.status === "PUBLISHED" && t.starter === "HR_ASSIGNS" && t.purpose !== "VOUCHER";

  return (
    <div className="space-y-6">
      <PageHeader
        title={t.title}
        description={t.description ?? undefined}
        actions={
          <div className="flex flex-wrap gap-2">
            {assignable && (
              <Button asChild>
                <Link href={`/forms/${t.id}/assign`}>
                  <Send aria-hidden />
                  Assign
                </Link>
              </Button>
            )}
            <Button asChild variant="secondary">
              <Link href={`/forms/${t.id}/preview`}>
                <Eye aria-hidden />
                Preview
              </Link>
            </Button>
          </div>
        }
      />
      <FormsNav canManage={canManage} />
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <PurposeBadge purpose={t.purpose} />
        <StatusBadge status={t.status} />
        <VersionLabel current={t.currentVersion} changes={t.hasUnpublishedChanges} />
      </div>
      {canManage && <TemplateActions templateId={t.id} status={t.status} published={published} changes={t.hasUnpublishedChanges} />}

      <Card>
        <CardHeader>
          <div>
            <CardTitle>Questions</CardTitle>
            <CardDescription>
              {editable
                ? published
                  ? "You are editing the working copy. People keep getting the published version until you publish your changes."
                  : "Add the questions, save, check the preview, then publish."
                : t.status === "ARCHIVED"
                  ? "This form is archived. Restore it to change it."
                  : "Read only."}
            </CardDescription>
          </div>
        </CardHeader>
        <CardBody>
          <FieldEditor templateId={t.id} initial={t.fields} voucher={t.purpose === "VOUCHER"} review={t.review ?? "NONE"} readOnly={!editable} publishedKeys={t.publishedKeys} />
        </CardBody>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardBody>
            {editable ? (
              <TemplateDetailsForm templateId={t.id}
                initial={{ title: t.title, description: t.description ?? "", family: t.family, purpose: t.purpose, starter: t.starter, subject: t.subject, review: t.review }} />
            ) : (
              t.starter && t.subject && t.review ? (
                <dl className="space-y-2 text-[13px]">
                  <div><dt className="text-fg-muted">Who starts it</dt><dd className="text-fg">{STARTER_LABELS[t.starter]}</dd></div>
                  <div><dt className="text-fg-muted">About</dt><dd className="text-fg">{SUBJECT_LABELS[t.subject]}</dd></div>
                  <div><dt className="text-fg-muted">Review</dt><dd className="text-fg">{REVIEW_LABELS[t.review]}</dd></div>
                </dl>
              ) : (
                <p className="text-[13px] text-fg-muted">A candidate fills it in, through a private link HR sends from the application.</p>
              )
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Published versions</CardTitle>
              <CardDescription>Each version is kept exactly as it was published.</CardDescription>
            </div>
          </CardHeader>
          <CardBody>
            {t.versions.length === 0 ? (
              <p className="text-[13px] text-fg-muted">Not published yet.</p>
            ) : (
              <ul className="divide-y divide-border text-[13px]">
                {t.versions.map((v) => (
                  <li key={v.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="text-fg">
                      Version {v.number}
                      {v.number === t.currentVersion && <span className="ml-1.5 text-xs text-success">· in use</span>}
                      <span className="block text-xs text-fg-muted">
                        {formatDateTime(v.publishedAt, tz)}
                        {v.publishedBy ? ` by ${v.publishedBy}` : ""}
                      </span>
                    </span>
                    <Link href={`/forms/${t.id}/preview?version=${v.number}`} className="font-medium text-accent hover:underline">
                      Preview
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

function PageSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-96 w-full" />
    </div>
  );
}
