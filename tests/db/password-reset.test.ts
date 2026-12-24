// "Forgot password" against the DISPOSABLE test database: the service, and the three database functions called
// directly as the app's restricted account (migration 20261224000000_password_reset).
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionTimings } from "@/lib/auth/config";
import { loginWithPassword } from "@/lib/auth/login-service";
import { completePasswordReset, lookupPasswordReset, requestPasswordReset, RESET_LINK_NOT_VALID } from "@/lib/auth/password-reset";
import type { EmailMessage } from "@/lib/email/sender";
import { createDb, type Db } from "@/lib/db";
import { realRoleIds } from "./roles-helper";
import { createTestSession } from "./session-helper";

const ownerUrl = process.env.TEST_OWNER_URL;
const runtimeUrl = process.env.TEST_RUNTIME_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl);
const timings = sessionTimings({ SESSION_IDLE_MINUTES: 60, SESSION_ABSOLUTE_HOURS: 12, SESSION_TOUCH_INTERVAL_SECONDS: 60 });
const rnd = () => randomBytes(4).toString("hex");
const DOMAIN = "reset-test.example.test";
const OLD = "Old-Horse-Battery-77";
const NEW = "Fresh-Kettle-Morning-42";
const SECRET = "reset-test-secret-0123456789abcdef0123456789";
// A fresh documentation address per call: the database limits links per address too.
const addr = () => `2001:db8:${rnd().slice(0, 4)}:${rnd().slice(0, 4)}::${rnd().slice(0, 4)}`;

