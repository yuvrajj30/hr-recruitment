import type { ReactNode } from "react";
import { cn } from "@/lib/ui/cn";
import { BeanPrint, LogoBadge } from "./logo";

// The frame of the pages people see before they are signed in (sign in, forgot password, new password): the shop sign
// on one side, the form on the other. On a phone the sign sits on top.
export function AuthLayout({ title, intro, children, footer }: { title: string; intro?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="grid min-h-dvh grid-rows-[auto_1fr] bg-surface lg:grid-cols-2 lg:grid-rows-1">
      {/* The shop sign at night: the badge lit up on the logo's own green, the beans printed behind it. */}
      <div className="brand-panel lit-sign relative flex items-center justify-center overflow-hidden">
        <BeanPrint className="lit-sign-print" />
        <LogoBadge className="lit-sign-badge relative my-8 w-auto" />
      </div>
      <div className="flex flex-col px-6 pt-9 pb-6 sm:px-10 lg:pt-10">
        <div className="mx-auto w-full max-w-[25rem] lg:my-auto">
          <h1 className="font-display text-[1.75rem] leading-tight font-bold tracking-tight lg:text-4xl">{title}</h1>
          {intro && <div className="mt-2 text-[15px] text-fg-muted">{intro}</div>}
          <div className="mt-8">{children}</div>
          {footer && <div className="mt-7 border-t border-border pt-5 text-sm text-fg-muted">{footer}</div>}
        </div>
        <p className="mx-auto mt-auto w-full max-w-[25rem] pt-8 text-[13px] text-fg-subtle lg:mt-0">For staff only.</p>
      </div>
    </main>
  );
}

// The larger fields of these pages, plain when the browser fills them in.
export const AUTH_FIELD = "h-12! rounded-lg! px-4! text-base! autofill:shadow-[inset_0_0_0_100px_var(--surface)] autofill:[-webkit-text-fill-color:var(--fg)]";
export const AUTH_BUTTON = "h-12! w-full rounded-lg! text-base! font-semibold!";
export const authLink = (className?: string) =>
  cn("font-medium text-accent-fg underline-offset-4 hover:underline focus-visible:underline outline-none", className);
