import "server-only";
import type { SessionTimings } from "@/lib/auth/config";
import { computeInitialDeadlines } from "@/lib/auth/deadlines";
import type { AuthContext } from "@/lib/auth/context";
import { isRoleKey, type RoleKey } from "@/lib/auth/roles";
import type { Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { validateNewPassword } from "@/lib/security/password";
import { generateSessionToken, hashToken, isWellFormedToken } from "@/lib/security/tokens";
import { conflict, invalid } from "@/lib/recruitment/errors";

// Accepting an invitation link.
//
//   * The link is emailed to the invited address and shown to nobody else (src/lib/users/members.ts), so holding it
//     proves the person controls that address. The database records that proof on the account
//     (users.email_verified_at) when an emailed invitation is accepted, on either path below. A test link (test
//     databases only) is accepted too but never counts as proof.
//   * The link holds a random token; only its SHA-256 fingerprint is looked up, through a narrow
//     database function (see the invitation_acceptance migration).
//   * New account: the person chooses their own password (same strength rules as everywhere else) and is
//     signed straight in to the organisation that invited them.
//   * Existing account: the person signs in normally first, then accepts as themselves
//     (acceptInvitationSignedIn). The invite page never takes an existing account's password, so a link is
//     not a way to guess one (migration 20261206010000_invitation_sign_in_to_join).
//   * The page is never told whether an account exists for the invited email.
//   * Expired, used, revoked and unknown links all get the same neutral answer.

export type InvitationView = {
  invitationId: string;
  organizationId: string;
  organizationName: string;
  email: string;
  name: string;
  role: RoleKey;
  expiresAt: Date;
};

export const LINK_NOT_VALID =
  "This invitation link is not valid. It may have expired, been replaced by a newer one, or already been used. Ask the person who invited you to send a new link.";

type LookupRow = {
  invitation_id: string;
  organization_id: string;
  organization_name: string;
  email: string;
  name: string;
  role_key: string;
  expires_at: Date;
};

export async function lookupInvitation(db: Db, token: unknown): Promise<InvitationView | null> {
  if (!isWellFormedToken(token)) return null;
  // The function also reports whether an account exists; that column is deliberately not read.
  const rows = await db.$queryRaw<LookupRow[]>`
    SELECT "invitation_id", "organization_id", "organization_name", "email", "name", "role_key", "expires_at" FROM "app_invitation_lookup"(${hashToken(token)})`;
  const r = rows[0];
  if (!r || !isRoleKey(r.role_key)) return null;
  return {
    invitationId: r.invitation_id,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    email: r.email,
    name: r.name,
    role: r.role_key,
    expiresAt: r.expires_at,
  };
}

export type AcceptDeps = {
  db: Db;
  now: Date;
  timings: SessionTimings;
  client: { ipAddress: string | null; userAgent: string | null };
};

export type AcceptInput = { name?: string; password: string; confirmPassword?: string };

export type Accepted = { sessionToken: string; absoluteExpiresAt: Date; organizationId: string; userId: string };

export const SIGN_IN_INSTEAD = "An account with this email address already exists. Sign in to accept the invitation.";

// Maps the database functions' refusals to messages for the person.
function refusal(error: unknown): Error | null {
  const msg = String((error as Error)?.message ?? "");
  if (msg.includes("invitation_invalid")) return invalid(LINK_NOT_VALID);
  // The email already has an account (or two invitations for the same new email were accepted at the same moment
  // and the other one created it first): the same answer whatever password was typed.
  if (msg.includes("sign_in_required") || msg.includes("users_email_key") || msg.includes("23505")) return conflict(SIGN_IN_INSTEAD);
  if (msg.includes("wrong_account")) {
    return invalid("This invitation is for a different email address. Sign out, then sign in with the invited email address or create that account.");
  }
  if (msg.includes("already_member")) return conflict("You are already a member of this organisation.");
  if (msg.includes("account_disabled")) return invalid("This account has been disabled. Ask an administrator for help.");
  if (msg.includes("not allowed")) return invalid("Your session has ended. Sign in again to accept the invitation.");
  return null;
}

// A NEW account: the person is not signed in and chooses a name and password.
export async function acceptInvitation(deps: AcceptDeps, token: unknown, input: AcceptInput): Promise<Accepted> {
  const view = await lookupInvitation(deps.db, token);
  if (!view) throw invalid(LINK_NOT_VALID);
  const tokenHash = hashToken(token as string);

  const name = (input.name ?? "").trim();
  const fieldErrors: Record<string, string> = {};
  if (name.length < 2 || name.length > 120) fieldErrors.name = "Enter your name (2 to 120 characters).";
  const check = validateNewPassword(input.password, [view.email, name, view.organizationName]);
  if (!check.ok) fieldErrors.password = check.reason;
  else if (input.password !== input.confirmPassword) fieldErrors.confirmPassword = "The two passwords do not match.";
  if (Object.keys(fieldErrors).length > 0) throw invalid("Check the highlighted fields.", fieldErrors);

  // ONE locked step in the database (security_hardening, then invitation_sign_in_to_join): it re-checks the
  // invitation and its sender, refuses an email that already has an account, stores the new account's password as a
  // bcrypt hash, adds the membership with the invited role, marks the invitation as used, creates the person's
  // session and writes the audit record. The app's database account cannot do any of these itself.
  const sessionToken = generateSessionToken();
  const { expiresAt, absoluteExpiresAt } = computeInitialDeadlines(deps.now, deps.timings);
  try {
    const [accepted] = await deps.db.$queryRaw<{ user_id: string; organization_id: string }[]>`
      SELECT "user_id", "organization_id" FROM "app_accept_invitation"(${tokenHash}, ${name}::text, ${input.password},
        ${hashToken(sessionToken)}, ${expiresAt}::timestamptz, ${absoluteExpiresAt}::timestamptz, ${deps.now}::timestamptz,
        ${deps.client.ipAddress}::text, ${deps.client.userAgent}::text)`;
    if (!accepted) throw invalid(LINK_NOT_VALID);
    return { sessionToken, absoluteExpiresAt, organizationId: accepted.organization_id, userId: accepted.user_id };
  } catch (error) {
    throw refusal(error) ?? error;
  }
}

export type SignedInAcceptDeps = Pick<AcceptDeps, "db" | "now" | "client">;

// An EXISTING account: the person has signed in normally. The database takes who they are from that session,
// checks the invitation is for their own email, adds the membership and moves the session to the new organisation.
export async function acceptInvitationSignedIn(deps: SignedInAcceptDeps, ctx: AuthContext, token: unknown): Promise<{ organizationId: string }> {
  if (!isWellFormedToken(token)) throw invalid(LINK_NOT_VALID);
  try {
    const [accepted] = await staffDb(deps.db, ctx).$queryRaw<{ organization_id: string }[]>`
      SELECT "organization_id" FROM "app_accept_invitation_as_me"(${hashToken(token)}, ${deps.now}::timestamptz,
        ${deps.client.ipAddress}::text, ${deps.client.userAgent}::text)`;
    if (!accepted) throw invalid(LINK_NOT_VALID);
    return { organizationId: accepted.organization_id };
  } catch (error) {
    throw refusal(error) ?? error;
  }
}
