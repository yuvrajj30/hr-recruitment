import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { acceptInvitationAction, joinInvitationAction } from "@/app/invite/actions";
import { AcceptInvitationForm, JoinInvitationForm, SignOutToContinue } from "@/components/users/accept-invitation-form";
import { LogoBadge } from "@/components/brand/logo";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ROLE_LABELS } from "@/lib/auth/roles";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { BRAND } from "@/lib/brand";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { lookupInvitation, LINK_NOT_VALID } from "@/lib/users/accept";
import { roleArticle } from "@/lib/users/invitation-email";
import { invitationDelivery } from "@/lib/users/runtime";

// The page an invitation link opens. The link is emailed to the invited address and shown to nobody else, so holding
// it is what proves the email (on the test site, where links are handed over instead, the page says so).
//   * Not signed in: two paths, shown to everyone alike. "Sign in to accept" for someone who already has an account,
//     "Create your account" for someone new. The page is never told (and never says) whether the email has an account.
//   * Signed in as the invited email: one "Join" button. No password is taken here.
//   * Signed in as someone else: says so, and offers signing out.
// An invalid, expired, used or revoked link gets one neutral message.

export const metadata: Metadata = { title: { absolute: "Accept invitation" }, robots: { index: false, follow: false }, referrer: "same-origin" };

export default function InvitePage(props: PageProps<"/invite/[token]">) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-12">
      <div className="w-full max-w-[400px]">
        <Suspense fallback={<Skeleton className="h-96 rounded-[10px]" />}>
          <Invitation params={props.params} />
        </Suspense>
      </div>
    </main>
  );
}

async function Invitation({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  await connection();
  const view = await lookupInvitation(getAuthRuntime().db, token);
  if (!view) {
    return (
      <div className="text-center">
        <h1 className="text-xl font-semibold tracking-tight text-fg">Invitation not valid</h1>
        <p className="mt-2 text-sm text-fg-muted">{LINK_NOT_VALID}</p>
        <div className="mt-6">
          <Button variant="secondary" asChild>
            <Link href="/login">Go to sign in</Link>
          </Button>
        </div>
      </div>
    );
  }
  const me = await getCurrentAuth();
  const card = "space-y-4 rounded-[10px] border border-border bg-surface p-6 shadow-sm";
  return (
    <div className="space-y-6">
      <div className="text-center">
        {/* Only on the cafe's own invitations. The link lookup gives the organisation's name, not its slug. */}
        {view.organizationName === BRAND.name && <LogoBadge className="mx-auto mb-5 h-28 w-auto" />}
        <h1 className="font-display text-xl font-bold tracking-tight">Join {view.organizationName}</h1>
        <p className="mt-1 text-sm text-fg-muted">
          {view.email} has been invited as {roleArticle(ROLE_LABELS[view.role])} {ROLE_LABELS[view.role]}.
        </p>
      </div>
      {invitationDelivery().mode === "test-links" && (
        <Alert tone="warning">TEST ONLY: on this test site invitation links are handed over, not emailed, so accepting one does not prove the email address.</Alert>
      )}
      {me && me.user.email.toLowerCase() === view.email ? (
        <div className={card}>
          <p className="text-sm text-fg-muted">You are signed in as {me.user.email}. Your password stays the same.</p>
          <JoinInvitationForm action={joinInvitationAction.bind(null, token)} organizationName={view.organizationName} />
        </div>
      ) : me ? (
        <div className={card}>
          <p className="text-sm text-fg-muted">
            You are signed in as {me.user.email}, but this invitation is for {view.email}. Sign out to accept it with that email address.
          </p>
          <SignOutToContinue />
        </div>
      ) : (
        <>
          <div className={card}>
            <h2 className="text-sm font-semibold text-fg">Already have an account?</h2>
            <p className="text-sm text-fg-muted">Sign in with {view.email}, then accept the invitation. Your password stays the same.</p>
            <Button variant="secondary" asChild className="w-full">
              <Link href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}>Sign in to accept</Link>
            </Button>
          </div>
          <div className={card}>
            <h2 className="text-sm font-semibold text-fg">New here? Create your account.</h2>
            <AcceptInvitationForm action={acceptInvitationAction.bind(null, token)} email={view.email} name={view.name} />
          </div>
        </>
      )}
    </div>
  );
}
