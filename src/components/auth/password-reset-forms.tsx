"use client";

import { Eye, EyeOff } from "lucide-react";
import { useActionState, useId, useState } from "react";
import { AUTH_BUTTON, AUTH_FIELD } from "@/components/brand/auth-layout";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { focusRing } from "@/components/ui/focus";
import { Input, Label } from "@/components/ui/input";
import { EMPTY_FORM_STATE, type FormState } from "@/lib/recruitment/form-state";
import { cn } from "@/lib/ui/cn";

type Action = (state: FormState, formData: FormData) => Promise<FormState>;

// Step 1: the email address. The answer is the same for every address, so it never says whether an account exists.
export function RequestResetForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, EMPTY_FORM_STATE);
  const id = useId();
  if (state.notice) {
    return (
      <div className="space-y-5">
        <Alert tone="success">{state.notice}</Alert>
        <p className="text-sm text-fg-muted">Nothing arrived? Check the address and ask again, or ask your HR manager for help.</p>
      </div>
    );
  }
  const e = state.fieldErrors;
  return (
    <form action={formAction} noValidate className="space-y-5">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-email`} className="text-sm!">Email address</Label>
        <Input
          id={`${id}-email`}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={254}
          defaultValue={state.values?.email ?? ""}
          aria-invalid={e.email ? true : undefined}
          aria-describedby={e.email ? `${id}-error` : undefined}
          className={AUTH_FIELD}
        />
        {e.email && <p id={`${id}-error`} className="text-xs font-medium text-danger">{e.email}</p>}
      </div>
      <Button type="submit" loading={pending} className={AUTH_BUTTON}>
        {pending ? "Sending…" : "Send me a link"}
      </Button>
    </form>
  );
}

function PasswordField({ id, name, label, hint, error }: { id: string; name: string; label: string; hint?: string; error?: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-sm!">{label}</Label>
      <div className="relative">
        <Input
          id={id}
          name={name}
          type={shown ? "text" : "password"}
          autoComplete="new-password"
          required
          maxLength={1024}
          aria-invalid={error ? true : undefined}
          aria-describedby={[hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined}
          className={cn(AUTH_FIELD, "pr-13!")}
        />
        <button
          type="button"
          onClick={() => setShown((v) => !v)}
          aria-label={`Show ${label.toLowerCase()}`}
          aria-pressed={shown}
          className={cn("absolute inset-y-1 right-1 grid w-10 place-items-center rounded-md text-fg-muted hover:text-fg", focusRing)}
        >
          {shown ? <EyeOff className="size-5" aria-hidden /> : <Eye className="size-5" aria-hidden />}
        </button>
      </div>
      {hint && <p id={`${id}-hint`} className="text-xs text-fg-muted">{hint}</p>}
      {error && <p id={`${id}-error`} className="text-xs font-medium text-danger">{error}</p>}
    </div>
  );
}

// Step 2: the new password, from the emailed link.
export function CompleteResetForm({ action, email }: { action: Action; email: string }) {
  const [state, formAction, pending] = useActionState(action, EMPTY_FORM_STATE);
  const id = useId();
  const e = state.fieldErrors;
  return (
    <form action={formAction} noValidate className="space-y-5">
      {state.message && <Alert tone="danger">{state.message}</Alert>}
      {/* Lets password managers save the new password under the right account. */}
      <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
      <PasswordField id={`${id}-pw`} name="password" label="New password" hint="At least 12 characters. Do not use your name or email." error={e.password} />
      <PasswordField id={`${id}-pw2`} name="confirmPassword" label="Type it again" error={e.confirmPassword} />
      <Button type="submit" loading={pending} className={AUTH_BUTTON}>
        {pending ? "Saving…" : "Save new password"}
      </Button>
    </form>
  );
}
