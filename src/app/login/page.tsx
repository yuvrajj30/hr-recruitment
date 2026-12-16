import type { Metadata } from "next";
import { Suspense } from "react";
import { LogoBadge } from "@/components/brand/logo";
import { Skeleton } from "@/components/ui/skeleton";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

// The page itself is fixed content. The form reads "?next=" from the address in the browser,
// which needs a <Suspense> boundary under Cache Components.
export default function LoginPage() {
  return (
    <main className="grid min-h-dvh grid-rows-[auto_1fr] lg:grid-cols-[2fr_3fr] lg:grid-rows-1">
      {/* The shop front: the badge hanging on dark green. */}
      <div className="brand-panel flex items-start justify-center bg-surface lg:items-center">
        <LogoBadge className="my-6 h-36 w-auto lg:my-0 lg:h-80" />
      </div>
      <div className="mx-auto w-full max-w-[412px] px-4 py-8 lg:self-center">
        <div className="mb-6">
          <h1 className="font-display text-xl font-bold tracking-tight">Staff sign in</h1>
          <p className="mt-1 text-sm text-fg-muted">Use the email and password for your work account.</p>
        </div>
        <Suspense fallback={<Skeleton className="h-[290px] rounded-[10px]" />}>
          <LoginForm />
        </Suspense>
      </div>
    </main>
  );
}
