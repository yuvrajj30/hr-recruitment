import "server-only";
import { z } from "zod";

// Every setting the app needs is checked here, once, with clear error messages.
// The app refuses to start with missing or unsafe settings instead of failing later.

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\/\S+$/, "must be a postgresql:// address");

// A plain address, or a name followed by an address in angle brackets; one line.
const EMAIL_FROM_SHAPE = /^(?:[^<>@\r\n]{1,100} <[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/;

const usernameOf = (url: string) => decodeURIComponent(new URL(url).username);

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

    // The running app connects with the restricted account (hr_runtime).
    DATABASE_URL: postgresUrl,
    // Only migrations and seeding use the owner account (hr_app). The running app never needs it.
    MIGRATION_DATABASE_URL: postgresUrl.optional(),
    DB_OWNER_ROLE: z.string().min(1).default("hr_app"),
    // The scheduled housekeeping job's own account (see src/lib/maintenance-env.ts). The web app must never hold its
    // connection: it is named here only so the app can refuse to start with it.
    DB_MAINTENANCE_ROLE: z.string().min(1).default("hr_maintenance"),
    MAINTENANCE_DATABASE_URL: z.string().optional(),
    // "UTC" makes every database connection use UTC, which timestamps need to be stored and read
    // correctly (see src/lib/db.ts). Unset = the database server's own time zone (legacy behaviour),
    // kept for an existing database until its historical timestamps have been corrected.
    DB_SESSION_TIME_ZONE: z.enum(["UTC"]).optional(),

    // Secret used to scramble login identifiers before they are stored (HMAC).
    AUTH_SECRET: z.string().min(32, "must be at least 32 characters"),

    // Where this app is served from. Used for the cross-site request (CSRF) check.
    APP_ORIGIN: z.string().url(),

    // Session timeouts (approved: 60 minutes idle, 12 hours absolute).
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(480).default(60),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(72).default(12),
    // last_seen_at is written at most once per this many seconds per session.
    SESSION_TOUCH_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(900).default(60),

    // How many trusted reverse proxies sit in front of the app (0 = none).
    // Client IP headers are ONLY believed when this is above 0.
    TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
    CLIENT_IP_HEADER: z
      .string()
      .min(1)
      .default("x-forwarded-for")
      .transform((v) => v.trim().toLowerCase()),

    // Retention for rows used only for rate limiting and housekeeping.
    LOGIN_ATTEMPT_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    SESSION_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),

    // Email. Invitation links are emailed to the invited address; with no service set up ("none") invitations are
    // switched off. SMTP is offered by every mail provider.
    EMAIL_PROVIDER: z.enum(["none", "smtp"]).default("none"),
    EMAIL_FROM: z.string().trim().max(254).optional(),
    SMTP_HOST: z.string().trim().min(1).max(253).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    // "true" = TLS from the first byte (port 465). Otherwise the connection must upgrade (STARTTLS) before sending.
    SMTP_SECURE: z.enum(["true", "false"]).optional(),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASSWORD: z.string().min(1).optional(),
    // TEST ONLY: show the invitation link to the person who made it instead of emailing it. Accepted only against a
    // database whose name ends in "_test", never in production, and never together with an email service.
    INVITATION_TEST_LINKS: z.enum(["on", "off"]).default("off"),
  })
  .superRefine((env, ctx) => {
    if (env.SESSION_ABSOLUTE_HOURS * 60 < env.SESSION_IDLE_MINUTES) {
      ctx.addIssue({
        code: "custom",
        path: ["SESSION_ABSOLUTE_HOURS"],
        message: "absolute timeout must not be shorter than the idle timeout",
      });
    }
    if (usernameOf(env.DATABASE_URL) === env.DB_OWNER_ROLE) {
      ctx.addIssue({
        code: "custom",
        path: ["DATABASE_URL"],
        message: `must use the restricted runtime account, not the owner account "${env.DB_OWNER_ROLE}"`,
      });
    }
    if (usernameOf(env.DATABASE_URL) === env.DB_MAINTENANCE_ROLE) {
      ctx.addIssue({
        code: "custom",
        path: ["DATABASE_URL"],
        message: `must use the restricted runtime account, not the maintenance account "${env.DB_MAINTENANCE_ROLE}"`,
      });
    }
    if (env.MAINTENANCE_DATABASE_URL !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["MAINTENANCE_DATABASE_URL"],
        message: "must not be given to the web app or its tools: only the scheduled job reads it, from .env.maintenance",
      });
    }
    if (env.MIGRATION_DATABASE_URL && usernameOf(env.MIGRATION_DATABASE_URL) !== env.DB_OWNER_ROLE) {
      ctx.addIssue({
        code: "custom",
        path: ["MIGRATION_DATABASE_URL"],
        message: `must use the owner account "${env.DB_OWNER_ROLE}"`,
      });
    }
    if (env.EMAIL_PROVIDER === "smtp") {
      if (!env.SMTP_HOST) ctx.addIssue({ code: "custom", path: ["SMTP_HOST"], message: "is required when EMAIL_PROVIDER is smtp" });
      // A plain address, or a name followed by an address in angle brackets; one line.
      if (!env.EMAIL_FROM || !EMAIL_FROM_SHAPE.test(env.EMAIL_FROM)) {
        ctx.addIssue({ code: "custom", path: ["EMAIL_FROM"], message: 'is required when EMAIL_PROVIDER is smtp: an address, or "Name <address>"' });
      }
      if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
        ctx.addIssue({ code: "custom", path: ["SMTP_PASSWORD"], message: "SMTP_USER and SMTP_PASSWORD must be given together" });
      }
    }
    if (env.INVITATION_TEST_LINKS === "on") {
      const database = decodeURIComponent(new URL(env.DATABASE_URL).pathname).replace(/^\//, "");
      if (!database.endsWith("_test")) {
        ctx.addIssue({ code: "custom", path: ["INVITATION_TEST_LINKS"], message: 'is for testing only: the database name must end in "_test"' });
      }
      if (env.NODE_ENV === "production") {
        ctx.addIssue({ code: "custom", path: ["INVITATION_TEST_LINKS"], message: "is for testing only: never in production" });
      }
      if (env.EMAIL_PROVIDER !== "none") {
        ctx.addIssue({ code: "custom", path: ["INVITATION_TEST_LINKS"], message: "cannot be on while an email service is set up: with a service, links are emailed" });
      }
    }
    if (env.NODE_ENV === "production" && !env.APP_ORIGIN.startsWith("https://")) {
      ctx.addIssue({
        code: "custom",
        path: ["APP_ORIGIN"],
        message: "must be an https:// address in production",
      });
    }
  });

export type Env = z.infer<typeof schema>;

// Thrown when a setting is missing or unsafe. Its message lists setting NAMES and problems only,
// never values, so it is safe to show in logs.
export class EnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvError";
  }
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "env"}: ${i.message}`);
    // Only setting NAMES and problems are listed, never the values.
    throw new EnvError(`Invalid environment settings:\n${lines.join("\n")}`);
  }
  return result.data;
}

let cached: Env | undefined;
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
