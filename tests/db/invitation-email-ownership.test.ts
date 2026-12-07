// Invitation email ownership (WP2 finding W1), against the DISPOSABLE test database.
//
// The link is emailed to the invited address and is never given to the person who invites. Accepting it is what
// proves the address: a new account made from it, or an existing account that signs in and joins with it, gets
// users.email_verified_at. A test link (MANUAL) never does.
//
// The "email service" here is a recorder: what it was asked to send is the only place a link can be read from.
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
import type { EmailMessage } from "@/lib/email/sender";
import { hashPassword } from "@/lib/security/password";
import { hashToken } from "@/lib/security/tokens";
import { acceptInvitation, acceptInvitationSignedIn, type AcceptDeps, lookupInvitation } from "@/lib/users/accept";
import { EMAIL_NOT_SENT, INVITATIONS_OFF } from "@/lib/users/invitation-delivery";
import { createInvitation, listInvitations, resendInvitation, revokeInvitation, type UserDeps } from "@/lib/users/members";
import { realRoleIds } from "./roles-helper";
import { createTestSession, giveSession, purgeTestAuditRows, STAFF_CONTEXT_SQL } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const now = new Date();
const timings = sessionTimings({ SESSION_IDLE_MINUTES: 60, SESSION_ABSOLUTE_HOURS: 12, SESSION_TOUCH_INTERVAL_SECONDS: 60 });
const rnd = () => randomBytes(4).toString("hex");
const DOMAIN = "invite-email-test.example.test";
const ORIGIN = "https://hr.example.test";
const GOOD = "Correct-Horse-Battery-77";
const TOKEN_IN_LINK = /https:\/\/hr\.example\.test\/invite\/([A-Za-z0-9_-]{43})/;