describe.skipIf(!enabled)("forgot password (test database)", () => {
  let owner: Db;
  let db: Db;
  let raw: Client;
  let role: Record<string, string>;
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
      const users = await owner.user.findMany({ where: { email: { endsWith: `@${DOMAIN}` } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // The database audits each request and reset itself, with no organisation: remove those rows (test database only).
      await owner.$transaction(async (tx) => {
        const [{ name }] = await tx.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
        if (!/_test$/.test(name)) throw new Error(`refusing to clean up on "${name}"`);
        await tx.$executeRawUnsafe(`ALTER TABLE "audit_logs" DISABLE TRIGGER "audit_logs_append_only"`);
        await tx.$executeRaw`DELETE FROM "audit_logs" WHERE "actor_user_id" = ANY(${ids}::uuid[]) OR "organization_id" = ANY(${orgIds}::uuid[])`;
        await tx.$executeRawUnsafe(`ALTER TABLE "audit_logs" ENABLE TRIGGER "audit_logs_append_only"`);
      });
      await owner.session.deleteMany({ where: { userId: { in: ids } } });
      await owner.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await owner.user.deleteMany({ where: { id: { in: ids } } }); // their reset rows go with them
      await owner.$disconnect();
    }
    await db?.$disconnect();
    await raw?.end();
  });

  // An account that can sign in, with OLD as its password. `member: false` gives one with no workspace.
  async function account(opts: { status?: "ACTIVE" | "DISABLED"; member?: boolean } = {}) {
    const email = `p-${rnd()}@${DOMAIN}`;
    const user = await owner.user.create({ data: { email, name: "Priya Rao", status: opts.status ?? "ACTIVE" } });
    await owner.$executeRaw`UPDATE "users" SET "password_hash" = crypt(${OLD}, gen_salt('bf', 4)) WHERE "id" = ${user.id}::uuid`;
    if (opts.member !== false) {
      const org = await owner.organization.create({ data: { slug: `r-${rnd()}${rnd()}`, name: "Reset Org", ownerUserId: user.id } });
      orgIds.push(org.id);
      await owner.organizationMember.create({ data: { organizationId: org.id, userId: user.id, status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role.EMPLOYEE! }] } } });
    }
    return { email, user };
  }

  // Asks for a link the way the app does, and returns the token from the test-site output (null when none was made).
  async function ask(email: string, ipAddress: string | null = addr()) {
    const lines: string[] = [];
    await requestPasswordReset({ db, now: new Date(), appOrigin: "https://hr.example.test", delivery: { mode: "test-links" }, ipAddress, printTestLink: (l) => lines.push(l) }, email);
    const token = lines[0]?.match(/\/reset-password\/([A-Za-z0-9_-]{43})$/)?.[1] ?? null;
    return { token, lines };
  }
  const complete = (token: unknown, password = NEW, confirmPassword = password) =>
    completePasswordReset({ db, now: new Date(), authSecret: SECRET, client: { ipAddress: addr(), userAgent: "vitest" } }, token, { password, confirmPassword });
  const signIn = (email: string, password: string) =>
    loginWithPassword(db, { email, password, ipAddress: addr(), userAgent: "vitest", now: new Date(), timings, authSecret: SECRET });
  // Moves this account's links back in time (owner account), as if they had been made `minutes` ago.
  const age = (userId: string, minutes: number) =>
    owner.$executeRaw`UPDATE "password_resets" SET "created_at" = "created_at" - make_interval(mins => ${minutes}), "expires_at" = "expires_at" - make_interval(mins => ${minutes})
                      WHERE "user_id" = ${userId}::uuid`;
  const asApp = (sql: string, params: unknown[] = []) => raw.query(sql, params).then(() => null, (e: Error) => e.message);

  it("makes a link only for an account that can sign in, and says nothing either way", async () => {
    const good = await account();
    const r = await ask(` ${good.email.toUpperCase()} `);
    expect(r.token).not.toBeNull();
    expect(r.lines[0]).toContain("TEST ONLY");
    expect(await lookupPasswordReset(db, r.token)).toEqual({ email: good.email });

    for (const other of [`nobody-${rnd()}@${DOMAIN}`, (await account({ status: "DISABLED" })).email, (await account({ member: false })).email, "not an email"]) {
      expect((await ask(other)).token, other).toBeNull();
    }
  });

  it("sets the new password, ends every session, and works only once", async () => {
    const { email, user } = await account();
    await createTestSession(owner, user.id, null);
    await createTestSession(owner, user.id, null);
    const { token } = await ask(email);
    await complete(token);
    expect((await signIn(email, OLD)).ok).toBe(false);
    expect((await signIn(email, NEW)).ok).toBe(true);
    const sessions = await owner.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } });
    expect(sessions.slice(0, 2).map((s) => s.revokedReason)).toEqual(["password_reset", "password_reset"]);
    // Used: the same link is refused, and the page shows nothing for it.
    await expect(complete(token, "Another-Lamp-Window-93")).rejects.toThrow(RESET_LINK_NOT_VALID);
    expect(await lookupPasswordReset(db, token)).toBeNull();
    // A test link proves nothing about the address.
    expect((await owner.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt).toBeNull();
  });

  it("refuses two uses at the same moment: exactly one wins", async () => {
    const { email } = await account();
    const { token } = await ask(email);
    const results = await Promise.allSettled([complete(token, "Twin-Lamp-Window-31"), complete(token, "Twin-Lamp-Window-32")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("checks the strength and both copies before changing anything", async () => {
    const { email } = await account();
    const { token } = await ask(email);
    await expect(complete(token, "short")).rejects.toThrow(/stronger/);
    await expect(complete(token, NEW, "Something-Else-12345")).rejects.toThrow(/highlighted/);
    await expect(complete(token, `${email.split("@")[0]}-Pass-1234`)).rejects.toThrow(/stronger/);
    expect((await signIn(email, OLD)).ok).toBe(true); // unchanged, and the link still works
    expect(await lookupPasswordReset(db, token)).not.toBeNull();
  });

  it("makes no second link while a recent one works, keeps older links working, and closes them all when one is used", async () => {
    const { email, user } = await account();
    const first = await ask(email);
    expect((await ask(email)).token).toBeNull(); // the person already has a link from the last 10 minutes
    await age(user.id, 11);
    const second = await ask(email);
    expect(second.token).not.toBeNull();
    // Someone else asking does not cancel the link the person is about to use.
    expect(await lookupPasswordReset(db, first.token)).not.toBeNull();
    await complete(second.token);
    expect(await lookupPasswordReset(db, first.token)).toBeNull();
    await expect(complete(first.token)).rejects.toThrow(RESET_LINK_NOT_VALID);
  });

  it("refuses expired or made-up links", async () => {
    const { email, user } = await account();
    const { token } = await ask(email);
    await age(user.id, 31);
    expect(await lookupPasswordReset(db, token)).toBeNull();
    await expect(complete(token)).rejects.toThrow(RESET_LINK_NOT_VALID);
    await expect(complete("A".repeat(43))).rejects.toThrow(RESET_LINK_NOT_VALID);
    await expect(complete("short")).rejects.toThrow(RESET_LINK_NOT_VALID);
  });

  it("makes at most 5 links per account and 10 per network in an hour, counting an IPv6 /64 as one network", async () => {
    const { email, user } = await account();
    const made = [];
    for (let i = 0; i < 6; i++) {
      made.push((await ask(email)).token);
      await age(user.id, 11); // past the 10-minute pause, still inside the hour
    }
    expect(made.map(Boolean)).toEqual([true, true, true, true, true, false]);

    // Eleven accounts, each asked for from a different address inside the same /64: one network.
    const net = `2001:db8:${rnd().slice(0, 4)}:${rnd().slice(0, 4)}`;
    const results = [];
    for (let i = 0; i < 11; i++) results.push((await ask((await account()).email, `${net}::${(i + 1).toString(16)}`)).token);
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it("clears an earlier sign-in lock for that email, so the new password works at once", async () => {
    const { email } = await account();
    for (let i = 0; i < 5; i++) await signIn(email, "Wrong-Password-000");
    expect(await signIn(email, OLD)).toMatchObject({ ok: false, reason: "throttled" });
    await complete((await ask(email)).token);
    expect((await signIn(email, NEW)).ok).toBe(true);
  });

  it("emails the link when an email service is set up, and marks the address as proven when it is used", async () => {
    const { email, user } = await account();
    const sent: EmailMessage[] = [];
    await requestPasswordReset(
      { db, now: new Date(), appOrigin: "https://hr.example.test/", delivery: { mode: "email", sender: { send: async (m) => void sent.push(m) } }, ipAddress: addr() },
      email,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    const token = sent[0]!.text.match(/https:\/\/hr\.example\.test\/reset-password\/([A-Za-z0-9_-]{43})/)?.[1];
    await complete(token);
    expect((await owner.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt).not.toBeNull();
    const actions = (await owner.auditLog.findMany({ where: { actorUserId: user.id }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["auth.password_reset_requested", "auth.password_reset_completed"]);
  });

  it("gives the app's account no way into the table, and only the three functions", async () => {
    for (const sql of [`SELECT * FROM "password_resets"`, `INSERT INTO "password_resets" DEFAULT VALUES`, `DELETE FROM "password_resets"`, `UPDATE "password_resets" SET "used_at" = now()`]) {
      expect(await asApp(sql), sql).toMatch(/permission denied/);
    }
    const rls = await owner.$queryRaw<{ on: boolean }[]>`SELECT relrowsecurity AS on FROM pg_class WHERE relname = 'password_resets' AND relnamespace = 'public'::regnamespace`;
    expect(rls[0]?.on).toBe(true);
    // A malformed fingerprint or an unknown delivery is refused outright.
    expect(await asApp(`SELECT * FROM "app_password_reset_request"('a@b.c', 'nothex', 'EMAIL', now(), NULL)`)).toMatch(/invalid_request/);
    expect(await asApp(`SELECT * FROM "app_password_reset_request"('a@b.c', $1, 'OTHER', now(), NULL)`, ["a".repeat(64)])).toMatch(/invalid_request/);
  });
});
