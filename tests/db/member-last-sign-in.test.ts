// The last sign-in is kept per organisation (WP3 finding B6), against the DISPOSABLE test database only.
// A person who works in two companies: each company's admin sees only the sign-ins to their own company.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { sessionTimings } from "@/lib/auth/config";
import { getAuthContext } from "@/lib/auth/context";
import { loginWithPassword, signInWithDatabase } from "@/lib/auth/login-service";
import { switchActiveOrganization } from "@/lib/auth/org-switch";
import { createSession } from "@/lib/auth/session-store";
import type { RoleKey } from "@/lib/auth/roles";
import { createDb, type Db } from "@/lib/db";
import { staffDb } from "@/lib/db-context";
import { hashIdentifier } from "@/lib/security/tokens";
import { listPeople } from "@/lib/users/members";
import { realRoleIds } from "./roles-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);

const t0 = new Date("2026-11-14T10:00:00.000Z");
const later = new Date("2026-11-20T08:30:00.000Z");
const timings = sessionTimings({ SESSION_IDLE_MINUTES: 60, SESSION_ABSOLUTE_HOURS: 12, SESSION_TOUCH_INTERVAL_SECONDS: 60 });
const rnd = () => randomBytes(4).toString("hex");
const SECRET = "unit-test-secret-".repeat(3);
const PASSWORD = "Correct-Horse-Battery-9";
const HASH = bcrypt.hashSync(PASSWORD, 4);

