import type { Metadata } from "next";
import Link from "next/link";
import { RequestResetForm } from "@/components/auth/password-reset-forms";
import { AuthLayout, authLink } from "@/components/brand/auth-layout";
import { requestResetAction } from "./actions";

export const metadata: Metadata = { title: "Forgot password", robots: { index: false, follow: false } };

export default function ForgotPasswordPage() {
  return (
    <AuthLayout
      title="Forgot password"
      intro="Enter the email of your work account. We will email you a link to choose a new password."
      footer={
        <Link href="/login" className={authLink()}>
          Back to sign in
        </Link>
      }
    >
      <RequestResetForm action={requestResetAction} />
    </AuthLayout>
  );
}
