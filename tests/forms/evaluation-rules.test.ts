// Form Builder, step 5: pure rules for interview evaluation templates (plan 2026-12-05, Task 2, Ruling R2).
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_PURPOSES, type FieldDef, isCandidatePurpose, isRecruitmentPurpose, parseTemplateInput, publishProblems, RECRUITMENT_PURPOSES,
} from "@/lib/forms/fields";

const f = (p: Partial<FieldDef> & { key: string; type: FieldDef["type"] }): FieldDef =>
  ({ label: p.key, description: null, required: false, options: null, config: {}, ...p }) as FieldDef;

describe("interview evaluation templates", () => {
  it("are recruitment templates that a candidate never fills in", () => {
    expect(RECRUITMENT_PURPOSES).toContain("INTERVIEW_EVALUATION");
    expect(isRecruitmentPurpose("INTERVIEW_EVALUATION")).toBe(true);
    expect(CANDIDATE_PURPOSES).not.toContain("INTERVIEW_EVALUATION");
    expect(isCandidatePurpose("INTERVIEW_EVALUATION")).toBe(false);
    expect(isCandidatePurpose("HR_SCREENING")).toBe(true);
    expect(isRecruitmentPurpose("INITIAL_APPLICATION")).toBe(false); // D15
  });

  it("parse with no starter, subject or review", () => {
    const r = parseTemplateInput({ title: "Barista evaluation", family: "RECRUITMENT", purpose: "INTERVIEW_EVALUATION" });
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ family: "RECRUITMENT", purpose: "INTERVIEW_EVALUATION", starter: null, subject: null, review: null }) });
  });

  it("allow ratings and yes/no, and refuse file, résumé and amount fields", () => {
    const ok = [f({ key: "skill", type: "RATING", config: { scale: 5 } }), f({ key: "hire", type: "YES_NO" }), f({ key: "why", type: "LONG_TEXT" })];
    expect(publishProblems(ok, "INTERVIEW_EVALUATION", {})).toEqual([]);
    for (const type of ["FILE_UPLOAD", "RESUME_UPLOAD", "AMOUNT"] as const) {
      expect(publishProblems([...ok, f({ key: "x", type })], "INTERVIEW_EVALUATION", {}), type)
        .toContain("Evaluation forms can't have file uploads, résumé uploads or amounts.");
    }
  });

  it("refuse sensitive questions and voucher roles", () => {
    expect(publishProblems([f({ key: "q", type: "YES_NO", label: "Any health issues?" })], "INTERVIEW_EVALUATION", {})).not.toEqual([]);
    expect(publishProblems([f({ key: "d", type: "DATE", config: { role: "voucher_date" } })], "INTERVIEW_EVALUATION", {}))
      .toContain("Voucher roles can only be used in voucher forms.");
  });

  it("leave the candidate-form rules unchanged: no ratings on a screening form", () => {
    expect(publishProblems([f({ key: "skill", type: "RATING" })], "HR_SCREENING", {})).not.toEqual([]);
  });
});
