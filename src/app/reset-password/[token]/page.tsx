import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { completeResetAction } from "@/app/forgot-password/actions";
import { CompleteResetForm } from "@/components/auth/password-reset-forms";
import { AuthLayout, authLink } from "@/components/brand/auth-layout";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { lookupPasswordReset, RESET_LINK_NOT_VALID } from "@/lib/auth/password-reset";

// The link from the "forgot password" email. The token stays out of other sites' logs and caches (security headers for
// /reset-password/*, src/lib/security/headers.ts).
export const metadata: Metadata = { title: "Choose a new password", robots: { index: false, follow: false }, referrer: "same-origin" };

export default function ResetPasswordPage(props: PageProps<"/reset-password/[token]">) {
  return (
    <Suspense fallback={<AuthLayout title="Choose a new password"><Skeleton className="h-[260px] rounded-lg" /></AuthLayout>}>
      <Reset params={props.params} />
    </Suspense>
  );
}

async function Reset({ params }: { params: Promise<{ token: string }> }) {
  await connection(); // checked at request time, never prerendered
  const { token } = await params;
  const view = await lookupPasswordReset(getAuthRuntime().db, token);
  const back = (
    <Link href="/login" className={authLink()}>
      Back to sign in
    </Link>
  );
  if (!view) {
    return (
      <AuthLayout title="This link does not work" footer={back}>
        <div className="space-y-5">
          <Alert tone="warning">{RESET_LINK_NOT_VALID}</Alert>
          <Link href="/forgot-password" className={authLink("text-sm")}>
            Ask for a new link
          </Link>
        </div>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout
      title="Choose a new password"
      intro={
        <>
          For <span className="font-medium text-fg">{view.email}</span>. You will be signed out on every device, then sign in with the new password.
        </>
      }
      footer={back}
    >
      <CompleteResetForm action={completeResetAction.bind(null, token)} email={view.email} />
    </AuthLayout>
  );
}
