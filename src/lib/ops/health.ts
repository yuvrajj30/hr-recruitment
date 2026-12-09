// The checks behind /api/health (Milestone 7, WP5): is the app able to serve people right now?
//   - database:  one query that touches no table answers within the time limit
//   - time_zone: the connection uses UTC when the app needs it (timestamps are wrong otherwise, see src/lib/db.ts)
//   - file_store: the folder for resumes and uploads exists and can be read and written
// The caller learns only "ok" or "unavailable". Which check failed goes to the app's log, never into the answer.
import fs from "fs";
import type { Db } from "@/lib/db";
import { jsonResponse } from "@/lib/http/responses";

export type HealthProblem = "database" | "time_zone" | "file_store";
export type HealthResult = { ok: boolean; problems: HealthProblem[] };

export type HealthDeps = {
  sessionTimeZone: () => Promise<string>;
  checkFileStore: () => Promise<void>;
  requireUtc: boolean;
  timeoutMs?: number;
};

const TIMED_OUT = Symbol("timed out");

// `done` settles only when every check has really ended, so the caller can keep its place in the queue until then:
// a database that hangs must not let health requests pile up underneath the time limit.
export async function runHealthChecks(deps: HealthDeps): Promise<HealthResult & { done: Promise<void> }> {
  const timeoutMs = deps.timeoutMs ?? 3_000;
  const zone = deps.sessionTimeZone();
  const files = deps.checkFileStore();
  const done = Promise.allSettled([zone, files]).then(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs)));
  const settle = <T>(p: Promise<T>) => Promise.race([p.then((value) => ({ value }), () => null), limit]);
  const [z, f] = await Promise.all([settle(zone), settle(files)]);
  clearTimeout(timer);

  const problems: HealthProblem[] = [];
  if (z === TIMED_OUT || z === null) problems.push("database");
  else if (deps.requireUtc && z.value !== "UTC") problems.push("time_zone");
  if (f === TIMED_OUT || f === null) problems.push("file_store");
  return { ok: problems.length === 0, problems, done };
}

// One query that reads no table, run in whatever context the caller gives (the route uses the public context, which
// may read nothing but published jobs).
export async function sessionTimeZoneOf(db: Db): Promise<string> {
  const rows = await db.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
  return rows[0].tz;
}

export async function checkFolder(dir: string): Promise<void> {
  const stat = await fs.promises.stat(dir);
  if (!stat.isDirectory()) throw new Error("not a folder");
  await fs.promises.access(dir, fs.constants.R_OK | fs.constants.W_OK);
}

export function healthResponse(result: HealthResult): Response {
  return result.ok ? jsonResponse({ status: "ok" }) : jsonResponse({ status: "unavailable" }, 503);
}

export function busyResponse(): Response {
  return jsonResponse({ status: "busy" }, 503, { headers: { "retry-after": "5" } });
}
