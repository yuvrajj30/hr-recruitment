import "server-only";
import type { Db } from "@/lib/db";
import type { EmailSender } from "@/lib/email/sender";
import { invalid } from "@/lib/recruitment/errors";
import { logger } from "@/lib/security/logger";
import { rateAddress } from "@/lib/security/rate-address";
import { validateNewPassword } from "@/lib/security/password";
import { generateSessionToken, hashIdentifier, hashToken, isWellFormedToken } from "@/lib/security/tokens";
import { buildPasswordResetEmail } from "./password-reset-email";

// "Forgot password": a one-time link, emailed to the account's own address (migration 20261224000000_password_reset).
//
//   * The person who asks is told the same thing whatever the email: the request runs after the answer has been sent
//     (src/app/forgot-password/actions.ts), so neither the words nor the time taken show whether an account exists.
//   * The database makes the link only for an account that can sign in: none while one from the last 10 minutes still
//     works, at most 5 per account and 10 per network address (counted as for sign-in) in an hour. Only the link's
//     SHA-256 fingerprint is stored.
//   * Using the link: in ONE locked step the database re-checks it, stores the new password, closes the account's
//     links and ends ALL its sessions. The person then signs in with the new password.
//   * How the link reaches the person follows the invitation settings (src/lib/users/invitation-delivery.ts): emailed
//     for real use. On a TEST database with no email service it is printed on the server's own screen, never shown on
//     the page, so nobody can reset another person's account from the browser. With neither, no link is made.

export const RESET_MINUTES = 30;

export const RESET_LINK_NOT_VALID =
  "This link to reset your password does not work any more. It may have expired, been replaced by a newer one, or already been used. Ask for a new link.";

export type ResetDelivery = { mode: "email"; sender: EmailSender } | { mode: "test-links" } | { mode: "off" };

export type RequestResetDeps = {
  db: Db;
  now: Date;
  appOrigin: string;
  delivery: ResetDelivery;
  ipAddress: string | null;
  // Test-site output (the link). Replaceable in tests.
  printTestLink?: (line: string) => void;
};

const EMAIL_SHAPE = /^[^\s@]{1,64}@[^\s@]{1,253}$/;
export const normalizeEmail = (value: string) => value.trim().toLowerCase();
export const looksLikeEmail = (value: string) => value.length <= 254 && EMAIL_SHAPE.test(value);

// Makes and sends a link if the email belongs to an account that may have one. Says nothing either way: the caller
// shows the same answer for every email, and runs this after that answer has gone.
export async function requestPasswordReset(deps: RequestResetDeps, rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail);
  if (!looksLikeEmail(email)) return;
  if (deps.delivery.mode === "off") {
    logger.warn("password_reset.no_delivery", {}); // no email service: links cannot reach anyone
    return;
  }
  const token = generateSessionToken();
  const kind = deps.delivery.mode === "email" ? "EMAIL" : "MANUAL";
  const rows = await deps.db.$queryRaw<{ email: string; name: string }[]>`
    SELECT "email", "name" FROM "app_password_reset_request"(${email}, ${hashToken(token)}, ${kind}, ${deps.now}::timestamptz, ${rateAddress(deps.ipAddress)}::text)`;
  const account = rows[0];
  if (!account) return; // no such account, or over a limit: nothing is sent
  const link = `${deps.appOrigin.replace(/\/+$/, "")}/reset-password/${token}`;
  if (deps.delivery.mode === "test-links") {
    const print = deps.printTestLink ?? ((line: string) => console.info(line));
    print(`TEST ONLY - password reset link for ${account.email} (valid ${RESET_MINUTES} minutes): ${link}`);
    return;
  }
  try {
    await deps.delivery.sender.send(buildPasswordResetEmail({ to: account.email, name: account.name, link, minutes: RESET_MINUTES }));
  } catch (error) {
    // The link stays unused and expires by itself. Only the error's name is logged: never the address or the link.
    logger.error("password_reset.email_failed", { errorName: error instanceof Error ? error.name : typeof error });
  }
}

// For the reset page: the address the link is for, or null when it does not work (all reasons look the same).
export async function lookupPasswordReset(db: Db, token: unknown): Promise<{ email: string } | null> {
  if (!isWellFormedToken(token)) return null;
  const rows = await db.$queryRaw<{ email: string }[]>`SELECT "email" FROM "app_password_reset_lookup"(${hashToken(token)})`;
  return rows[0] ?? null;
}

export type CompleteResetDeps = {
  db: Db;
  now: Date;
  authSecret: string;
  client: { ipAddress: string | null; userAgent: string | null };
};

export type ResetInput = { password: string; confirmPassword?: string };

// Sets the new password. Afterwards every session of the account has ended; the person signs in again.
export async function completePasswordReset(deps: CompleteResetDeps, token: unknown, input: ResetInput): Promise<void> {
  const view = await lookupPasswordReset(deps.db, token);
  if (!view) throw invalid(RESET_LINK_NOT_VALID);
  const check = validateNewPassword(input.password, [view.email]);
  if (!check.ok) throw invalid("Choose a stronger password.", { password: check.reason });
  if (input.password !== input.confirmPassword) throw invalid("Check the highlighted fields.", { confirmPassword: "The two passwords do not match." });

  let email: string;
  try {
    const [row] = await deps.db.$queryRaw<{ email: string }[]>`
      SELECT "email" FROM "app_password_reset_complete"(${hashToken(token as string)}, ${input.password}, ${deps.now}::timestamptz,
        ${deps.client.ipAddress}::text, ${deps.client.userAgent}::text)`;
    if (!row) throw invalid(RESET_LINK_NOT_VALID);
    email = row.email;
  } catch (error) {
    if (String((error as Error)?.message ?? "").includes("reset_invalid")) throw invalid(RESET_LINK_NOT_VALID);
    throw error;
  }
  // Failed sign-ins for this email no longer count: the person has just proved they hold the mailbox, and an earlier
  // lock must not stop the new password from working. (The per-address limit is left alone.)
  try {
    await deps.db.authLoginAttempt.deleteMany({ where: { identifierHash: hashIdentifier(email, deps.authSecret), succeeded: false } });
  } catch (error) {
    logger.warn("password_reset.unlock_failed", { errorName: error instanceof Error ? error.name : typeof error });
  }
}
