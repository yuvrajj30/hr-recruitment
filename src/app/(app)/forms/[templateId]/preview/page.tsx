import { ArrowLeft, FileQuestion } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { FormRenderer } from "@/components/forms/form-renderer";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Alert } from "@/components/ui/alert";
import { Card, CardBody } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { getVersionFields } from "@/lib/forms/templates";
import { RecruitmentError } from "@/lib/recruitment/errors";

export const metadata: Metadata = { title: "Form preview · HRMS" };

export default function PreviewPage(props: PageProps<"/forms/[templateId]/preview">) {
  return (
    <Suspense fallback={<Skeleton className="h-96 w-full" />}>
      <PreviewContent params={props.params} searchParams={props.searchParams} />
    </Suspense>
  );
}

async function PreviewContent({ params, searchParams }: { params: Promise<{ templateId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { templateId } = await params;
  const q = await searchParams;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/forms/${templateId}/preview`)}&reason=expired`);
  if (!auth.permissions.has("form:read")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Preview" />
        <NoAccess what="see forms" />
      </div>
    );
  }
  const raw = typeof q.version === "string" && /^\d{1,6}$/.test(q.version) ? Number(q.version) : null;
  let form: Awaited<ReturnType<typeof getVersionFields>> | null = null;
  try {
    form = await getVersionFields(getAuthRuntime().db, auth, templateId, raw);
  } catch (error) {
    if (!(error instanceof RecruitmentError) || error.code !== "not_found") throw error;
  }
  const back = (
    <Link href={`/forms/${templateId}`} className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline">
      <ArrowLeft aria-hidden className="size-3.5" />
      Back to the form
    </Link>
  );
  if (!form) {
    return (
      <div className="space-y-6">
        <PageHeader title="Preview" />
        {back}
        <Card>
          <EmptyState icon={FileQuestion} title="Not found" description="That form or version does not exist." />
        </Card>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader title={form.title} description={form.label} />
      {back}
      <Alert tone="warning">Preview: this is how the form looks to the person filling it in. Nothing you enter is saved.</Alert>
      <Card>
        <CardBody>
          {form.fields.length === 0 ? <p className="text-[13px] text-fg-muted">This form has no fields yet.</p> : <FormRenderer fields={form.fields} mode="preview" />}
        </CardBody>
      </Card>
    </div>
  );
}
