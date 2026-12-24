import type { Metadata } from "next";
import { Suspense } from "react";
import { AuthLayout } from "@/components/brand/auth-layout";
import { Skeleton } from "@/components/ui/skeleton";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

// The page itself is fixed content. The form reads "?next=" and "?reason=" from the address in the browser,
// which needs a <Suspense> boundary under Cache Components.
export default function LoginPage() {
  return (
    <AuthLayout title="Staff sign in" intro="Use the email and password for your work account." footer="New here? Ask your HR manager for an invitation.">
      <Suspense fallback={<Skeleton className="h-[252px] rounded-lg" />}>
        <LoginForm />
      </Suspense>
    </AuthLayout>
  );
}