describe.skipIf(!enabled)("last sign-in per organisation (test database)", () => {
  let owner: Db;
  let db: Db;
  const userIds: string[] = [];
  const orgIds: string[] = [];
  const hashes: string[] = [];
  let role: Record<RoleKey, string>;

  beforeAll(async () => {
    owner = createDb(ownerUrl!, { max: 3 });
    db = createDb(runtimeUrl!, { max: 4 });
    role = await realRoleIds(owner);
  });
  afterAll(async () => {
    if (owner) {
      await owner.session.deleteMany({ where: { userId: { in: userIds } } });
      await owner.authLoginAttempt.deleteMany({ where: { identifierHash: { in: hashes } } });
      await owner.organizationMember.deleteMany({ where: { userId: { in: userIds } } });
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { id: { in: userIds } } });
      await owner.$disconnect();
    }
    await db?.$disconnect();
  });

  async function makeUser(name: string) {
    const email = `signin-org-${rnd()}${rnd()}@example.test`;
    hashes.push(hashIdentifier(email, SECRET));
    const u = await owner.user.create({ data: { email, name, passwordHash: HASH } });
    userIds.push(u.id);
    return u;
  }
  async function makeOrg(ownerUserId: string) {
    const o = await owner.organization.create({ data: { slug: `t-${rnd()}${rnd()}`, name: `Org ${rnd()}`, ownerUserId } });
    orgIds.push(o.id);
    return o;
  }
  // createdAt decides which organisation a sign-in starts in (the oldest active membership).
  const makeMember = (organizationId: string, userId: string, roleId: string, createdAt: Date) =>
    owner.organizationMember.create({
      data: { organizationId, userId, status: "ACTIVE", joinedAt: t0, createdAt, roles: { create: [{ roleId }] } },
    });
  const lastSignIn = async (memberId: string) =>
    (await owner.organizationMember.findUniqueOrThrow({ where: { id: memberId }, select: { lastSignInAt: true } })).lastSignInAt;
  const signIn = (email: string, now: Date) =>
    loginWithPassword(
      db,
      { email, password: PASSWORD, ipAddress: null, userAgent: "vitest", now, timings, authSecret: SECRET },
      { signIn: signInWithDatabase, writeAudit: async () => {} },
    );
  const ctxOf = async (token: string, now: Date) => {
    const r = await getAuthContext(db, token, { now, timings, touch: false });
    if (!r.ok) throw new Error("no context");
    return r.ctx;
  };

  // Sam works in two companies: an Employee in A (joined first) and in B. Each company has its own Super Admin.
  async function world() {
    const sam = await makeUser("Sam Two-Jobs");
    const adminA = await makeUser("Admin A");
    const adminB = await makeUser("Admin B");
    const orgA = await makeOrg(adminA.id);
    const orgB = await makeOrg(adminB.id);
    await makeMember(orgA.id, adminA.id, role.SUPER_ADMIN, t0);
    await makeMember(orgB.id, adminB.id, role.SUPER_ADMIN, t0);
    const samInA = await makeMember(orgA.id, sam.id, role.EMPLOYEE, new Date(t0.getTime() - 2000));
    const samInB = await makeMember(orgB.id, sam.id, role.EMPLOYEE, new Date(t0.getTime() - 1000));
    return { sam, adminA, adminB, orgA, orgB, samInA, samInB };
  }

  it("a sign-in is recorded for the organisation it starts in, and for no other", async () => {
    const w = await world();
    expect(await lastSignIn(w.samInA.id)).toBeNull();
    const r = await signIn(w.sam.email, later);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.organization?.id).toBe(w.orgA.id);
    expect(await lastSignIn(w.samInA.id)).toEqual(later);
    expect(await lastSignIn(w.samInB.id)).toBeNull();
  });

  it("switching to another organisation is recorded there, and leaves the first one's time alone", async () => {
    const w = await world();
    const before = Date.now();
    const s = await createSession(owner, { userId: w.sam.id, activeOrganizationId: w.orgA.id, ipAddress: null, userAgent: null, now: t0, timings });
    expect(await lastSignIn(w.samInA.id)).toEqual(t0);
    const r = await switchActiveOrganization(
      db,
      { sessionId: s.sessionId, userId: w.sam.id, organizationId: w.orgB.id, ipAddress: null, userAgent: "vitest", now: later },
      { writeAudit: async () => {} },
    );
    expect(r.ok).toBe(true);
    const inB = await lastSignIn(w.samInB.id);
    expect(inB).not.toBeNull();
    expect(inB!.getTime()).toBeGreaterThanOrEqual(before - 5000); // the database's own clock
    expect(await lastSignIn(w.samInA.id)).toEqual(t0);
  });

  it("each organisation's admin sees only the sign-in to their own organisation", async () => {
    const w = await world();
    const real = new Date(); // the database checks a staff session against its own clock
    const r = await signIn(w.sam.email, later); // Sam signs in to A; never to B
    expect(r.ok).toBe(true);
    const a = await createSession(owner, { userId: w.adminA.id, activeOrganizationId: w.orgA.id, ipAddress: null, userAgent: null, now: real, timings });
    const b = await createSession(owner, { userId: w.adminB.id, activeOrganizationId: w.orgB.id, ipAddress: null, userAgent: null, now: real, timings });
    const seenByA = (await listPeople(db, await ctxOf(a.token, real))).find((p) => p.userId === w.sam.id);
    const seenByB = (await listPeople(db, await ctxOf(b.token, real))).find((p) => p.userId === w.sam.id);
    expect(seenByA?.lastSignInAt).toEqual(later);
    expect(seenByB).toBeDefined();
    expect(seenByB?.lastSignInAt).toBeNull();
    // The account-wide time is not handed to the Users page at all any more.
    expect(seenByB).not.toHaveProperty("lastLoginAt");
  });

  it("the application's account cannot write the time itself, even as a Super Admin", async () => {
    const w = await world();
    const real = new Date();
    const a = await createSession(owner, { userId: w.adminA.id, activeOrganizationId: w.orgA.id, ipAddress: null, userAgent: null, now: real, timings });
    const asAdmin = staffDb(db, await ctxOf(a.token, real));
    await expect(asAdmin.organizationMember.update({ where: { id: w.samInA.id }, data: { lastSignInAt: later } })).rejects.toThrow(/recorded by the database only/);
    expect(await lastSignIn(w.samInA.id)).toBeNull();
    // An ordinary change by the same admin still works.
    await asAdmin.organizationMember.update({ where: { id: w.samInA.id }, data: { status: "SUSPENDED" } });
    expect(await lastSignIn(w.samInA.id)).toBeNull();
  });
});
