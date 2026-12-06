"use client";

import { useActionState, useId, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { EMPTY_FORM_STATE, type FormState } from "@/lib/recruitment/form-state";

type Action = (state: FormState, formData: FormData) => Promise<FormState>;

// The forms on an invitation page. Someone new creates their account here. Someone who already has an account signs
// in normally first and then joins with one button: this page never takes an existing account's password, and is
// never told whether the invited email has an account.

// "New here? Create your account."
export function AcceptInvitationForm({ action, email, name }: { action: Action; email: string; name: string }) {
  const [state, formAction, pending] = useActionState(action, EMPTY_FORM_STATE);
  const id = useId();
  const e = state.fieldErrors;
  return (
    <form action={formAction} noValidate className="space-y-4">
      {state.message && <Alert tone="danger">{state.message}</Alert>}
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-email`}>Email</Label>
        <Input id={`${id}-email`} value={email} readOnly disabled autoComplete="username" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-name`}>Your name</Label>
        <Input id={`${id}-name`} name="name" defaultValue={state.values?.name ?? name} maxLength={120} autoComplete="name" required aria-invalid={e.name ? true : undefined} />
        {e.name && <p className="text-xs font-medium text-danger">{e.name}</p>}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-pw`}>Choose a password</Label>
        <Input id={`${id}-pw`} name="password" type="password" autoComplete="new-password" required aria-invalid={e.password ? true : undefined} />
        <p className="text-xs text-fg-muted">At least 12 characters. Do not use your name, email or the company name.</p>
        {e.password && <p className="text-xs font-medium text-danger">{e.password}</p>}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-pw2`}>Type it again</Label>
        <Input id={`${id}-pw2`} name="confirmPassword" type="password" autoComplete="new-password" required aria-invalid={e.confirmPassword ? true : undefined} />
        {e.confirmPassword && <p className="text-xs font-medium text-danger">{e.confirmPassword}</p>}
      </div>
      <Button type="submit" loading={pending} className="w-full">
        Create my account
      </Button>
    </form>
  );
}

// Signed in as the invited person: one button, no password.
export function JoinInvitationForm({ action, organizationName }: { action: Action; organizationName: string }) {
  const [state, formAction, pending] = useActionState(action, EMPTY_FORM_STATE);
  return (
    <form action={formAction} className="space-y-4">
      {state.message && <Alert tone="danger">{state.message}</Alert>}
      <Button type="submit" loading={pending} className="w-full">
        Join {organizationName}
      </Button>
    </form>
  );
}

// Signed in as someone else: sign out, then come back to this same page.
export function SignOutToContinue() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", cache: "no-store" });
      // 401 means the session had already ended, which is also "signed out".
      if (res.ok || res.status === 401) {
        window.location.reload(); // a full page load: nothing cached for the signed-in person survives
        return;
      }
      setError("Could not sign out. Please try again.");
    } catch {
      setError("Could not sign out. Please try again.");
    }
    setBusy(false);
  }
  return (
    <div className="space-y-3">
      {error && <Alert tone="danger">{error}</Alert>}
      <Button type="button" variant="secondary" loading={busy} onClick={signOut} className="w-full">
        Sign out to continue
      </Button>
    </div>
  );
}
