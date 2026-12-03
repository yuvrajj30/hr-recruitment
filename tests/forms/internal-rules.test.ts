// Form Builder step 2: the pure rules of internal forms (lifecycle, numbering, subjects, answers). Design §6.3, §6.1, §4.2.
import { describe, expect, it } from "vitest";
import { type FieldDef, validateAnswers } from "@/lib/forms/fields";
import { canAct, formNumber, nextStatus, subjectAllowed } from "@/lib/forms/internal-rules";

const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef =>
  ({ label: o.key, description: null, required: false, options: null, config: {}, ...o });

describe("lifecycle (design §6.3)", () => {
  it("follows the diagram for forms HR reviews", () => {
    expect(nextStatus("HR_REVIEW", "DRAFT", "submit")).toBe("SUBMITTED");
    expect(nextStatus("HR_REVIEW", "SUBMITTED", "review")).toBe("REVIEWED");
    expect(nextStatus("HR_REVIEW", "SUBMITTED", "request_changes")).toBe("CHANGES_REQUESTED");
    expect(nextStatus("HR_REVIEW", "CHANGES_REQUESTED", "submit")).toBe("SUBMITTED");
    for (const from of ["DRAFT", "SUBMITTED", "CHANGES_REQUESTED"] as const) expect(nextStatus("HR_REVIEW", from, "cancel"), from).toBe("CANCELLED");
  });
  it("makes a submit final when the form has no review", () => {
    expect(nextStatus("NONE", "DRAFT", "submit")).toBe("SUBMITTED");
    expect(nextStatus("NONE", "SUBMITTED", "review")).toBeNull();
    expect(nextStatus("NONE", "SUBMITTED", "request_changes")).toBeNull();
    expect(nextStatus("NONE", "SUBMITTED", "cancel")).toBeNull();
  });
  it("refuses moves the diagram does not have", () => {
    expect(nextStatus("HR_REVIEW", "REVIEWED", "submit")).toBeNull();
    expect(nextStatus("HR_REVIEW", "CANCELLED", "review")).toBeNull();
    expect(nextStatus("HR_REVIEW", "DRAFT", "review")).toBeNull();
    expect(nextStatus("HR_REVIEW", "SUBMITTED", "submit")).toBeNull();
    expect(nextStatus("HR_REVIEW", "REVIEWED", "cancel")).toBeNull();
  });
  it("lets the filler submit and cancel their own draft, and HR review, ask for changes and cancel", () => {
    expect(canAct("DRAFT", "filler", "submit")).toBe(true);
    expect(canAct("CHANGES_REQUESTED", "filler", "submit")).toBe(true);
    expect(canAct("DRAFT", "filler", "cancel")).toBe(true);
    expect(canAct("SUBMITTED", "filler", "cancel")).toBe(false);
    expect(canAct("SUBMITTED", "filler", "review")).toBe(false);
    expect(canAct("SUBMITTED", "hr", "review")).toBe(true);
    expect(canAct("SUBMITTED", "hr", "cancel")).toBe(true);
    expect(canAct("DRAFT", "hr", "submit")).toBe(false);
  });
});

describe("numbering (design §6.1)", () => {
  it("writes PREFIX-YEAR-NNNN, with more digits after 9999", () => {
    expect(formNumber("OUTLET_AUDIT", 2026, 12)).toBe("AUD-2026-0012");
    expect(formNumber("SUPERVISION_CHECK", 2026, 1)).toBe("SUP-2026-0001");
    expect(formNumber("GENERAL", 2026, 9999)).toBe("FRM-2026-9999");
    expect(formNumber("GENERAL", 2026, 10000)).toBe("FRM-2026-10000");
    expect(formNumber("VOUCHER", 2027, 3)).toBe("VCH-2027-0003");
  });
});

describe("subjects", () => {
  it("lets an audit be about an outlet and a check about an employee, and a general form about anything", () => {
    expect(subjectAllowed("OUTLET_AUDIT", "OUTLET")).toBe(true);
    expect(subjectAllowed("OUTLET_AUDIT", "EMPLOYEE")).toBe(false);
    expect(subjectAllowed("SUPERVISION_CHECK", "EMPLOYEE")).toBe(true);
    expect(subjectAllowed("SUPERVISION_CHECK", "OUTLET_AND_EMPLOYEE")).toBe(true);
    expect(subjectAllowed("SUPERVISION_CHECK", "OUTLET")).toBe(false);
    for (const s of ["OUTLET", "EMPLOYEE", "OUTLET_AND_EMPLOYEE", "NONE"] as const) expect(subjectAllowed("GENERAL", s), s).toBe(true);
    expect(subjectAllowed("VOUCHER", "OUTLET")).toBe(true);
    expect(subjectAllowed("VOUCHER", "NONE")).toBe(false);
  });
});

describe("answers for a whole form (design §4.2)", () => {
  const fields: FieldDef[] = [
    f({ key: "intro", type: "SECTION" }),
    f({ key: "clean", type: "YES_NO", required: true }),
    f({ key: "count", type: "NUMBER" }),
    f({ key: "photo", type: "FILE_UPLOAD", config: { maxFiles: 3, kinds: ["photo"] } }),
  ];
  it("accepts a complete set", () => {
    expect(validateAnswers(fields, { clean: true, count: 4, photo: ["a", "b"] }, { photo: 2 })).toEqual({});
  });
  it("refuses an unknown key, a missing required answer, a 4th file and a number out of range", () => {
    const errors = validateAnswers(fields, { extra: "x", count: 1e16, photo: ["a", "b", "c", "d"] }, { photo: 4 });
    expect(Object.keys(errors).sort()).toEqual(["clean", "count", "extra", "photo"]);
  });
  it("ignores headings, even when an answer is sent for one", () => {
    expect(validateAnswers(fields, { clean: false, intro: "x" }, {})).toEqual({ intro: expect.any(String) });
    expect(validateAnswers(fields, { clean: false }, {})).toEqual({});
  });
});
