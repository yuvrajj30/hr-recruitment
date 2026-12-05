// Shared set-up for the screening-form database tests (Form Builder step 4), against the DISPOSABLE test database only.
// Two organisations, each with a Super Admin, an HR Manager and an Employee, a published job, and helpers to add a
// candidate with an application and a published screening template. Everything is removed again by teardown().
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { createDb, type Db } from "@/lib/db";
import { realRoleIds } from "./roles-helper";
import { pgSessionToken, purgeTestAuditRows } from "./session-helper";

export const ownerUrl = process.env.TEST_OWNER_URL;
export const runtimeUrl = process.env.TEST_RUNTIME_URL;
export const maintenanceUrl = process.env.TEST_MAINTENANCE_URL;
const isTestDb = (u?: string) => Boolean(u && /_test\b/.test(new URL(u).pathname));
export const enabled = isTestDb(ownerUrl) && isTestDb(runtimeUrl) && isTestDb(maintenanceUrl);
export const rnd = () => randomBytes(4).toString("hex");
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = () => { const token = randomBytes(32).toString("base64url"); return { token, hash: sha(token) }; };

export type K = "a" | "b";
export type Who = "sa" | "hr" | "emp";
export type Result = { rows: Record<string, unknown>[]; error?: string };
export type Org = { org: string; user: Record<Who, string>; job: string };
export type Candidate = { profile: string; oc: string; app: string };

// The fields every test template starts with: one of each type a candidate form may hold.
export const SCREENING_FIELDS = [
  { key: "intro", label: "About this form", type: "SECTION" },
  { key: "permit", label: "Do you have a work permit?", type: "YES_NO", required: true },
  { key: "city", label: "Which city do you live in?", type: "SHORT_TEXT" },
  { key: "why", label: "Why this job?", type: "LONG_TEXT", config: { maxLength: 1000 } },
  { key: "mail", label: "Another email", type: "EMAIL" },
  { key: "phone", label: "Another phone", type: "PHONE" },
  { key: "site", label: "Portfolio", type: "URL" },
  { key: "years", label: "Years of experience", type: "NUMBER", config: { min: 0, max: 50, integer: true } },
  { key: "start", label: "Earliest start", type: "DATE" },
  { key: "shift", label: "Preferred shift", type: "DROPDOWN", options: [{ key: "am", label: "Morning" }, { key: "pm", label: "Evening" }] },
  { key: "travel", label: "Can you travel?", type: "RADIO", options: [{ key: "y", label: "Yes" }, { key: "n", label: "No" }] },
  { key: "langs", label: "Languages", type: "CHECKBOXES", options: [{ key: "en", label: "English" }, { key: "hi", label: "Hindi" }] },
  { key: "cert", label: "Certificates", type: "FILE_UPLOAD", config: { maxFiles: 3, kinds: ["photo", "pdf"] } },
];

export class World {
  owner!: Db;
  raw!: Client;
  rt!: Client;
  rt2!: Client;
  mt!: Client;
  o = {} as Record<K, Org>;
  private orgIds: string[] = [];
  private userIds: string[] = [];
  private started = new Date();

