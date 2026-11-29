import "server-only";
import type { Db } from "@/lib/db";
import { maintenanceDb } from "@/lib/db-context";
import type { FileStorage } from "@/lib/recruitment/storage";

// The daily job's internal-forms step (the scheduled job's own account only): open work whose filler left needs a new
// person (the database marks it), and form files nobody refers to are deleted after 24 hours, from the database and then
// from the file store. Returns null when the database does not have internal forms yet, so the daily job keeps working.
export async function runFormHousekeeping(db: Db, storage: FileStorage): Promise<{ filesRemoved: number } | null> {
  let keys: string[];
  try {
    const rows = await maintenanceDb(db).$queryRaw<{ storage_key: string }[]>`SELECT storage_key FROM app_iform_housekeeping()`;
    keys = rows.map((r) => r.storage_key);
  } catch (error) {
    const text = String((error as Error)?.message ?? "") + JSON.stringify((error as { meta?: unknown })?.meta ?? "");
    if (/42883|function .* does not exist/i.test(text)) return null;
    throw error;
  }
  for (const key of keys) await storage.remove(key).catch(() => undefined);
  return { filesRemoved: keys.length };
}
