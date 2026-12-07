// Accepting invitations, against the DISPOSABLE test database: the service, and the two database
// functions called directly. Audit writes go to a recorder.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuditEntry } from "@/lib/auth/audit";
import { sessionTimings } from "@/lib/auth/config";
import { getAuthContext } from "@/lib/auth/context";
import type { AuthContext } from "@/lib/auth/context";
import { ROLE_PERMISSIONS, type RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { hashPassword } from "@/lib/security/password";
import { hashToken } from "@/lib/security/tokens";
import { acceptInvitation, acceptInvitationSignedIn, type AcceptDeps, lookupInvitation } from "@/lib/users/accept";
import { createInvitation, revokeInvitation, type UserDeps } from "@/lib/users/members";
import { realRoleIds } from "./roles-helper";
import { createTestSession, giveSession, purgeTestAuditRows } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const now = new Date();
const timings = sessionTimings({ SESSION_IDLE_MINUTES: 60, SESSION_ABSOLUTE_HOURS: 12, SESSION_TOUCH_INTERVAL_SECONDS: 60 });
const rnd = () => randomBytes(4).toString("hex");
const DOMAIN = "invite-test.example.test";
const GOOD = "Correct-Horse-Battery-77";

describe.skipIf(!enabled)("accepting invitations (test database)", () => {
  let owner: Db;
  let db: Db;
  let raw: Client;
  let role: Record<RoleKey, string>;
  const orgIds: string[] = [];

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 3 });
    db = createDb(runtimeUrl!, { max: 5 });
    raw = new Client({ connectionString: runtimeUrl });
    await raw.connect();
    role = await realRoleIds(owner);
  });
  afterAll(async () => {
    if (owner) {
      await owner.staffInvitation.deleteMany({ where: { organizationId: { in: orgIds } } });
      await owner.session.deleteMany({ where: { user: { email: { endsWith: `@${DOMAIN}` } } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await purgeTestAuditRows(owner, orgIds); // an accepted invitation is audited by the database itself
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
      await owner.$disconnect();
    }
    await db?.$disconnect();
    await raw?.end();
  });

  async function world() {
    const admin = await owner.user.create({ data: { email: `admin-${rnd()}@${DOMAIN}`, name: "Admin" } });
    const hrUser = await owner.user.create({ data: { email: `hr-${rnd()}@${DOMAIN}`, name: "Hari" } });
    const org = await owner.organization.create({ data: { slug: `t-${rnd()}${rnd()}`, name: "Invite Org", ownerUserId: admin.id } });
    orgIds.push(org.id);
    const saMember = await owner.organizationMember.create({ data: { organizationId: org.id, userId: admin.id, status: "ACTIVE", joinedAt: now, roles: { create: [{ roleId: role.SUPER_ADMIN }] } } });
    const hrMember = await owner.organizationMember.create({ data: { organizationId: org.id, userId: hrUser.id, status: "ACTIVE", joinedAt: now, roles: { create: [{ roleId: role.HR_MANAGER }] } } });
    const ctx = (u: typeof admin, key: RoleKey, memberId: string): AuthContext => ({
      sessionId: "00000000-0000-0000-0000-000000000000",
      user: { id: u.id, email: u.email, name: u.name, isPlatformAdmin: false },
      organization: { id: org.id, name: org.name, slug: org.slug },
      memberId, expiresAt: now, absoluteExpiresAt: now, roleKeys: [key], permissions: new Set(ROLE_PERMISSIONS[key]),
    });
    const entries: AuditEntry[] = [];
    const writeAudit = async (_db: unknown, e: AuditEntry) => void entries.push(e);
    const userDeps: UserDeps = { db, now, writeAudit, client: { ipAddress: null, userAgent: "vitest" }, appOrigin: "https://hr.example.test", delivery: { mode: "test-links" } };
    // A fresh documentation address (2001:db8::/32) per world: the sign-in limit also counts failures per address
    // (20 in 15 minutes), so a shared address would carry this file's deliberate wrong passwords into the next run.
    const ip = `2001:db8:${rnd().slice(0, 4)}:${rnd().slice(0, 4)}::${rnd().slice(0, 4)}`;
    const acceptDeps: AcceptDeps = { db, now, timings, client: { ipAddress: ip, userAgent: "vitest" } };
    // Each with a real, live session: the database works out who is asking from it.
    const sa = await giveSession(owner, ctx(admin, "SUPER_ADMIN", saMember.id));
    const hr = await giveSession(owner, ctx(hrUser, "HR_MANAGER", hrMember.id));
    const invite = async (email: string, key: RoleKey = "EMPLOYEE", by = sa) => {
      const r = await createInvitation(userDeps, by, { email, name: "Invited Person", role: key });
      return { ...r, token: r.testLink!.split("/invite/")[1]! };
    };
    return { org, admin, hrUser, hrMember, sa, hr, userDeps, acceptDeps, entries, invite };
  }

  const tokens = new Map<string, string>(); // session id -> the raw token a browser would hold
  // A normal sign-in for an existing user: a real session (in `orgId`, or in none), checked the way every request is.
  async function signIn(userId: string, orgId: string | null): Promise<AuthContext> {
    const token = await createTestSession(owner, userId, orgId);
    const r = await getAuthContext(db, token, { now, timings, touch: false });
    if (!r.ok) throw new Error(`test sign-in failed: ${r.reason}`);
    tokens.set(r.ctx.sessionId, token);
    return r.ctx;
  }
  const signedInDeps = (w: { acceptDeps: AcceptDeps }) => ({ db, now, client: w.acceptDeps.client });
  const EXISTS = /already exists.*Sign in/i;

  it("shows a valid invitation, and nothing at all for a wrong, malformed or missing token", async () => {
    const w = await world();
    const email = `new-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email, "HR_MANAGER");
    const view = await lookupInvitation(db, inv.token);
    expect(view).toMatchObject({ organizationName: "Invite Org", email, role: "HR_MANAGER" });
    // The page is told nothing about whether an account exists for this email (owner decision, 6 Dec).
    expect(view).not.toHaveProperty("accountExists");
    expect(await lookupInvitation(db, inv.token.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).toBeNull();
    expect(await lookupInvitation(db, "short")).toBeNull();
    expect(await lookupInvitation(db, undefined)).toBeNull();
  });

  it("creates a new account with the person's own password, joins them with the invited role, and signs them in", async () => {
    const w = await world();
    const email = `new-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email, "EMPLOYEE");
    const result = await acceptInvitation(w.acceptDeps, inv.token, { name: " Neha Joshi ", password: GOOD, confirmPassword: GOOD });

    const user = await owner.user.findUniqueOrThrow({ where: { email }, include: { memberships: { include: { roles: { include: { role: true } } } } } });
    expect(user).toMatchObject({ name: "Neha Joshi", status: "ACTIVE" });
    expect(user.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(user.passwordHash).not.toContain(GOOD);
    expect(user.memberships).toHaveLength(1);
    expect(user.memberships[0]).toMatchObject({ organizationId: w.org.id, status: "ACTIVE", invitedById: w.admin.id });
    expect(user.memberships[0]!.roles.map((r) => r.role.key)).toEqual(["EMPLOYEE"]);
    expect(await owner.staffInvitation.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ acceptedUserId: user.id });

    // The new session works and carries exactly the Employee's permissions.
    const ctx = await getAuthContext(db, result.sessionToken, { now, timings, touch: false });
    expect(ctx.ok && ctx.ctx.organization?.id).toBe(w.org.id);
    expect(ctx.ok && [...ctx.ctx.permissions].sort()).toEqual([...ROLE_PERMISSIONS.EMPLOYEE].sort());
    // The DATABASE writes this audit record itself, in the same step as the acceptance.
    const audit = await owner.auditLog.findMany({ where: { organizationId: w.org.id, action: "invitation.accepted" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: user.id, entityType: "staff_invitation", metadata: { role: "EMPLOYEE", newAccount: true } });
    expect(JSON.stringify(audit)).not.toContain(GOOD);
    expect(JSON.stringify(w.entries)).not.toContain(GOOD);
  });

  it("works only once, and never after it is revoked, replaced or expired", async () => {
    const w = await world();
    const email = `once-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    await acceptInvitation(w.acceptDeps, inv.token, { name: "Once", password: GOOD, confirmPassword: GOOD });
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Again", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "invalid" });
    expect(await lookupInvitation(db, inv.token)).toBeNull();

    const revoked = await w.invite(`rev-${rnd()}@${DOMAIN}`);
    await revokeInvitation(w.userDeps, w.sa, revoked.id);
    expect(await lookupInvitation(db, revoked.token)).toBeNull();

    const replacedEmail = `repl-${rnd()}@${DOMAIN}`;
    const old = await w.invite(replacedEmail);
    const fresh = await w.invite(replacedEmail);
    expect(await lookupInvitation(db, old.token)).toBeNull();
    expect(await lookupInvitation(db, fresh.token)).not.toBeNull();

    const expired = await w.invite(`exp-${rnd()}@${DOMAIN}`);
    await owner.staffInvitation.update({ where: { id: expired.id }, data: { createdAt: new Date(Date.now() - 9 * 86400_000), expiresAt: new Date(Date.now() - 1000) } });
    expect(await lookupInvitation(db, expired.token)).toBeNull();
    await expect(acceptInvitation(w.acceptDeps, expired.token, { name: "Late", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "invalid" });
  });

  it("cannot be used twice even by two clicks at the same moment", async () => {
    const w = await world();
    const inv = await w.invite(`race-${rnd()}@${DOMAIN}`);
    const attempt = () => acceptInvitation(w.acceptDeps, inv.token, { name: "Racer", password: GOOD, confirmPassword: GOOD });
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, user: { email: { startsWith: "race-" } } } })).toBe(1);
  });

  it("checks the new password and name before creating anything", async () => {
    const w = await world();
    const email = `weak-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Weak", password: "short", confirmPassword: "short" })).rejects.toMatchObject({ fieldErrors: { password: expect.any(String) } });
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Mismatch", password: GOOD, confirmPassword: `${GOOD}x` })).rejects.toMatchObject({ fieldErrors: { confirmPassword: expect.any(String) } });
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Pat", password: `${email.split("@")[0]}-Secret-1`, confirmPassword: `${email.split("@")[0]}-Secret-1` })).rejects.toMatchObject({ fieldErrors: { password: expect.any(String) } });
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ fieldErrors: { name: expect.any(String) } });
    expect(await owner.user.count({ where: { email } })).toBe(0);
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // still usable
  });

  it("refuses to create an account for an email that already has one, whatever the password, and changes nothing", async () => {
    const w = await world();
    const email = `existing-${rnd()}@${DOMAIN}`;
    const originalHash = await hashPassword(GOOD);
    await owner.user.create({ data: { email, name: "Already Here", passwordHash: originalHash } });
    const inv = await w.invite(email, "HR_MANAGER");
    // The account's real password and any other strong one get the same answer: the page cannot test a password.
    for (const password of [GOOD, "Some-Other-Strong-Pass-42"]) {
      await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Someone", password, confirmPassword: password })).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(EXISTS) });
    }
    expect(await owner.user.findUniqueOrThrow({ where: { email } })).toMatchObject({ name: "Already Here", passwordHash: originalHash });
    expect(await owner.organizationMember.findFirst({ where: { organizationId: w.org.id, user: { email } } })).toBeNull();
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // still good for signing in to accept
  });

  it("joins a signed-in person with the invited role and moves their session to the new organisation", async () => {
    const [a, b] = [await world(), await world()];
    // b's Super Admin is invited into a as an HR Manager, and signs in normally (their session is in b).
    const inv = await a.invite(b.admin.email, "HR_MANAGER");
    const me = await signIn(b.admin.id, b.org.id);
    const passwordBefore = (await owner.user.findUniqueOrThrow({ where: { id: b.admin.id } })).passwordHash;
    const joined = await acceptInvitationSignedIn(signedInDeps(a), me, inv.token);
    expect(joined.organizationId).toBe(a.org.id);

    const member = await owner.organizationMember.findFirstOrThrow({ where: { organizationId: a.org.id, userId: b.admin.id }, include: { roles: { include: { role: true } } } });
    expect(member).toMatchObject({ status: "ACTIVE", invitedById: a.admin.id });
    expect(member.roles.map((r) => r.role.key)).toEqual(["HR_MANAGER"]);
    expect(await owner.staffInvitation.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ acceptedUserId: b.admin.id });
    expect((await owner.user.findUniqueOrThrow({ where: { id: b.admin.id } })).passwordHash).toBe(passwordBefore);
    // The same session now works in a, with exactly an HR Manager's permissions; b's membership is untouched.
    expect(await owner.session.findUniqueOrThrow({ where: { id: me.sessionId } })).toMatchObject({ activeOrganizationId: a.org.id, revokedAt: null });
    const again = await getAuthContext(db, tokens.get(me.sessionId), { now, timings, touch: false });
    expect(again.ok && again.ctx.organization?.id).toBe(a.org.id);
    expect(again.ok && [...again.ctx.permissions].sort()).toEqual([...ROLE_PERMISSIONS.HR_MANAGER].sort());
    expect(await owner.organizationMember.count({ where: { organizationId: b.org.id, userId: b.admin.id, status: "ACTIVE" } })).toBe(1);
    // The database writes both audit records itself.
    const audit = await owner.auditLog.findMany({ where: { organizationId: a.org.id, actorUserId: b.admin.id }, orderBy: { action: "asc" } });
    expect(audit.map((x) => x.action)).toEqual(["auth.organization_switched", "invitation.accepted"]);
    expect(audit[0]).toMatchObject({ entityId: me.sessionId, metadata: { fromOrganizationId: b.org.id } });
    expect(audit[1]).toMatchObject({ entityId: inv.id, metadata: { role: "HR_MANAGER", newAccount: false, signedIn: true, memberId: member.id } });
    // Used once only.
    await expect(acceptInvitationSignedIn(signedInDeps(a), me, inv.token)).rejects.toMatchObject({ code: "invalid" });
  });

  it("joins a signed-in person who has no organisation yet", async () => {
    const w = await world();
    const email = `loner-${rnd()}@${DOMAIN}`;
    const user = await owner.user.create({ data: { email, name: "Loner", passwordHash: await hashPassword(GOOD) } });
    const inv = await w.invite(email);
    const me = await signIn(user.id, null);
    expect((await acceptInvitationSignedIn(signedInDeps(w), me, inv.token)).organizationId).toBe(w.org.id);
    expect(await owner.session.findUniqueOrThrow({ where: { id: me.sessionId } })).toMatchObject({ activeOrganizationId: w.org.id });
  });

  it("refuses a signed-in person whose email is not the invited one, or who is already a member", async () => {
    const [a, b] = [await world(), await world()];
    const inv = await a.invite(`someone-else-${rnd()}@${DOMAIN}`);
    const me = await signIn(b.admin.id, b.org.id);
    await expect(acceptInvitationSignedIn(signedInDeps(a), me, inv.token)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/different email/i) });
    expect(await owner.organizationMember.findFirst({ where: { organizationId: a.org.id, userId: b.admin.id } })).toBeNull();
    expect(await owner.session.findUniqueOrThrow({ where: { id: me.sessionId } })).toMatchObject({ activeOrganizationId: b.org.id });
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // still good for the right person

    // Already a member (made one behind the invitation's back): refused, nothing changes.
    const email = `member-${rnd()}@${DOMAIN}`;
    const user = await owner.user.create({ data: { email, name: "Member", passwordHash: await hashPassword(GOOD) } });
    const inv2 = await a.invite(email);
    await owner.organizationMember.create({ data: { organizationId: a.org.id, userId: user.id, status: "ACTIVE", joinedAt: now, roles: { create: [{ roleId: role.EMPLOYEE }] } } });
    const member = await signIn(user.id, a.org.id);
    await expect(acceptInvitationSignedIn(signedInDeps(a), member, inv2.token)).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses a signed-in acceptance once the session has ended or the account is disabled", async () => {
    const [a, b] = [await world(), await world()];
    // The session is ended after the page was opened: the database no longer knows who is asking.
    const inv = await a.invite(b.admin.email);
    const ended = await signIn(b.admin.id, b.org.id);
    await owner.session.update({ where: { id: ended.sessionId }, data: { revokedAt: new Date(), revokedReason: "logout" } });
    await expect(acceptInvitationSignedIn(signedInDeps(a), ended, inv.token)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/session has ended/i) });
    // The account is disabled while its session is still live.
    const inv2 = await a.invite(b.hrUser.email);
    const disabled = await signIn(b.hrUser.id, b.org.id);
    await owner.user.update({ where: { id: b.hrUser.id }, data: { status: "DISABLED" } });
    await expect(acceptInvitationSignedIn(signedInDeps(a), disabled, inv2.token)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/disabled/i) });
    expect(await owner.organizationMember.count({ where: { organizationId: a.org.id, userId: { in: [b.admin.id, b.hrUser.id] } } })).toBe(0);
    expect(await lookupInvitation(db, inv.token)).not.toBeNull();
  });

  it("a signed-in acceptance works once even with two clicks at the same moment, and never with a dead link", async () => {
    const [a, b] = [await world(), await world()];
    const inv = await a.invite(b.hrUser.email);
    const me = await signIn(b.hrUser.id, b.org.id);
    const results = await Promise.allSettled([acceptInvitationSignedIn(signedInDeps(a), me, inv.token), acceptInvitationSignedIn(signedInDeps(a), me, inv.token)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await owner.organizationMember.count({ where: { organizationId: a.org.id, userId: b.hrUser.id } })).toBe(1);

    const revoked = await a.invite(b.admin.email);
    await revokeInvitation(a.userDeps, a.sa, revoked.id);
    await expect(acceptInvitationSignedIn(signedInDeps(a), await signIn(b.admin.id, b.org.id), revoked.token)).rejects.toMatchObject({ code: "invalid" });
    await expect(acceptInvitationSignedIn(signedInDeps(a), me, "short")).rejects.toMatchObject({ code: "invalid" });
  });

  it("lets an account with no active organisation sign in only while it holds a valid open invitation", async () => {
    const w = await world();
    const email = `orphan-${rnd()}@${DOMAIN}`;
    const user = await owner.user.create({ data: { email, name: "Orphan", passwordHash: await hashPassword(GOOD) } });
    // Sign-in as the application does it; rolled back each time so nothing is left behind.
    const signInRow = async (password: string) => {
      await raw.query("BEGIN");
      try {
        const r = await raw.query(`SELECT organization_id, user_id FROM app_sign_in($1, $2, $3, now() + interval '1 hour', now() + interval '12 hours', now(), NULL, NULL)`, [email, password, "b".repeat(64)]);
        return { row: r.rows[0] as { organization_id: string | null; user_id: string }, error: undefined as string | undefined };
      } catch (e) {
        return { row: undefined, error: (e as Error).message };
      } finally {
        await raw.query("ROLLBACK");
      }
    };
    // No organisation and no invitation: refused exactly like a wrong password.
    expect((await signInRow(GOOD)).error).toMatch(/invalid_credentials/);
    const inv = await w.invite(email);
    expect((await signInRow("Wrong-Password-123")).error).toMatch(/invalid_credentials/);
    expect((await signInRow(GOOD)).row).toEqual({ organization_id: null, user_id: user.id });
    // A deactivated membership elsewhere changes nothing: still no active organisation, still allowed by the invitation.
    const other = await world();
    await owner.organizationMember.create({ data: { organizationId: other.org.id, userId: user.id, status: "SUSPENDED", joinedAt: now, roles: { create: [{ roleId: role.EMPLOYEE }] } } });
    expect((await signInRow(GOOD)).row).toEqual({ organization_id: null, user_id: user.id });
    // The invitation must be a live one: not expired, not revoked, and from an organisation that is active.
    await owner.staffInvitation.update({ where: { id: inv.id }, data: { createdAt: new Date(Date.now() - 9 * 86400_000), expiresAt: new Date(Date.now() - 1000) } });
    expect((await signInRow(GOOD)).error).toMatch(/invalid_credentials/);
    const fresh = await w.invite(email);
    expect((await signInRow(GOOD)).row).toMatchObject({ organization_id: null });
    await owner.organization.update({ where: { id: w.org.id }, data: { status: "SUSPENDED" } });
    try {
      expect((await signInRow(GOOD)).error).toMatch(/invalid_credentials/);
    } finally {
      await owner.organization.update({ where: { id: w.org.id }, data: { status: "ACTIVE" } });
    }
    await revokeInvitation(w.userDeps, w.sa, fresh.id);
    expect((await signInRow(GOOD)).error).toMatch(/invalid_credentials/);

    // End to end: a session with no organisation has no permissions; accepting moves it to the new organisation.
    const last = await w.invite(email);
    // A disabled account is refused even with an open invitation and the right password.
    await owner.user.update({ where: { id: user.id }, data: { status: "DISABLED" } });
    expect((await signInRow(GOOD)).error).toMatch(/invalid_credentials/);
    await owner.user.update({ where: { id: user.id }, data: { status: "ACTIVE" } });
    const me = await signIn(user.id, null);
    expect(me.organization).toBeNull();
    expect(me.permissions.size).toBe(0);
    // Row-level security shows that session nothing of any company, not even its own invitation or the inviting organisation.
    const mine = staffDb(db, me);
    expect(await mine.staffInvitation.count()).toBe(0);
    expect(await mine.organizationMember.count()).toBe(0);
    expect(await mine.jobOpening.count()).toBe(0);
    expect(await mine.auditLog.count()).toBe(0);
    await acceptInvitationSignedIn(signedInDeps(w), me, last.token);
    const after = await getAuthContext(db, tokens.get(me.sessionId), { now, timings, touch: false });
    expect(after.ok && after.ctx.organization?.id).toBe(w.org.id);
    // With an active organisation, sign-in is as before: that organisation.
    expect((await signInRow(GOOD)).row).toEqual({ organization_id: w.org.id, user_id: user.id });
  });

  it("app_sign_in is the security-hardening body plus only the marked open-invitation change", async () => {
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const live = (await raw.query(`SELECT pg_get_functiondef('app_sign_in(text, text, text, timestamptz, timestamptz, timestamptz, text, text)'::regprocedure) AS d`)).rows[0].d as string;
    const block = /[ \t]*-- BEGIN open-invitation change[\s\S]*?-- END open-invitation change[^\n]*\n/;
    expect(live).toMatch(block);
    const original = ["  IF NOT FOUND THEN", "    RAISE EXCEPTION 'invalid_credentials' USING ERRCODE = 'P0001';", "  END IF;", ""].join("\n");
    const hardening = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", "20261116010000_security_hardening", "migration.sql"), "utf8");
    const fn = hardening.slice(hardening.indexOf(`CREATE FUNCTION "app_sign_in"(`));
    expect(norm(body(live.replace(block, original)))).toBe(norm(body(fn)));
  });

  it("app_accept_invitation is the security-hardening body plus only the marked sign-in-to-join change", async () => {
    // The function body between its dollar quotes ($$ in the migration, $function$ from pg_get_functiondef).
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const live = (await raw.query(`SELECT pg_get_functiondef('app_accept_invitation(text, text, text, text, timestamptz, timestamptz, timestamptz, text, text)'::regprocedure) AS d`)).rows[0].d as string;
    const block = /[ \t]*-- BEGIN sign-in-to-join change[\s\S]*?-- END sign-in-to-join change[^\n]*\n/;
    expect(live).toMatch(block);
    const original = [
      `    -- An existing account: prove ownership with ITS password. It is never changed here.`,
      `    IF NOT "app_password_matches"(p_password, v_user."password_hash") THEN`,
      `      RAISE EXCEPTION 'wrong_password' USING ERRCODE = 'P0001';`,
      `    END IF;`,
      `    IF v_user."status" <> 'ACTIVE' THEN`,
      `      RAISE EXCEPTION 'account_disabled' USING ERRCODE = 'P0001';`,
      `    END IF;`,
      `    v_user_id := v_user."id";`,
      ``,
    ].join("\n");
    const hardening = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", "20261116010000_security_hardening", "migration.sql"), "utf8");
    const fn = hardening.slice(hardening.indexOf(`CREATE FUNCTION "app_accept_invitation"(`));
    // Later additions on top (20261207070000_invitation_email_ownership) have their own test; they are set aside here.
    const later = /[ \t]*-- BEGIN email-ownership change[\s\S]*?-- END email-ownership change[^\n]*\n/g;
    expect(norm(body(live.replace(later, "").replace(block, original)))).toBe(norm(body(fn)));
  });

  it("allows at most 5 links per email per organisation in 24 hours, counting links the sender cannot see", async () => {
    const [a, b] = [await world(), await world()];
    const email = `spam-${rnd()}@${DOMAIN}`;
    const LIMIT = /Too many invitation links/i;
    // Each send (a first invitation or a resend) is a new link; the old one is revoked but still counts.
    for (let i = 0; i < 5; i++) await a.invite(email, "HR_MANAGER");
    await expect(a.invite(email, "HR_MANAGER")).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(LIMIT) });
    // An HR Manager cannot see HR Manager invitations, and is still held to the same count.
    const open = await owner.staffInvitation.findFirstOrThrow({ where: { organizationId: a.org.id, email, revokedAt: null } });
    await revokeInvitation(a.userDeps, a.sa, open.id);
    await expect(a.invite(email, "EMPLOYEE", a.hr)).rejects.toMatchObject({ message: expect.stringMatching(LIMIT) });
    expect(await owner.staffInvitation.count({ where: { organizationId: a.org.id, email } })).toBe(5);
    // Another organisation is not affected.
    await b.invite(email);
    // Links older than 24 hours no longer count.
    const oldest = await owner.staffInvitation.findFirstOrThrow({ where: { organizationId: a.org.id, email }, orderBy: { createdAt: "asc" } });
    await owner.staffInvitation.update({ where: { id: oldest.id }, data: { createdAt: new Date(Date.now() - 25 * 3600_000) } });
    await a.invite(email, "HR_MANAGER");
  });

  it("refuses the database functions' misuse directly, without any application code", async () => {
    const w = await world();
    const email = `direct-${rnd()}@${DOMAIN}`;
    await owner.user.create({ data: { email, name: "Direct", passwordHash: await hashPassword(GOOD) } });
    const inv = await w.invite(email);
    const call = async (sql: string, params: unknown[]) => {
      await raw.query("BEGIN");
      try {
        return { rows: (await raw.query(sql, params)).rows, error: undefined as string | undefined };
      } catch (e) {
        return { rows: [], error: (e as Error).message };
      } finally {
        await raw.query("ROLLBACK");
      }
    };
    const hash = hashToken(inv.token);
    // The session the function would create: a token fingerprint and its two deadlines.
    const SESSION = `'${"a".repeat(64)}', now() + interval '1 hour', now() + interval '12 hours', now(), NULL, NULL`;
    // An existing account is never joined on this path, whatever the password (its own included): sign in instead.
    for (const pw of ["'Another-Password-99'", "NULL", `'${GOOD}'`]) {
      expect((await call(`SELECT * FROM app_accept_invitation($1, 'X', ${pw}, ${SESSION})`, [hash])).error).toMatch(/sign_in_required/);
    }
    // The signed-in path needs a live session; without one (or with a made-up one) it does nothing.
    expect((await call(`SELECT * FROM app_accept_invitation_as_me($1, now(), NULL, NULL)`, [hash])).error).toMatch(/not allowed/);
    // The old three-argument form (which trusted the application's own password check) no longer exists.
    expect((await call(`SELECT * FROM app_accept_invitation($1, 'X', NULL)`, [hash])).error).toMatch(/does not exist/);
    // A new account needs a password and a name.
    const inv2 = await w.invite(`direct2-${rnd()}@${DOMAIN}`);
    expect((await call(`SELECT * FROM app_accept_invitation($1, 'Name', 'short', ${SESSION})`, [hashToken(inv2.token)])).error).toMatch(/password_required/);
    expect((await call(`SELECT * FROM app_accept_invitation($1, 'N', 'Long-Enough-Pass-77', ${SESSION})`, [hashToken(inv2.token)])).error).toMatch(/name_required/);
    // A malformed session fingerprint is refused before anything else.
    expect((await call(`SELECT * FROM app_accept_invitation($1, 'Name', 'Long-Enough-Pass-77', 'not-a-hash', now() + interval '1 hour', now() + interval '12 hours', now(), NULL, NULL)`, [hashToken(inv2.token)])).error).toMatch(/invalid_request/);
    // An unknown fingerprint does nothing.
    expect((await call(`SELECT * FROM app_accept_invitation($1, 'Name', 'Long-Enough-Pass-77', ${SESSION})`, ["0".repeat(64)])).error).toMatch(/invitation_invalid/);
    expect((await call(`SELECT * FROM app_invitation_lookup($1)`, ["0".repeat(64)])).rows).toEqual([]);
    // The invitations table itself stays closed to anyone without a staff identity.
    expect((await call(`SELECT count(*)::int AS n FROM staff_invitations`, [])).rows[0]).toEqual({ n: 0 });
  });

  it("does not join someone who is already a member, or whose account is disabled", async () => {
    const w = await world();
    // Already a member: the invitation can't even be created for them...
    await expect(w.invite(w.admin.email)).rejects.toMatchObject({ code: "invalid" });
    // ...and a disabled account cannot accept.
    const email = `disabled-${rnd()}@${DOMAIN}`;
    await owner.user.create({ data: { email, name: "Disabled", passwordHash: await hashPassword(GOOD), status: "DISABLED" } });
    const inv = await w.invite(email);
    await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Disabled", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "conflict" });
    expect(await owner.organizationMember.findFirst({ where: { organizationId: w.org.id, user: { email } } })).toBeNull();
  });

  it("stops working while the organisation is not active", async () => {
    const w = await world();
    const email = `inactive-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    await owner.organization.update({ where: { id: w.org.id }, data: { status: "SUSPENDED" } });
    try {
      expect(await lookupInvitation(db, inv.token)).toBeNull();
      await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Late Joiner", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "invalid" });
      expect(await owner.user.count({ where: { email } })).toBe(0); // nothing was created
    } finally {
      await owner.organization.update({ where: { id: w.org.id }, data: { status: "ACTIVE" } });
    }
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // good again once the organisation is active
  });

  it("is only good while the person who sent it may still send that kind of invitation", async () => {
    const w = await world();
    const hrInvitee = `byhr-${rnd()}@${DOMAIN}`;
    const byHr = await w.invite(hrInvitee, "EMPLOYEE", w.hr);
    const bySa = await w.invite(`bysa-${rnd()}@${DOMAIN}`, "EMPLOYEE");
    const refused = (token: string) => expect(acceptInvitation(w.acceptDeps, token, { name: "Late Joiner", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "invalid" });
    expect(await lookupInvitation(db, byHr.token)).not.toBeNull();

    // The HR Manager who sent it is deactivated: their invitation stops working, the Super Admin's does not.
    await owner.organizationMember.update({ where: { id: w.hrMember.id }, data: { status: "SUSPENDED" } });
    expect(await lookupInvitation(db, byHr.token)).toBeNull();
    await refused(byHr.token);
    expect(await lookupInvitation(db, bySa.token)).not.toBeNull();
    await owner.organizationMember.update({ where: { id: w.hrMember.id }, data: { status: "ACTIVE" } });
    expect(await lookupInvitation(db, byHr.token)).not.toBeNull(); // reactivated: good again

    // A Super Admin switches off "HR Managers may invite Employees".
    await owner.organization.update({ where: { id: w.org.id }, data: { hrCanInviteEmployees: false } });
    expect(await lookupInvitation(db, byHr.token)).toBeNull();
    await refused(byHr.token);
    expect(await lookupInvitation(db, bySa.token)).not.toBeNull();
    await owner.organization.update({ where: { id: w.org.id }, data: { hrCanInviteEmployees: true } });

    // The sender is made an Employee: no longer someone who may invite.
    await owner.organizationMemberRole.updateMany({ where: { memberId: w.hrMember.id }, data: { roleId: role.EMPLOYEE } });
    expect(await lookupInvitation(db, byHr.token)).toBeNull();
    await refused(byHr.token);
    await owner.organizationMemberRole.updateMany({ where: { memberId: w.hrMember.id }, data: { roleId: role.HR_MANAGER } });

    // Nothing was created by any refused attempt; with the sender in good standing again it works.
    expect(await owner.user.count({ where: { email: hrInvitee } })).toBe(0);
    const joined = await acceptInvitation(w.acceptDeps, byHr.token, { name: "Late Joiner", password: GOOD, confirmPassword: GOOD });
    expect(joined.organizationId).toBe(w.org.id);
  });

  it("copes with two organisations inviting the same new person, accepted at the same moment", async () => {
    const [a, b] = [await world(), await world()];
    const email = `twice-${rnd()}@${DOMAIN}`;
    const [ia, ib] = [await a.invite(email), await b.invite(email)];
    const OTHER = "Another-Good-Pass-91";
    const results = await Promise.allSettled([
      acceptInvitation(a.acceptDeps, ia.token, { name: "Twice Invited", password: GOOD, confirmPassword: GOOD }),
      acceptInvitation(b.acceptDeps, ib.token, { name: "Twice Invited", password: OTHER, confirmPassword: OTHER }),
    ]);
    // Exactly one creates the account and joins; the other is told to use that account (never a second account,
    // never a membership without one, never a server error).
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(["conflict", "invalid"]).toContain((lost.reason as { code?: string }).code);
    expect(await owner.user.count({ where: { email } })).toBe(1);
    expect(await owner.organizationMember.count({ where: { user: { email } } })).toBe(1);
    // The other invitation is still good: the person signs in to the new account and accepts it.
    const [winner, loser, loserInv] = results[0]!.status === "fulfilled" ? [a, b, ib] : [b, a, ia];
    expect((lost.reason as Error).message).toMatch(/Sign in/i);
    const user = await owner.user.findUniqueOrThrow({ where: { email } });
    const second = await acceptInvitationSignedIn(signedInDeps(loser), await signIn(user.id, winner.org.id), loserInv.token);
    expect(second.organizationId).toBe(loser.org.id);
    expect(await owner.organizationMember.count({ where: { user: { email } } })).toBe(2);
  });
});
