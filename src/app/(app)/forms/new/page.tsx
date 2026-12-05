import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { FormsNav } from "@/components/forms/form-bits";
import { TemplateDetailsForm } from "@/components/forms/template-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Card, CardBody } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentAuth } from "@/lib/auth/server-session";

export const metadata: Metadata = { title: "New form · HRMS" };

export default function NewFormPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96 w-full" />}>
      <NewFormContent />
    </Suspense>
  );
}

async function NewFormContent() {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fforms%2Fnew&reason=expired");
  if (!auth.permissions.has("form:manage")) {
    return (
      <div className="space-y-6">
        <PageHeader title="New form" />
        <NoAccess what="create forms" />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <PageHeader title="New form" description="Start with the details. You add the questions on the next page." />
      <FormsNav active="new" canManage />
      <Card>
        <CardBody>
          <TemplateDetailsForm initial={{ title: "", description: "", family: "INTERNAL", purpose: "OUTLET_AUDIT", starter: "HR_ASSIGNS", subject: "OUTLET", review: "HR_REVIEW" }} />
        </CardBody>
      </Card>
    </div>
  );
}
