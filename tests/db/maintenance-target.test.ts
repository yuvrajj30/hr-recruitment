// The housekeeping job names the database it works on before it changes anything (release-readiness S5). The lookup
// runs in maintenance mode, which can read no table; here it runs as the restricted runtime account on the TEST database.
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "@/lib/db";
import { maintenanceTarget } from "@/lib/maintenance-env";

const runtimeUrl = process.env.TEST_RUNTIME_URL;
const enabled = Boolean(runtimeUrl && /_test\b/.test(new URL(runtimeUrl).pathname));

describe.skipIf(!enabled)("maintenance job target (test database)", () => {
  const db = createDb(runtimeUrl!, { max: 1 });
  afterAll(async () => {
    await db.$disconnect();
  });

  it("reports the database and account it is connected to", async () => {
    const t = await maintenanceTarget(db);
    expect(t.database).toMatch(/_test$/);
    expect(t.account).toBe(decodeURIComponent(new URL(runtimeUrl!).username));
  });
});
