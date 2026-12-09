// set-password acts only on the database the operator names (release-readiness S11).
import { describe, expect, it } from "vitest";
import { databaseArg, otherArgs, targetProblem } from "@/lib/ops/target-database";

describe("operator scripts name their database", () => {
  it("reads --database in both spellings, and keeps the other arguments", () => {
    expect(databaseArg(["a@x.test", "--database", "hr_recruitment_test"])).toBe("hr_recruitment_test");
    expect(databaseArg(["--database=hr_recruitment", "a@x.test"])).toBe("hr_recruitment");
    expect(databaseArg(["a@x.test"])).toBeNull();
    expect(databaseArg(["a@x.test", "--database"])).toBeNull();
    expect(otherArgs(["--database", "db", "a@x.test"])).toEqual(["a@x.test"]);
    expect(otherArgs(["a@x.test", "--database=db"])).toEqual(["a@x.test"]);
  });

  it("goes on only when the named database is the connected one", () => {
    expect(targetProblem("hr_recruitment_test", "hr_recruitment_test")).toBeNull();
    expect(targetProblem("hr_recruitment", null)).toMatch(/--database hr_recruitment$/);
    expect(targetProblem("hr_recruitment", "hr_recruitment_test")).toMatch(/Nothing was changed/);
  });
});