  async setup(tag: string): Promise<void> {
    this.started = new Date();
    this.owner = createDb(ownerUrl!, { max: 2 });
    this.raw = new Client({ connectionString: ownerUrl, options: "-c TimeZone=UTC" });
    this.rt = new Client({ connectionString: runtimeUrl, options: "-c TimeZone=UTC" });
    this.rt2 = new Client({ connectionString: runtimeUrl, options: "-c TimeZone=UTC" });
    this.mt = new Client({ connectionString: maintenanceUrl, options: "-c TimeZone=UTC" });
    await Promise.all([this.raw.connect(), this.rt.connect(), this.rt2.connect(), this.mt.connect()]);
    const role = await realRoleIds(this.owner);
    const keyOf: Record<Who, "SUPER_ADMIN" | "HR_MANAGER" | "EMPLOYEE"> = { sa: "SUPER_ADMIN", hr: "HR_MANAGER", emp: "EMPLOYEE" };
    for (const k of ["a", "b"] as const) {
      const user = {} as Record<Who, string>;
      for (const who of ["sa", "hr", "emp"] as const) {
        user[who] = (await this.owner.user.create({ data: { email: `${who}-${k}-${rnd()}@${tag}.example.test`, name: `${who.toUpperCase()} ${k}` } })).id;
        this.userIds.push(user[who]);
      }
      const org = await this.owner.organization.create({ data: { slug: `${tag}-${k}-${rnd()}${rnd()}`, name: `Screening ${k}`, ownerUserId: user.sa, timezone: "Asia/Kolkata" } });
      this.orgIds.push(org.id);
      for (const who of ["sa", "hr", "emp"] as const) {
        await this.owner.organizationMember.create({ data: { organizationId: org.id, userId: user[who], status: "ACTIVE", joinedAt: new Date(), roles: { create: [{ roleId: role[keyOf[who]] }] } } });
      }
      const job = await this.owner.jobOpening.create({ data: { organizationId: org.id, slug: `job-${rnd()}`, title: `Barista ${k}`, description: "Synthetic job.", employmentType: "FULL_TIME", workMode: "ON_SITE", createdById: user.hr, status: "PUBLISHED", publishedAt: new Date() } });
      this.o[k] = { org: org.id, user, job: job.id };
    }
  }

  async teardown(): Promise<void> {
    const { raw, orgIds } = this;
    if (raw && orgIds.length) {
      // Applications first: their links, submissions, answers and staged files go with them by cascade.
      await raw.query(`DELETE FROM candidate_documents WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM application_status_history WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM applications WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM organization_candidates WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM candidate_profiles WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM form_templates WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM job_openings WHERE organization_id = ANY($1)`, [orgIds]);
      await raw.query(`DELETE FROM notifications WHERE organization_id = ANY($1)`, [orgIds]).catch(() => undefined);
      // Rate events carry no organisation: remove those written while these tests ran.
      await raw.query(`DELETE FROM form_link_rate_events WHERE created_at >= $1`, [this.started]).catch(() => undefined);
      await this.owner.session.deleteMany({ where: { userId: { in: this.userIds } } });
      await this.owner.organizationMember.deleteMany({ where: { organizationId: { in: orgIds } } });
      await purgeTestAuditRows(this.owner, orgIds);
      await this.owner.organization.deleteMany({ where: { id: { in: orgIds } } });
      await this.owner.user.deleteMany({ where: { id: { in: this.userIds } } });
    }
    await this.owner?.$disconnect();
    await Promise.all([this.raw?.end(), this.rt?.end(), this.rt2?.end(), this.mt?.end()]);
  }

  // A statement in one transaction on `c`, in the given mode.
  async run(c: Client, mode: { k: K; who: Who } | "maintenance" | { token: string } | "none", sql: string, params: unknown[] = []): Promise<Result> {
    if (mode === "maintenance") c = this.mt;
    await c.query("BEGIN");
    try {
      if (mode === "maintenance") await c.query(`SELECT set_config('app.mode', 'maintenance', true)`);
      else if (mode === "none") { /* no context at all */ }
      else if ("token" in mode) await c.query(`SELECT set_config('app.mode', 'candidate_form', true), set_config('app.form_token', $1, true)`, [mode.token]);
      else await c.query(`SELECT set_config('app.mode', 'staff', true), set_config('app.session_token', $1, true)`, [await pgSessionToken(this.raw, this.o[mode.k].user[mode.who], this.o[mode.k].org)]);
      const r = await c.query(sql, params);
      await c.query("COMMIT");
      return { rows: r.rows };
    } catch (e) {
      await c.query("ROLLBACK");
      return { rows: [], error: (e as Error).message };
    }
  }
  as = (k: K, who: Who, sql: string, params: unknown[] = []) => this.run(this.rt, { k, who }, sql, params);
  link = (token: string, sql: string, params: unknown[] = []) => this.run(this.rt, { token }, sql, params);
  rawError = (sql: string, params: unknown[] = []) => this.raw.query(sql, params).then(() => undefined, (e: Error) => e.message);

