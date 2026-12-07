import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/lib/env";

const base = {
  DATABASE_URL: "postgresql://hr_runtime:pw@localhost:5432/hr_recruitment",
  MIGRATION_DATABASE_URL: "postgresql://hr_app:pw@localhost:5432/hr_recruitment",
  AUTH_SECRET: "x".repeat(40),
  APP_ORIGIN: "http://localhost:3000",
};

describe("environment settings", () => {
  it("applies the approved defaults", () => {
    const env = parseEnv(base);
    expect(env.SESSION_IDLE_MINUTES).toBe(60);
    expect(env.SESSION_ABSOLUTE_HOURS).toBe(12);
    expect(env.SESSION_TOUCH_INTERVAL_SECONDS).toBe(60);
    expect(env.TRUSTED_PROXY_HOPS).toBe(0);
    expect(env.LOGIN_ATTEMPT_RETENTION_DAYS).toBe(14);
  });
  it("refuses to run the app as the owner account", () => {
    expect(() => parseEnv({ ...base, DATABASE_URL: "postgresql://hr_app:pw@localhost:5432/hr_recruitment" })).toThrow(/restricted runtime account/);
  });
  it("requires the migration URL, if given, to be the owner account", () => {
    expect(() => parseEnv({ ...base, MIGRATION_DATABASE_URL: "postgresql://hr_runtime:pw@localhost:5432/x" })).toThrow(/owner account/);
  });
  it("rejects a short secret and never prints values", () => {
    try {
      parseEnv({ ...base, AUTH_SECRET: "short" });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e.message).toMatch(/AUTH_SECRET/);
      expect(e.message).not.toContain("short");
    }
  });
  it("rejects absolute timeout shorter than idle timeout", () => {
    expect(() => parseEnv({ ...base, SESSION_IDLE_MINUTES: "180", SESSION_ABSOLUTE_HOURS: "1" })).toThrow(/absolute/);
  });
  it("has no email service and no test links unless they are set", () => {
    const env = parseEnv(base);
    expect(env.EMAIL_PROVIDER).toBe("none");
    expect(env.INVITATION_TEST_LINKS).toBe("off");
  });
  it("needs a host and a sender address for SMTP, and a user only together with its password", () => {
    const smtp = { ...base, EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.test", EMAIL_FROM: "CafeOS <no-reply@example.test>" };
    expect(parseEnv(smtp)).toMatchObject({ EMAIL_PROVIDER: "smtp", SMTP_PORT: 587 });
    expect(parseEnv({ ...smtp, EMAIL_FROM: "no-reply@example.test", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_PORT: "465", SMTP_SECURE: "true" }).SMTP_PORT).toBe(465);
    expect(() => parseEnv({ ...smtp, SMTP_HOST: undefined })).toThrow(/SMTP_HOST/);
    expect(() => parseEnv({ ...smtp, EMAIL_FROM: undefined })).toThrow(/EMAIL_FROM/);
    expect(() => parseEnv({ ...smtp, EMAIL_FROM: "not an address" })).toThrow(/EMAIL_FROM/);
    expect(() => parseEnv({ ...smtp, EMAIL_FROM: "A <a@example.test>\r\nBcc: b@example.test" })).toThrow(/EMAIL_FROM/);
    expect(() => parseEnv({ ...smtp, SMTP_USER: "u" })).toThrow(/SMTP_PASSWORD/);
    expect(() => parseEnv({ ...base, EMAIL_PROVIDER: "sendmail" })).toThrow(/EMAIL_PROVIDER/);
    try {
      parseEnv({ ...smtp, SMTP_USER: "u", SMTP_PASSWORD: "hunter2-secret", EMAIL_FROM: "bad" });
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e.message).not.toContain("hunter2-secret");
    }
  });
  it("allows test invitation links only against a test database, never in production or beside an email service", () => {
    const testDb = { ...base, DATABASE_URL: "postgresql://hr_runtime:pw@localhost:5432/hr_recruitment_test", MIGRATION_DATABASE_URL: undefined, INVITATION_TEST_LINKS: "on" };
    expect(parseEnv(testDb).INVITATION_TEST_LINKS).toBe("on");
    // The real database, and names that only look similar.
    for (const name of ["hr_recruitment", "hr_recruitment_test_copy", "test", "hr_recruitment_testing", "hr_recruitment_TEST"]) {
      expect(() => parseEnv({ ...testDb, DATABASE_URL: `postgresql://hr_runtime:pw@localhost:5432/${name}` }), name).toThrow(/INVITATION_TEST_LINKS.*testing only/);
    }
    expect(() => parseEnv({ ...testDb, NODE_ENV: "production", APP_ORIGIN: "https://hr.example.com" })).toThrow(/never in production/);
    expect(() => parseEnv({ ...testDb, EMAIL_PROVIDER: "smtp", SMTP_HOST: "smtp.example.test", EMAIL_FROM: "a@example.test" })).toThrow(/INVITATION_TEST_LINKS/);
    expect(() => parseEnv({ ...testDb, INVITATION_TEST_LINKS: "yes" })).toThrow(/INVITATION_TEST_LINKS/);
  });
  it("requires https in production and limits proxy hops", () => {
    expect(() => parseEnv({ ...base, NODE_ENV: "production" })).toThrow(/https/);
    expect(parseEnv({ ...base, NODE_ENV: "production", APP_ORIGIN: "https://hr.example.com" }).NODE_ENV).toBe("production");
    expect(() => parseEnv({ ...base, TRUSTED_PROXY_HOPS: "9" })).toThrow();
  });
});
