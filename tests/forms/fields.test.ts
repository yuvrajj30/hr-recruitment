import { describe, expect, it } from "vitest";
import { answerInputText, type FieldDef, FORM_LIMITS, jsonTooLarge, parseFieldDefs, parseTemplateInput, publishProblems, relabelOption, slugKey, validateAnswer } from "@/lib/forms/fields";
import { FORM_DB_MESSAGES, formRefusal } from "@/lib/forms/messages";

const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef =>
  ({ label: o.key, description: null, required: false, options: null, config: {}, ...o });

describe("field definitions", () => {
  it("accepts a valid list and normalises keys", () => {
    const r = parseFieldDefs([{ key: " Opening_Time ", label: "Opened at", type: "SHORT_TEXT", required: true }]);
    expect(r).toEqual({ ok: true, value: [expect.objectContaining({ key: "opening_time", required: true })] });
  });

  it("refuses bad keys, duplicate keys, too many fields and choice fields without options", () => {
    expect(parseFieldDefs([f({ key: "1abc", type: "SHORT_TEXT" })]).ok).toBe(false);
    expect(parseFieldDefs([f({ key: "a", type: "YES_NO" }), f({ key: "a", type: "DATE" })]).ok).toBe(false);
    expect(parseFieldDefs(Array.from({ length: 61 }, (_, i) => f({ key: `q${i}`, type: "YES_NO" }))).ok).toBe(false);
    expect(parseFieldDefs([f({ key: "c", type: "DROPDOWN" })]).ok).toBe(false);
  });

  it("refuses unknown types, empty labels, too many options and bad file settings", () => {
    expect(parseFieldDefs([{ key: "a", label: "A", type: "SIGNATURE" }]).ok).toBe(false);
    expect(parseFieldDefs([{ key: "a", label: " ", type: "YES_NO" }]).ok).toBe(false);
    const many = Array.from({ length: 31 }, (_, i) => ({ key: `o${i}`, label: `O${i}` }));
    expect(parseFieldDefs([f({ key: "c", type: "RADIO", options: many })]).ok).toBe(false);
    expect(parseFieldDefs([f({ key: "p", type: "FILE_UPLOAD", config: { maxFiles: 4, kinds: ["photo"] } })]).ok).toBe(false);
    expect(parseFieldDefs([f({ key: "p", type: "FILE_UPLOAD", config: { maxFiles: 1, kinds: ["exe" as "photo"] } })]).ok).toBe(false);
    expect(parseFieldDefs("not a list").ok).toBe(false);
  });

  it("keeps a section heading optional and gives file fields their defaults", () => {
    const r = parseFieldDefs([{ key: "intro", label: "Before you start", type: "SECTION", required: true }, { key: "photo", label: "Photo", type: "FILE_UPLOAD" }]);
    expect(r.ok && r.value[0]!.required).toBe(false);
    expect(r.ok && r.value[1]!.config).toEqual({ maxFiles: 1, kinds: ["photo", "pdf"] });
  });
});