describe.skipIf(!enabled)("invitation email ownership (test database)", () => {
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
      await purgeTestAuditRows(owner, orgIds);
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
      await owner.$disconnect();
    }
    await db?.$disconnect();
    await raw?.end();
  });

  // An organisation with a Super Admin and an HR Manager, and an "email service" that only records.
  async function world() {
    const admin = await owner.user.create({ data: { email: `admin-${rnd()}@${DOMAIN}`, name: "Admin" } });
    const hrUser = await owner.user.create({ data: { email: `hr-${rnd()}@${DOMAIN}`, name: "Hari" } });
    const org = await owner.organization.create({ data: { slug: `t-${rnd()}${rnd()}`, name: "Mail Org", ownerUserId: admin.id } });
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
    const outbox: EmailMessage[] = [];
    const mail = { failing: false };
    const sender = {
      send: async (m: EmailMessage) => {
        if (mail.failing) throw new Error(`the mail server refused ${m.to}`);
        outbox.push(m);
      },
    };
    const base = { db, now, writeAudit: async (_db: unknown, e: AuditEntry) => void entries.push(e), client: { ipAddress: null, userAgent: "vitest" }, appOrigin: ORIGIN };
    const emailDeps: UserDeps = { ...base, delivery: { mode: "email", sender } };
    const testLinkDeps: UserDeps = { ...base, delivery: { mode: "test-links" } };
    const offDeps: UserDeps = { ...base, delivery: { mode: "off" } };
    const ip = `2001:db8:${rnd().slice(0, 4)}:${rnd().slice(0, 4)}::${rnd().slice(0, 4)}`;
    const acceptDeps: AcceptDeps = { db, now, timings, client: { ipAddress: ip, userAgent: "vitest" } };
    const sa = await giveSession(owner, ctx(admin, "SUPER_ADMIN", saMember.id));
    const hr = await giveSession(owner, ctx(hrUser, "HR_MANAGER", hrMember.id));
    // Invites by email and reads the token the only way the invited person could: out of the message they were sent.
    const invite = async (email: string, key: RoleKey = "EMPLOYEE", by = sa) => {
      const before = outbox.length;
      const r = await createInvitation(emailDeps, by, { email, name: "Invited Person", role: key });
      expect(outbox).toHaveLength(before + 1);
      const message = outbox[outbox.length - 1]!;
      return { ...r, message, token: message.text.match(TOKEN_IN_LINK)![1]! };
    };
    return { org, admin, hrUser, sa, hr, emailDeps, testLinkDeps, offDeps, acceptDeps, entries, outbox, mail, invite };
  }

  async function signIn(userId: string, orgId: string | null): Promise<AuthContext> {
    const token = await createTestSession(owner, userId, orgId);
    const r = await getAuthContext(db, token, { now, timings, touch: false });
    if (!r.ok) throw new Error(`test sign-in failed: ${r.reason}`);
    return r.ctx;
  }
  const signedInDeps = (w: { acceptDeps: AcceptDeps }) => ({ db, now, client: w.acceptDeps.client });
  const verifiedAt = async (email: string) => (await owner.user.findUniqueOrThrow({ where: { email }, select: { emailVerifiedAt: true } })).emailVerifiedAt;
  const newAccount = (w: { acceptDeps: AcceptDeps }, token: string) => acceptInvitation(w.acceptDeps, token, { name: "New Person", password: GOOD, confirmPassword: GOOD });

  // Raw SQL as the app account, as a given staff member; always rolled back.
  async function asStaff(userId: string, orgId: string, sql: string, params: unknown[] = []) {
    const token = await createTestSession(owner, userId, orgId);
    await raw.query("BEGIN");
    try {
      await raw.query(STAFF_CONTEXT_SQL, [token]);
      const r = await raw.query(sql, params);
      return { rowCount: r.rowCount ?? 0, error: undefined as string | undefined };
    } catch (e) {
      return { rowCount: 0, error: (e as Error).message };
    } finally {
      await raw.query("ROLLBACK");
    }
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  it("emails the link to the invited address and gives the person who invites nothing to open", async () => {
    const w = await world();
    const email = `new-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(` ${email.toUpperCase()} `, "HR_MANAGER");

    expect(w.outbox).toHaveLength(1);
    expect(inv.message.to).toBe(email);
    expect(inv.message.subject).toBe("Your invitation to join Mail Org on CafeOS");
    expect(inv.message.text).toContain("as an HR Manager");
    expect(inv.message.text).toContain("7 days");
    expect(inv.message.html).toContain(`${ORIGIN}/invite/${inv.token}`);

    // What the inviter's screen gets back: no link, no token, in any field.
    const returned = Object.fromEntries(Object.entries(inv).filter(([k]) => k !== "message" && k !== "token"));
    expect(returned).toEqual({ id: inv.id, expiresAt: inv.expiresAt, delivery: "EMAIL" });
    expect(JSON.stringify(returned)).not.toContain(inv.token);
    expect(JSON.stringify(w.entries)).not.toContain(inv.token);
    expect(w.entries.map((e) => [e.action, e.metadata])).toEqual([["invitation.created", expect.objectContaining({ role: "HR_MANAGER", delivery: "EMAIL" })]]);

    // Stored: only the token's hash, marked as emailed, good for seven days. Nothing readable holds the token.
    const row = await owner.staffInvitation.findUniqueOrThrow({ where: { id: inv.id } });
    expect(row).toMatchObject({ email, delivery: "EMAIL", tokenHash: hashToken(inv.token), acceptedAt: null, revokedAt: null });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(7 * 24 * 3600_000);
    expect(JSON.stringify(row)).not.toContain(inv.token);
    expect((await listInvitations(db, w.sa, now)).map((i) => [i.email, i.delivery, i.state])).toEqual([[email, "EMAIL", "pending"]]);
    expect(JSON.stringify(await listInvitations(db, w.sa, now))).not.toContain(inv.token);
  });

  it("with no email service, creates nothing and says invitations are switched off", async () => {
    const w = await world();
    const email = `off-${rnd()}@${DOMAIN}`;
    await expect(createInvitation(w.offDeps, w.sa, { email, name: "Nobody", role: "EMPLOYEE" })).rejects.toMatchObject({ code: "invalid", message: INVITATIONS_OFF });
    expect(await owner.staffInvitation.count({ where: { organizationId: w.org.id } })).toBe(0);
    expect(w.entries).toEqual([]);
    // Sending an existing invitation again is refused the same way.
    const open = await w.invite(email);
    await expect(resendInvitation(w.offDeps, w.sa, open.id)).rejects.toMatchObject({ message: INVITATIONS_OFF });
    expect(await lookupInvitation(db, open.token)).not.toBeNull(); // the emailed one is untouched
  });

  it("when the email cannot be sent, leaves no open invitation and does not leak the mail error", async () => {
    const w = await world();
    const email = `bounce-${rnd()}@${DOMAIN}`;
    w.mail.failing = true;
    const failure = await createInvitation(w.emailDeps, w.sa, { email, name: "Bounce", role: "EMPLOYEE" }).catch((e: Error & { code?: string }) => e);
    expect(failure).toMatchObject({ code: "conflict", message: EMAIL_NOT_SENT });
    expect((failure as Error).message).not.toContain(email);
    expect(w.outbox).toEqual([]);
    const rows = await owner.staffInvitation.findMany({ where: { organizationId: w.org.id, email } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ delivery: "EMAIL", acceptedAt: null, revokedById: w.admin.id });
    expect(rows[0]!.revokedAt).not.toBeNull();
    expect(w.entries.map((e) => e.action)).toEqual(["invitation.created", "invitation.email_failed"]);
    // The service comes back: the next attempt works.
    w.mail.failing = false;
    const inv = await w.invite(email);
    expect(await lookupInvitation(db, inv.token)).not.toBeNull();
  });

  it("answers the person who invites the same way whether or not the address already has an account", async () => {
    const w = await world();
    const known = `known-${rnd()}@${DOMAIN}`;
    await owner.user.create({ data: { email: known, name: "Known", passwordHash: await hashPassword(GOOD) } });
    const a = await w.invite(known);
    const b = await w.invite(`unknown-${rnd()}@${DOMAIN}`);
    const shape = (r: Record<string, unknown>) => Object.keys(r).filter((k) => k !== "message" && k !== "token").sort();
    expect(shape(a)).toEqual(shape(b));
    expect(a.delivery).toBe(b.delivery);
    expect(a.message.subject).toBe(b.message.subject);
    expect(a.message.text.replace(a.token, "")).toBe(b.message.text.replace(b.token, ""));
  });

  // -------------------------------------------------------------------------
  // New accounts
  // -------------------------------------------------------------------------

  it("a new account made from the emailed link has a proven email address", async () => {
    const w = await world();
    const email = `fresh-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    expect(await owner.user.findUnique({ where: { email } })).toBeNull(); // no login exists before the link is used
    const result = await newAccount(w, inv.token);
    const user = await owner.user.findUniqueOrThrow({ where: { email } });
    expect(user.id).toBe(result.userId);
    expect(user.emailVerifiedAt?.getTime()).toBe(now.getTime());
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, userId: user.id, status: "ACTIVE" } })).toBe(1);
  });

  it("there is no way to an account without the link: a guessed, altered or missing token creates nothing", async () => {
    const w = await world();
    const email = `guess-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    const altered = inv.token.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    for (const token of [altered, randomBytes(32).toString("base64url"), "", "not-a-token", undefined, hashToken(inv.token)]) {
      await expect(acceptInvitation(w.acceptDeps, token, { name: "Guess", password: GOOD, confirmPassword: GOOD })).rejects.toMatchObject({ code: "invalid" });
      expect(await lookupInvitation(db, token)).toBeNull();
    }
    expect(await owner.user.findUnique({ where: { email } })).toBeNull();
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // the real link is unaffected by the guesses
  });

  it("a test link works on a test database but never proves the email address", async () => {
    const w = await world();
    const email = `manual-${rnd()}@${DOMAIN}`;
    const made = await createInvitation(w.testLinkDeps, w.sa, { email, name: "Manual", role: "EMPLOYEE" });
    expect(made.delivery).toBe("MANUAL");
    expect(made.testLink).toMatch(TOKEN_IN_LINK);
    expect(w.outbox).toEqual([]);
    expect(await owner.staffInvitation.findUniqueOrThrow({ where: { id: made.id } })).toMatchObject({ delivery: "MANUAL" });
    await newAccount(w, made.testLink!.match(TOKEN_IN_LINK)![1]!);
    expect(await verifiedAt(email)).toBeNull();

    // The same for an existing account that signs in and joins with a test link.
    const existing = `manual-existing-${rnd()}@${DOMAIN}`;
    const user = await owner.user.create({ data: { email: existing, name: "Existing", passwordHash: await hashPassword(GOOD) } });
    const second = await createInvitation(w.testLinkDeps, w.sa, { email: existing, name: "Existing", role: "EMPLOYEE" });
    await acceptInvitationSignedIn(signedInDeps(w), await signIn(user.id, null), second.testLink!.match(TOKEN_IN_LINK)![1]!);
    expect(await verifiedAt(existing)).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Existing accounts
  // -------------------------------------------------------------------------

  it("an existing account must sign in, and joining with the emailed link proves its address", async () => {
    const w = await world();
    const email = `existing-${rnd()}@${DOMAIN}`;
    const hash = await hashPassword(GOOD);
    const user = await owner.user.create({ data: { email, name: "Already Here", passwordHash: hash } });
    const inv = await w.invite(email, "HR_MANAGER");

    // Holding the link is not enough: without a sign-in the account is not touched and nothing is proven.
    for (const password of [GOOD, "Some-Other-Strong-Pass-42"]) {
      await expect(acceptInvitation(w.acceptDeps, inv.token, { name: "Someone", password, confirmPassword: password })).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/Sign in/i) });
    }
    expect(await owner.user.findUniqueOrThrow({ where: { email } })).toMatchObject({ name: "Already Here", passwordHash: hash, emailVerifiedAt: null });
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, userId: user.id } })).toBe(0);

    const me = await signIn(user.id, null);
    expect((await acceptInvitationSignedIn(signedInDeps(w), me, inv.token)).organizationId).toBe(w.org.id);
    expect((await verifiedAt(email))?.getTime()).toBe(now.getTime());
    expect((await owner.user.findUniqueOrThrow({ where: { email } })).passwordHash).toBe(hash);

    // Proven once: a later invitation elsewhere does not move the date.
    const other = await world();
    const later = new Date(now.getTime() + 3600_000);
    const inv2 = await other.invite(email);
    await acceptInvitationSignedIn({ db, now: later, client: other.acceptDeps.client }, await signIn(user.id, w.org.id), inv2.token);
    expect((await verifiedAt(email))?.getTime()).toBe(now.getTime());
  });

  it("refuses someone signed in with a different email address, and proves nothing for either account", async () => {
    const [a, b] = [await world(), await world()];
    const invited = `right-${rnd()}@${DOMAIN}`;
    await owner.user.create({ data: { email: invited, name: "Right Person", passwordHash: await hashPassword(GOOD) } });
    const inv = await a.invite(invited);
    // The wrong person has the link (say it was forwarded) and is signed in to their own account.
    const wrong = await signIn(b.admin.id, b.org.id);
    await expect(acceptInvitationSignedIn(signedInDeps(a), wrong, inv.token)).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/different email/i) });
    expect(await owner.organizationMember.count({ where: { organizationId: a.org.id, userId: b.admin.id } })).toBe(0);
    expect(await verifiedAt(b.admin.email)).toBeNull();
    expect(await verifiedAt(invited)).toBeNull();
    expect(await owner.session.findUniqueOrThrow({ where: { id: wrong.sessionId } })).toMatchObject({ activeOrganizationId: b.org.id });
    expect(await owner.staffInvitation.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ acceptedAt: null, revokedAt: null });
    expect(await lookupInvitation(db, inv.token)).not.toBeNull(); // still good for the right person
  });

  // -------------------------------------------------------------------------
  // Dead links
  // -------------------------------------------------------------------------

  it("an expired, revoked, replaced or used emailed link gets one neutral answer on both paths and proves nothing", async () => {
    const w = await world();
    const existing = await owner.user.create({ data: { email: `dead-existing-${rnd()}@${DOMAIN}`, name: "Existing", passwordHash: await hashPassword(GOOD) } });
    const me = await signIn(existing.id, null);
    const dead: { why: string; token: string; email: string }[] = [];

    const expired = await w.invite(`expired-${rnd()}@${DOMAIN}`);
    await owner.staffInvitation.update({ where: { id: expired.id }, data: { createdAt: new Date(Date.now() - 9 * 86400_000), expiresAt: new Date(Date.now() - 1000) } });
    dead.push({ why: "expired", token: expired.token, email: expired.message.to });

    const revoked = await w.invite(`revoked-${rnd()}@${DOMAIN}`);
    await revokeInvitation(w.emailDeps, w.sa, revoked.id);
    dead.push({ why: "revoked", token: revoked.token, email: revoked.message.to });

    const replacedEmail = `replaced-${rnd()}@${DOMAIN}`;
    const old = await w.invite(replacedEmail);
    const fresh = await w.invite(replacedEmail);
    dead.push({ why: "replaced", token: old.token, email: replacedEmail });

    const used = await w.invite(`used-${rnd()}@${DOMAIN}`);
    const first = await newAccount(w, used.token);
    const usedVerifiedAt = await verifiedAt(used.message.to);

    // The same for an invitation addressed to the signed-in person.
    const mine = await w.invite(existing.email);
    await owner.staffInvitation.update({ where: { id: mine.id }, data: { createdAt: new Date(Date.now() - 9 * 86400_000), expiresAt: new Date(Date.now() - 1000) } });

    const answers = new Set<string>();
    for (const d of [...dead, { why: "used", token: used.token, email: used.message.to }]) {
      expect(await lookupInvitation(db, d.token), d.why).toBeNull();
      const e = await newAccount(w, d.token).catch((x: Error & { code?: string }) => x);
      expect(e, d.why).toMatchObject({ code: "invalid" });
      answers.add((e as Error).message);
    }
    const signedIn = await acceptInvitationSignedIn(signedInDeps(w), me, mine.token).catch((x: Error & { code?: string }) => x);
    expect(signedIn).toMatchObject({ code: "invalid" });
    answers.add((signedIn as Error).message);
    expect([...answers]).toHaveLength(1); // nothing tells expired from revoked from used from never existed

    for (const d of dead) expect(await owner.user.findUnique({ where: { email: d.email } }), d.why).toBeNull();
    expect(await verifiedAt(existing.email)).toBeNull();
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, userId: existing.id } })).toBe(0);
    // The used link changed nothing the second time; the replacement still works.
    expect((await owner.user.findUniqueOrThrow({ where: { id: first.userId } })).emailVerifiedAt?.getTime()).toBe(usedVerifiedAt?.getTime());
    expect(await lookupInvitation(db, fresh.token)).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // Repeated attempts
  // -------------------------------------------------------------------------

  it("sending again emails a new link, kills the old one, and stops at 5 emails per address per day", async () => {
    const w = await world();
    const email = `again-${rnd()}@${DOMAIN}`;
    const first = await w.invite(email);
    const before = w.outbox.length;
    const again = await resendInvitation(w.emailDeps, w.sa, first.id);
    expect(again).toEqual({ id: again.id, expiresAt: again.expiresAt, delivery: "EMAIL" });
    expect(w.outbox).toHaveLength(before + 1);
    const second = w.outbox[w.outbox.length - 1]!.text.match(TOKEN_IN_LINK)![1]!;
    expect(second).not.toBe(first.token);
    expect(await lookupInvitation(db, first.token)).toBeNull();
    expect(await lookupInvitation(db, second)).not.toBeNull();

    // Three more make five for this address today. The sixth is refused and no email leaves.
    for (let i = 0; i < 3; i++) await w.invite(email);
    const sent = w.outbox.length;
    await expect(createInvitation(w.emailDeps, w.sa, { email, name: "Flood", role: "EMPLOYEE" })).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/Too many invitation links/i) });
    await expect(createInvitation(w.emailDeps, w.hr, { email, name: "Flood", role: "EMPLOYEE" })).rejects.toMatchObject({ message: expect.stringMatching(/Too many invitation links/i) });
    expect(w.outbox).toHaveLength(sent);
    expect(w.outbox.filter((m) => m.to === email)).toHaveLength(5);
    // Five links were made and five emails left; the refused attempts stored nothing.
    expect(await owner.staffInvitation.count({ where: { organizationId: w.org.id, email } })).toBe(5);
  });

  it("an emailed link is used once even with two clicks at the same moment, on both paths", async () => {
    const w = await world();
    const email = `race-${rnd()}@${DOMAIN}`;
    const inv = await w.invite(email);
    const results = await Promise.allSettled([newAccount(w, inv.token), newAccount(w, inv.token)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, user: { email } } })).toBe(1);
    expect(await verifiedAt(email)).not.toBeNull();

    const user = await owner.user.create({ data: { email: `race-existing-${rnd()}@${DOMAIN}`, name: "Racer", passwordHash: await hashPassword(GOOD) } });
    const inv2 = await w.invite(user.email);
    const me = await signIn(user.id, null);
    const joins = await Promise.allSettled([acceptInvitationSignedIn(signedInDeps(w), me, inv2.token), acceptInvitationSignedIn(signedInDeps(w), me, inv2.token)]);
    expect(joins.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await owner.organizationMember.count({ where: { organizationId: w.org.id, userId: user.id } })).toBe(1);
  });

  // -------------------------------------------------------------------------
  // The database's own rules
  // -------------------------------------------------------------------------

  it("the application's account cannot upgrade a test link to an emailed one, or mark an email as proven itself", async () => {
    const w = await world();
    const manual = await createInvitation(w.testLinkDeps, w.sa, { email: `fixed-${rnd()}@${DOMAIN}`, name: "Fixed", role: "EMPLOYEE" });
    const upgrade = await asStaff(w.admin.id, w.org.id, `UPDATE "staff_invitations" SET "delivery" = 'EMAIL' WHERE "id" = $1::uuid`, [manual.id]);
    expect(upgrade.error).toMatch(/invitation_delivery_fixed/);
    const emailed = await w.invite(`fixed2-${rnd()}@${DOMAIN}`);
    const downgrade = await asStaff(w.admin.id, w.org.id, `UPDATE "staff_invitations" SET "delivery" = 'MANUAL' WHERE "id" = $1::uuid`, [emailed.id]);
    expect(downgrade.error).toMatch(/invitation_delivery_fixed/);
    // Even the owner account cannot change it: the rule is on the row, not on who asks.
    await expect(owner.staffInvitation.update({ where: { id: manual.id }, data: { delivery: "EMAIL" } })).rejects.toThrow(/invitation_delivery_fixed/);

    const self = await asStaff(w.admin.id, w.org.id, `UPDATE "users" SET "email_verified_at" = now() WHERE "id" = $1::uuid`, [w.admin.id]);
    expect(self.error).toMatch(/permission denied/);
    expect(await verifiedAt(w.admin.email)).toBeNull();
  });

  it("a row that does not say how it was delivered counts as a test link, and this database is a test database", async () => {
    const w = await world();
    const tokenHash = hashToken(randomBytes(32).toString("base64url"));
    await owner.$executeRaw`
      INSERT INTO "staff_invitations" ("id", "organization_id", "email", "name", "role_key", "token_hash", "invited_by_id", "expires_at")
      VALUES (gen_random_uuid(), ${w.org.id}::uuid, ${`plain-${rnd()}@${DOMAIN}`}, 'Plain', 'EMPLOYEE', ${tokenHash}, ${w.admin.id}::uuid, now() + interval '7 days')`;
    expect(await owner.staffInvitation.findFirstOrThrow({ where: { tokenHash } })).toMatchObject({ delivery: "MANUAL" });
    expect((await raw.query(`SELECT "app_is_test_database"() AS t, current_database() AS d`)).rows[0]).toMatchObject({ t: true, d: expect.stringMatching(/_test$/) });
    // Outside a test database the guard refuses an open MANUAL row and both functions refuse to accept one. That
    // branch cannot be run here (the answer comes from the database's own name), so the rule's text is checked.
    const guard = (await raw.query(`SELECT pg_get_functiondef('guard_invitation_delivery()'::regprocedure) AS d`)).rows[0].d as string;
    expect(guard.replace(/\s+/g, " ")).toContain(`IF NEW."delivery" = 'MANUAL' AND NEW."accepted_at" IS NULL AND NEW."revoked_at" IS NULL AND NOT "app_is_test_database"() THEN RAISE EXCEPTION 'invitation_manual_test_only'`);
    const test = (await raw.query(`SELECT pg_get_functiondef('app_is_test_database()'::regprocedure) AS d`)).rows[0].d as string;
    expect(test.replace(/\s+/g, " ")).toContain(`SELECT right(current_database(), 5) = '_test'`);
    const trigger = await raw.query(`SELECT tgtype FROM pg_trigger WHERE tgname = 'staff_invitations_delivery' AND tgrelid = 'staff_invitations'::regclass AND NOT tgisinternal`);
    expect(trigger.rows).toEqual([{ tgtype: 23 }]); // row-level, BEFORE, INSERT and UPDATE
  });

  it("the two acceptance functions are their sign-in-to-join bodies plus only the marked email-ownership blocks", async () => {
    const body = (sql: string) => sql.match(/AS (\$[a-z_]*\$)([\s\S]*?)\1/)![2]!;
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const block = /[ \t]*-- BEGIN email-ownership change[\s\S]*?-- END email-ownership change[^\n]*\n/g;
    const source = readFileSync(path.join(__dirname, "..", "..", "prisma", "migrations", "20261206010000_invitation_sign_in_to_join", "migration.sql"), "utf8");
    const cases: [string, string][] = [
      [`app_accept_invitation(text, text, text, text, timestamptz, timestamptz, timestamptz, text, text)`, `CREATE OR REPLACE FUNCTION "app_accept_invitation"(`],
      [`app_accept_invitation_as_me(text, timestamptz, text, text)`, `CREATE FUNCTION "app_accept_invitation_as_me"(`],
    ];
    for (const [signature, head] of cases) {
      const live = (await raw.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [signature])).rows[0].d as string;
      expect(live.match(block), signature).toHaveLength(2);
      const at = source.indexOf(head);
      expect(at, signature).toBeGreaterThanOrEqual(0);
      expect(source.indexOf(head, at + 1), signature).toBe(-1);
      expect(norm(body(live.replace(block, ""))), signature).toBe(norm(body(source.slice(at))));
    }
  });
});
