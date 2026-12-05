import "server-only";
import type { Db } from "@/lib/db";
import { maintenanceDb } from "@/lib/db-context";
import type { FileStorage } from "@/lib/recruitment/storage";

const DAY_MS = 24 * 60 * 60 * 1000;
const isMissingFunction = (error: unknown) =>
  /42883|function .* does not exist/i.test(String((error as Error)?.message ?? "") + JSON.stringify((error as { meta?: unknown })?.meta ?? ""));

// The daily job's form steps (the scheduled job's own account only).
//   - Internal forms: open work whose filler left needs a new person (the database marks it), and form files nobody
//     refers to are deleted after 24 hours, from the database and then from the file store.
//   - Candidate screening forms: expired links are closed and their token hashes erased, uploads a candidate never
//     submitted are deleted after 24 hours, and files in the screening/ folder older than 24 hours that no row refers
//     to (an upload refused after the file was written) are removed from disk.
// Returns null when the database has neither step yet, so the daily job keeps working.
export async function runFormHousekeeping(db: Db, storage: FileStorage, now: Date = new Date()): Promise<{ filesRemoved: number } | null> {
  const mdb = maintenanceDb(db);
  let ran = false;
  let removed = 0;
  const removeAll = async (keys: string[]) => {
    for (const key of keys) await storage.remove(key).catch(() => undefined);
    removed += keys.length;
  };

  try {
    const rows = await mdb.$queryRaw<{ storage_key: string }[]>`SELECT storage_key FROM app_iform_housekeeping()`;
    ran = true;
    await removeAll(rows.map((r) => r.storage_key));
  } catch (error) {
    if (!isMissingFunction(error)) throw error;
  }

  try {
    const rows = await mdb.$queryRaw<{ storage_key: string }[]>`SELECT storage_key FROM app_rform_housekeeping()`;
    ran = true;
    await removeAll(rows.map((r) => r.storage_key));
    if (storage.listOlder) {
      const old = await storage.listOlder("screening", new Date(now.getTime() - DAY_MS));
      for (let i = 0; i < old.length; i += 1000) {
        const batch = old.slice(i, i + 1000);
        const [row] = await mdb.$queryRaw<{ keys: string[] }[]>`SELECT app_rform_keys_in_use(${batch}::text[]) AS keys`;
        const inUse = new Set(row?.keys ?? []);
        await removeAll(batch.filter((k) => !inUse.has(k)));
      }
    }
  } catch (error) {
    if (!isMissingFunction(error)) throw error;
  }

  return ran ? { filesRemoved: removed } : null;
}