describe("publishing", () => {
  it("needs an answerable field, keeps key types, forbids résumé uploads in internal forms", () => {
    expect(publishProblems([f({ key: "h", type: "SECTION" })], "GENERAL", {})).toContain("Add at least one question.");
    expect(publishProblems([f({ key: "q", type: "NUMBER" })], "GENERAL", { q: "SHORT_TEXT" })).toEqual([expect.stringMatching(/q.*type/i)]);
    expect(publishProblems([f({ key: "cv", type: "RESUME_UPLOAD" })], "GENERAL", {})).not.toEqual([]);
    expect(publishProblems(Array.from({ length: 6 }, (_, i) => f({ key: `p${i}`, type: "FILE_UPLOAD", config: { maxFiles: 1, kinds: ["photo"] } })), "OUTLET_AUDIT", {}))
      .not.toEqual([]);
    expect(publishProblems([f({ key: "ok", type: "YES_NO" })], "OUTLET_AUDIT", {})).toEqual([]);
  });

  it("a voucher needs exactly one amount and every voucher role", () => {
    const voucher = [
      f({ key: "amount", type: "AMOUNT", required: true, config: { role: "voucher_amount" } }),
      f({ key: "spent_on", type: "DATE", required: true, config: { role: "voucher_date" } }),
      f({ key: "what", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } }),
      f({ key: "category", type: "DROPDOWN", required: true, options: [{ key: "supplies", label: "Supplies" }], config: { role: "voucher_category" } }),
      f({ key: "receipt", type: "FILE_UPLOAD", required: true, config: { role: "voucher_receipt", maxFiles: 1, kinds: ["photo", "pdf"] } }),
    ];
    expect(publishProblems(voucher, "VOUCHER", {})).toEqual([]);
    expect(publishProblems(voucher.slice(1), "VOUCHER", {})).not.toEqual([]);
    expect(publishProblems([...voucher, f({ key: "amount2", type: "AMOUNT", config: { role: "voucher_amount" } })], "VOUCHER", {})).not.toEqual([]);
    // A role on the wrong type, or an optional receipt, is refused.
    expect(publishProblems(voucher.map((x) => (x.key === "receipt" ? { ...x, required: false } : x)), "VOUCHER", {})).not.toEqual([]);
    expect(publishProblems(voucher.map((x) => (x.key === "spent_on" ? { ...x, type: "SHORT_TEXT" as const } : x)), "VOUCHER", {})).not.toEqual([]);
    // Voucher roles mean nothing outside a voucher form, so they are refused there.
    expect(publishProblems([voucher[0]!], "GENERAL", {})).not.toEqual([]);
  });

  it("sign-off voucher forms need only a required description (step 3b)", () => {
    const what = f({ key: "what", type: "SHORT_TEXT", required: true, config: { role: "voucher_description" } });
    const value = f({ key: "amount", type: "AMOUNT", required: false, config: { role: "voucher_amount" } });
    expect(publishProblems([what, value], "VOUCHER", {}, "SIGN_OFF")).toEqual([]);
    expect(publishProblems([value], "VOUCHER", {}, "SIGN_OFF")).not.toEqual([]);
    expect(publishProblems([{ ...what, required: false }], "VOUCHER", {}, "SIGN_OFF")).not.toEqual([]);
    expect(publishProblems([what, value, f({ key: "amount2", type: "AMOUNT", required: false })], "VOUCHER", {}, "SIGN_OFF")).not.toEqual([]);
    expect(publishProblems([what, { ...value, type: "NUMBER" as const }], "VOUCHER", {}, "SIGN_OFF")).not.toEqual([]);
    expect(publishProblems([what], "VOUCHER", {}, "APPROVAL")).not.toEqual([]);
  });
});

describe("answers", () => {
  it("checks answers by type", () => {
    expect(validateAnswer(f({ key: "a", type: "AMOUNT", required: true }), "1234.50")).toBeNull();
    for (const bad of ["0", "-1", "12.345", "1000000.01", "abc", ""]) expect(validateAnswer(f({ key: "a", type: "AMOUNT", required: true }), bad), bad).not.toBeNull();
    expect(validateAnswer(f({ key: "r", type: "RATING", config: { scale: 5 } }), 6)).not.toBeNull();
    expect(validateAnswer(f({ key: "r", type: "RATING", config: { scale: 5 } }), 5)).toBeNull();
    expect(validateAnswer(f({ key: "c", type: "CHECKBOXES", options: [{ key: "x", label: "X" }] }), ["x", "y"])).not.toBeNull();
    expect(validateAnswer(f({ key: "d", type: "DATE" }), "2026-02-30")).not.toBeNull();
    expect(validateAnswer(f({ key: "t", type: "SHORT_TEXT" }), "x".repeat(201))).not.toBeNull();
    expect(validateAnswer(f({ key: "o", type: "SHORT_TEXT" }), "")).toBeNull(); // optional and empty
    expect(validateAnswer(f({ key: "o", type: "SHORT_TEXT", required: true }), "  ")).not.toBeNull();
    expect(validateAnswer(f({ key: "e", type: "EMAIL" }), "not-an-email")).not.toBeNull();
    expect(validateAnswer(f({ key: "y", type: "YES_NO", required: true }), false)).toBeNull();
    expect(validateAnswer(f({ key: "s", type: "SECTION" }), undefined)).toBeNull();
    expect(validateAnswer(f({ key: "n", type: "NUMBER", config: { min: 1, max: 10, integer: true } }), 2.5)).not.toBeNull();
  });
});