  // A candidate of `k` with one application to the job, in `stage`.
  async candidate(k: K, stage = "UNDER_REVIEW", name = "Asha"): Promise<Candidate> {
    const { raw } = this;
    const profile = (await raw.query(`INSERT INTO candidate_profiles (id, organization_id, email, full_name, phone, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, '9800000000', now()) RETURNING id`, [this.o[k].org, `${name.toLowerCase()}-${rnd()}@screening.example.test`, name])).rows[0].id;
    const oc = (await raw.query(`INSERT INTO organization_candidates (id, organization_id, candidate_id, updated_at) VALUES (gen_random_uuid(), $1, $2, now()) RETURNING id`, [this.o[k].org, profile])).rows[0].id;
    const app = (await raw.query(`INSERT INTO applications (id, organization_id, reference_number, organization_candidate_id, job_id, stage, stage_changed_at, profile_snapshot, consent_accepted_at, privacy_notice_version, age_confirmed_at, applied_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now(), '{"fullName":"x"}', now(), 'test', now(), now(), now()) RETURNING id`, [this.o[k].org, `SCR-${rnd()}${rnd()}`, oc, this.o[k].job, stage])).rows[0].id;
    return { profile, oc, app };
  }

  // A published RECRUITMENT template with one version, written by the owner account (the builder functions for
  // recruitment templates arrive in migration 20261204000100).
  async rawTemplate(k: K, fields: unknown[] = SCREENING_FIELDS, purpose = "HR_SCREENING"): Promise<{ template: string; version: string }> {
    const { raw } = this;
    const template = randomUUID();
    const version = randomUUID();
    await raw.query(`INSERT INTO form_templates (id, organization_id, title, purpose, family, status, created_by_id, updated_at)
      VALUES ($1, $2, 'Screening', $3::"FormPurpose", 'RECRUITMENT', 'PUBLISHED', $4, now())`, [template, this.o[k].org, purpose, this.o[k].user.hr]);
    await raw.query(`INSERT INTO form_template_versions (id, organization_id, template_id, number, fields, published_by_id, published_at)
      VALUES ($1, $2, $3, 1, $4::jsonb, $5, now())`, [version, this.o[k].org, template, JSON.stringify(SCREENING_FIELDS === fields ? fields : fields), this.o[k].user.hr]);
    await raw.query(`UPDATE form_templates SET current_version_id = $1 WHERE id = $2`, [version, template]);
    return { template, version };
  }

  // A link row written by the owner account (no function), for the table tests.
  async rawLink(k: K, c: Candidate, t: { template: string; version: string }, hash = newToken().hash): Promise<string> {
    return (await this.raw.query(`INSERT INTO form_assignments (id, organization_id, application_id, template_id, version_id, assigned_by_id, status, access_token_hash, token_expires_at, notice_version)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'PENDING', $6, now() + interval '7 days', '2026-12-1') RETURNING id`,
      [this.o[k].org, c.app, t.template, t.version, this.o[k].user.hr, hash])).rows[0].id;
  }
  // A published screening template made through the builder's own functions (migration 20261204000100).
  async screeningTemplate(k: K, fields: unknown[] = SCREENING_FIELDS, purpose = "HR_SCREENING"): Promise<string> {
    const r = await this.as(k, "hr", `SELECT app_form_create_template('Screening', NULL, 'RECRUITMENT', $1::"FormPurpose", NULL, NULL, NULL)::text AS id`, [purpose]);
    if (r.error) throw new Error(r.error);
    const id = r.rows[0]!.id as string;
    for (const sql of [`SELECT app_form_save_fields($1::uuid, $2::jsonb)::text`, `SELECT app_form_publish($1::uuid)::text`]) {
      const x = await this.as(k, "hr", sql, sql.includes("$2") ? [id, JSON.stringify(fields)] : [id]);
      if (x.error) throw new Error(x.error);
    }
    return id;
  }

  // HR sends a link (app_rform_send); returns the assignment id and the raw token.
  async send(k: K, app: string, template: string, days = 7, who: Who = "hr"): Promise<{ id: string; token: string; hash: string }> {
    const t = newToken();
    const r = await this.as(k, who, `SELECT app_rform_send($1::uuid, $2::uuid, $3, $4, '2026-12-1')::text AS id`, [app, template, t.hash, days]);
    if (r.error) throw new Error(r.error);
    return { id: r.rows[0]!.id as string, ...t };
  }
}
