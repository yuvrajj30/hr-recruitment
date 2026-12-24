"use client";

import { Eye, EyeOff } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type FormEvent, useId, useState } from "react";
import { AUTH_BUTTON, AUTH_FIELD as FIELD, authLink } from "@/components/brand/auth-layout";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { focusRing } from "@/components/ui/focus";
import { Input, Label } from "@/components/ui/input";
import {
  checkLoginInput,
  interpretLoginResponse,
  NETWORK_ERROR_MESSAGE,
  PASSWORD_RESET_MESSAGE,
  SESSION_ENDED_MESSAGE,
} from "@/lib/auth/login-messages";
import { cn } from "@/lib/ui/cn";

export function LoginForm() {
  const params = useSearchParams();
  const next = params.get("next") ?? undefined; // the server cleans this again; it is only a hint
  const reason = params.get("reason");
  const notice = reason === "expired" ? SESSION_ENDED_MESSAGE : reason === "password_reset" ? PASSWORD_RESET_MESSAGE : null;

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const emailId = useId();
  const passwordId = useId();
  const messageId = useId();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return; // a double click must not use up two sign-in attempts
    const problem = checkLoginInput(email, password);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, ...(next ? { next } : {}) }),
        credentials: "same-origin",
        cache: "no-store",
      });
      const body: unknown = await response.json().catch(() => null);
      const outcome = interpretLoginResponse(response.status, body);
      if (outcome.kind === "success") {
        // A full page load, so the new cookie is used from the very first request.
        window.location.assign(outcome.redirectTo);
        return; // stay "busy" while the browser navigates
      }
      setPassword(""); // never keep a rejected password sitting in the box
      setError(outcome.message);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    }
    setBusy(false);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-5">
      {notice && !error && <Alert tone={reason === "password_reset" ? "success" : "info"}>{notice}</Alert>}

      <div className="space-y-1.5">
        <Label htmlFor={emailId} className="text-sm!">Email address</Label>
        <Input
          id={emailId}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={busy}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? messageId : undefined}
          className={FIELD}
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <Label htmlFor={passwordId} className="text-sm!">Password</Label>
          <Link href="/forgot-password" className={authLink("text-sm")}>Forgot password?</Link>
        </div>
        <div className="relative">
          <Input
            id={passwordId}
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="current-password"
            required
            maxLength={1024}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? messageId : undefined}
            className={cn(FIELD, "pr-13!")}
          />
          <button
            type="button"
            onClick={() => setShowPassword((v) => !v)}
            aria-label="Show password"
            aria-pressed={showPassword}
            className={cn("absolute inset-y-1 right-1 grid w-10 place-items-center rounded-md text-fg-muted hover:text-fg", focusRing)}
          >
            {showPassword ? <EyeOff className="size-5" aria-hidden /> : <Eye className="size-5" aria-hidden />}
          </button>
        </div>
      </div>

      {/* The message itself has role="alert", so screen readers announce it the moment it appears. */}
      <div id={messageId}>
        {error && <Alert tone="danger">{error}</Alert>}
      </div>

      <Button type="submit" loading={busy} className={AUTH_BUTTON}>
        {busy ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