describe("template settings", () => {
  it("approval only for vouchers, vouchers always approval and staff-started", () => {
    expect(parseTemplateInput({ title: "Petty cash", purpose: "VOUCHER", starter: "HR_ASSIGNS", subject: "OUTLET", review: "NONE" }))
      .toEqual({ ok: true, value: expect.objectContaining({ review: "APPROVAL", starter: "STAFF_STARTS" }) });
    expect(parseTemplateInput({ title: "Audit", purpose: "OUTLET_AUDIT", starter: "HR_ASSIGNS", subject: "OUTLET", review: "APPROVAL" }).ok).toBe(false);
    expect(parseTemplateInput({ title: "", purpose: "GENERAL", starter: "HR_ASSIGNS", subject: "NONE", review: "NONE" }).ok).toBe(false);
    expect(parseTemplateInput({ title: "Screening", purpose: "HR_SCREENING", starter: "HR_ASSIGNS", subject: "NONE", review: "NONE" }).ok).toBe(false);
  });

  it("voucher forms choose whether they need payment (step 3b)", () => {
    const v = { title: "Wastage", purpose: "VOUCHER", starter: "STAFF_STARTS", subject: "OUTLET" };
    expect(parseTemplateInput({ ...v, needsPayment: "no" })).toEqual({ ok: true, value: expect.objectContaining({ review: "SIGN_OFF" }) });
    expect(parseTemplateInput({ ...v, needsPayment: "yes" })).toEqual({ ok: true, value: expect.objectContaining({ review: "APPROVAL" }) });
    expect(parseTemplateInput(v)).toEqual({ ok: true, value: expect.objectContaining({ review: "APPROVAL" }) });
    const general = parseTemplateInput({ title: "Notes", purpose: "GENERAL", starter: "HR_ASSIGNS", subject: "NONE", review: "SIGN_OFF" });
    expect(general.ok).toBe(false);
    expect(general.ok ? null : general.errors.review).toBeTruthy();
  });

  it("makes keys from labels without clashes", () => {
    expect(slugKey("Floor is clean?", new Set())).toBe("floor_is_clean");
    expect(slugKey("Floor is clean?", new Set(["floor_is_clean"]))).toBe("floor_is_clean_2");
    expect(slugKey("123", new Set())).toMatch(/^[a-z][a-z0-9_]*$/);
  });
});

describe("database refusals", () => {
  it("maps each refusal code to a message, and nothing else", () => {
    expect(formRefusal('ERROR: form_key_type_changed DETAIL: q')).toBe("form_key_type_changed");
    expect(formRefusal("some other error")).toBeNull();
    for (const code of ["not_found", "form_archived", "form_voucher_fields_missing", "form_family_not_available"]) expect(FORM_DB_MESSAGES[code]).toBeTruthy();
  });
});

describe("editor and renderer helpers (review fixes)", () => {
  it("shows a typed number back in its input instead of clearing it", () => {
    expect(answerInputText(5)).toBe("5");
    expect(answerInputText(-2.5)).toBe("-2.5");
    expect(answerInputText("12")).toBe("12");
    expect(answerInputText(undefined)).toBe("");
    expect(answerInputText(true)).toBe("");
  });

  it("keeps a saved choice's key when its label is edited, and names only new choices from their label", () => {
    const options = [{ key: "supplies", label: "Supplies" }, { key: "option_2", label: "Option 2" }];
    const saved = new Set(["supplies"]);
    expect(relabelOption(options, 0, "Supplies & packaging", saved)).toEqual([{ key: "supplies", label: "Supplies & packaging" }, options[1]]);
    expect(relabelOption(options, 1, "Milk", saved)).toEqual([options[0], { key: "milk", label: "Milk" }]);
    // A new choice never takes a key that another choice already uses.
    expect(relabelOption(options, 1, "Supplies", saved)[1]!.key).toBe("supplies_2");
  });
});

