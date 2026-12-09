import { connection } from "next/server";
import { type ConcurrencyGate, createConcurrencyGate } from "@/lib/auth/concurrency-gate";
import { getDb } from "@/lib/db";
import { publicApplyDb } from "@/lib/db-context";
import { getEnv } from "@/lib/env";
import { guarded } from "@/lib/http/handler";
import { busyResponse, checkFolder, healthResponse, runHealthChecks, sessionTimeZoneOf } from "@/lib/ops/health";
import { fileStorageDir } from "@/lib/recruitment/storage";
import { logger } from "@/lib/security/logger";

// GET /api/health: {"status":"ok"} (200) or {"status":"unavailable"} (503), for the scheduled health check and an
// outside uptime monitor. Anyone may ask, so it reveals nothing (no version, no counts, no reason) and does little:
// one query that reads no table, in the public context, and a look at the file folder. At most two checks run at
// once per server process; further callers are told "busy". It never reads a cookie or touches a session.
const globalForGate = globalThis as unknown as { __hrHealthGate?: ConcurrencyGate };
// Longer than hr_runtime's statement_timeout (30 s), so a query the database is still working on keeps its place.
const HOLD_LIMIT_MS = 35_000;

export const GET = guarded("health", async () => {
  // The answer is about this moment: it must never be prepared at build time.
  await connection();
  const release = (globalForGate.__hrHealthGate ??= createConcurrencyGate(2)).tryEnter();
  if (!release) return busyResponse();
  try {
    const env = getEnv();
    const db = publicApplyDb(getDb());
    const result = await runHealthChecks({
      sessionTimeZone: () => sessionTimeZoneOf(db),
      checkFileStore: () => checkFolder(fileStorageDir()),
      // Production must use UTC (src/lib/db.ts); elsewhere only when the setting asks for it.
      requireUtc: env.DB_SESSION_TIME_ZONE === "UTC" || env.NODE_ENV === "production",
    });
    // The place is given back when the query has really ended, but never later than HOLD_LIMIT_MS: a connection that
    // hangs without ever failing must not keep health "busy" after the database has recovered.
    const cap = setTimeout(release, HOLD_LIMIT_MS);
    void result.done.finally(() => {
      clearTimeout(cap);
      release();
    });
    if (!result.ok) logger.warn("health.check_failed", { problems: result.problems });
    return healthResponse(result);
  } catch (error) {
    release();
    throw error;
  }
});
