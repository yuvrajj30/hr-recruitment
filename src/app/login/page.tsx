import type { Metadata } from "next";
import { Suspense } from "react";
import { BeanPrint, LogoBadge } from "@/components/brand/logo";
import { Skeleton } from "@/components/ui/skeleton";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

// The page itself is fixed content. The form reads "?next=" from the address in the browser,
// which needs a <Suspense> boundary under Cache Components.
export default function LoginPage() {
  return (
    <main className="grid min-h-dvh grid-rows-[auto_1fr] bg-surface lg:grid-cols-2 lg:grid-rows-1">
      {/* The shop sign at night: the badge lit up on the logo's own green, the beans printed behind it. */}
      <div className="brand-panel lit-sign relative flex items-center justify-center overflow-hidden">
        <BeanPrint className="lit-sign-print" />
        <LogoBadge className="lit-sign-badge relative my-8 w-auto" />
      </div>
      <div className="flex flex-col px-6 pt-9 pb-6 sm:px-10 lg:pt-10">
        <div className="mx-auto w-full max-w-[25rem] lg:my-auto">
          <h1 className="font-display text-[1.75rem] leading-tight font-bold tracking-tight lg:text-4xl">Staff sign in</h1>
          <p className="mt-2 text-[15px] text-fg-muted">Use the email and password for your work account.</p>
          <div className="mt-8">
            <Suspense fallback={<Skeleton className="h-[252px] rounded-lg" />}>
              <LoginForm />
            </Suspense>
          </div>
          <p className="mt-7 border-t border-border pt-5 text-sm text-fg-muted">
            New here? Ask your HR manager for an invitation. Forgot your password? Tell them, so it can be reset.
          </p>
        </div>
        <p className="mx-auto mt-auto w-full max-w-[25rem] pt-8 text-[13px] text-fg-subtle lg:mt-0">For staff only.</p>
      </div>
    </main>
  );
}