describe("size limit (submit gate)", () => {
  it("measures the JSON in UTF-8 bytes against the one limit the database also uses", () => {
    expect(FORM_LIMITS.jsonMaxBytes).toBe(1_500_000);
    expect(jsonTooLarge("x".repeat(FORM_LIMITS.jsonMaxBytes))).toBe(false);
    expect(jsonTooLarge("x".repeat(FORM_LIMITS.jsonMaxBytes + 1))).toBe(true);
    // Three bytes each in UTF-8: half the limit in characters is already over it.
    expect(jsonTooLarge("₹".repeat(FORM_LIMITS.jsonMaxBytes / 2))).toBe(true);
  });
});

describe("messages for the submit gate's refusals", () => {
  it("has a message for each new code", () => {
    for (const code of ["form_bad_config", "form_too_large", "form_answers_too_large", "form_bad_answers"]) {
      expect(FORM_DB_MESSAGES[code], code).toBeTruthy();
      expect(formRefusal(`ERROR: ${code}`)).toBe(code);
    }
  });
});

describe("NUMBER range (regression: the app refused 1e309, the database accepted it)", () => {
  // Raw JSON as a browser or another caller could send it: JSON.parse turns 1e309 into Infinity.
  const numberField = (config: string) => JSON.parse(`[{"key":"n","label":"N","type":"NUMBER","config":${config}}]`);
  it("has one supported range, the same number the database uses", () => {
    expect(FORM_LIMITS.numberAbsMax).toBe(1e15);
  });
  it("refuses limits outside the range, including ones JavaScript cannot hold", () => {
    for (const config of ['{"min":1e309}', '{"max":1e309}', '{"min":-1e309}', '{"max":1e16}', '{"min":-1e16}', '{"min":1000000000000001}']) {
      expect(parseFieldDefs(numberField(config)).ok, config).toBe(false);
    }
  });
  it("keeps ordinary limits and the ends of the range", () => {
    for (const config of ['{"min":-5.5,"max":100}', '{"min":-1e15,"max":1e15}', '{"min":0}', '{"max":1e-400}']) {
      expect(parseFieldDefs(numberField(config)).ok, config).toBe(true);
    }
    const r = parseFieldDefs(numberField('{"min":-5.5,"max":100}'));
    expect(r.ok && r.value[0]!.config).toEqual({ min: -5.5, max: 100 });
  });
  it("refuses answers outside the range too", () => {
    const n = f({ key: "n", type: "NUMBER" });
    expect(validateAnswer(n, -5.5)).toBeNull();
    expect(validateAnswer(n, "100")).toBeNull();
    expect(validateAnswer(n, 1e15)).toBeNull();
    expect(validateAnswer(n, 1e16)).toMatch(/too large/);
    expect(validateAnswer(n, "-1e16")).toMatch(/too large/);
    expect(validateAnswer(n, "1e309")).toBe("Enter a number.");
  });
});

describe("messages for the internal forms' refusals (step 2)", () => {
  it("has a message for every code the app_iform_* functions raise", () => {
    for (const code of ["form_voucher_not_available", "form_not_published", "form_not_assignable", "form_bad_subject", "employee_no_login",
      "employee_not_active", "outlet_not_active", "form_not_yours", "form_not_editable", "form_bad_transition", "stale_revision", "form_answer_invalid",
      "form_file_not_allowed", "form_bad_file", "form_files_too_many", "form_files_too_large", "filler_unavailable", "own_form", "form_filler_is_subject", "reason_required",
      "text_too_long", "form_answers_too_large", "form_bad_answers"]) {
      expect(FORM_DB_MESSAGES[code], code).toBeTruthy();
      expect(formRefusal(`ERROR: ${code}`), code).toBe(code);
    }
  });
});

describe("messages for the voucher refusals (step 3)", () => {
  it("has a message for every code the voucher functions raise", () => {
    for (const code of ["own_voucher", "employee_has_login", "voucher_bad_payment", "voucher_amount_mismatch", "stale_revision", "reason_required"]) {
      expect(FORM_DB_MESSAGES[code], code).toBeTruthy();
      expect(formRefusal(`ERROR: ${code}`), code).toBe(code);
    }
  });
});
