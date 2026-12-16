import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { CandidateForm } from "@/components/forms/candidate-form";
import { Skeleton } from "@/components/ui/skeleton";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { openLink } from "@/lib/forms/candidate-link";
import { hashLinkToken } from "@/lib/forms/link-token";
import { issueFormToken, TRAP_FIELD } from "@/lib/recruitment/abuse";
import { getFileStorage } from "@/lib/recruitment/storage";
import { getClientIp } from "@/lib/security/client-ip";

// A screening form sent to a candidate (Form Builder step 4). No sign-in: holding the link is what gives access, to this
// one form only. The page names the company and the job, links the privacy notice, and shows nothing else about either.
// Headers for /f/* (next.config.ts): no Referer, no caching.

export const metadata: Metadata = { title: { absolute: "Screening form" }, robots: { index: false, follow: false }, referrer: "same-origin" };

export default function FormLinkPage(props: PageProps<"/f/[token]">) {
  return (
    <main className="flex min-h-dvh justify-center px-4 py-10">
      <div className="w-full max-w-[640px]">
        <Suspense fallback={<Skeleton className="h-96 rounded-[10px]" />}>
          <FormLink params={props.params} />
        </Suspense>
      </div>
    </main>
  );
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-16 text-center">
      <h1 className="text-xl font-semibold tracking-tight text-fg">{title}</h1>
      <p className="mx-auto mt-2 max-w-md text-sm text-fg-muted">{children}</p>
    </div>
  );
}

async function FormLink({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  await connection(); // the live database and the current time
  const rt = getAuthRuntime();
  const ip = getClientIp(await headers(), { hops: rt.trustedProxyHops, header: rt.clientIpHeader });
  const now = rt.now();
  const view = await openLink({ db: rt.db, now, storage: getFileStorage(), secret: rt.authSecret }, token, ip);
  if (view.state === "rate_limited") return <Notice title="Please wait a moment">Too many attempts from your connection. Wait a few minutes, then reload this page.</Notice>;
  if (view.state === "expired") return <Notice title="This link has expired">Ask the company that sent it for a new link if you still need one.</Notice>;
  if (view.state !== "open") {
    return <Notice title="This link isn't available">It may have been used already, cancelled or expired. Ask the company that sent it for a new link if you still need one.</Notice>;
  }
  return (
    <div className="space-y-6">
      <header>
        <p className="text-[13px] font-medium text-fg-muted">{view.organizationName} · {view.jobTitle}</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-fg">{view.formTitle}</h1>
        <p className="mt-2 text-sm text-fg-muted">
          Your answers and files go to {view.organizationName}&apos;s HR team with your application. Read how they are used and kept in
          the{" "}
          <Link href={view.privacyPath} className="font-medium text-accent-fg underline" target="_blank" rel="noreferrer">
            privacy notice
          </Link>
          . You can send this form once.
        </p>
      </header>
      <div className="rounded-[10px] border border-border bg-surface p-5">
        <CandidateForm token={token} fields={view.fields} staged={view.staged} trapField={TRAP_FIELD}
          formToken={issueFormToken(rt.authSecret, `form:${hashLinkToken(token)}`, now)} />
      </div>
    </div>
  );
}
