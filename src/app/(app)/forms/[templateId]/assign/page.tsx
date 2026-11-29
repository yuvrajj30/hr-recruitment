import { FileQuestion } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { PurposeBadge } from "@/components/forms/form-bits";
import { AssignForm } from "@/components/forms/internal-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Card, CardBody } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { assignOptions } from "@/lib/forms/internal";
import { RecruitmentError } from "@/lib/recruitment/errors";

export const metadata: Metadata = { title: "Assign a form · HRMS" };

export default function AssignPage(props: PageProps<"/forms/[templateId]/assign">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <AssignContent params={props.params} />
    </Suspense>
  );
}

async function AssignContent({ params }: { params: Promise<{ templateId: string }> }) {
  const { templateId } = await params;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/forms/${templateId}/assign`)}&reason=expired`);
  if (!auth.permissions.has("form:review")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Assign a form" />
        <NoAccess what="assign forms" />
      </div>
    );
  }
  let options = null;
  try {
    options = await assignOptions(getAuthRuntime().db, auth, templateId);
  } catch (error) {
    if (!(error instanceof RecruitmentError && error.code === "not_found")) throw error;
  }
  if (!options) {
    return (
      <div className="space-y-6">
        <PageHeader title="Assign a form" />
        <Card>
          <EmptyState icon={FileQuestion} title="This form cannot be assigned"
            description="Only published forms that HR assigns can be given to someone. Vouchers come later." />
        </Card>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <PageHeader title={`Assign: ${options.template.title}`} description="The person gets a notification and finds it under My forms."
        actions={<Link href={`/forms/${templateId}`} className="text-[13px] font-medium text-accent hover:underline">Back to the form</Link>} />
      <div><PurposeBadge purpose={options.template.purpose} /></div>
      <Card>
        <CardBody>
          <AssignForm templateId={templateId} choices={{ subject: options.template.subject, fillers: options.fillers, outlets: options.outlets, employees: options.employees }} />
        </CardBody>
      </Card>
    </div>
  );
}
