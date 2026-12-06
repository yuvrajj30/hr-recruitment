// Form Builder: the field rules (pure; no database, no server-only code), shared by the builder, the preview and, in
// later steps, every place a form is filled in. The database functions re-check the structure on save and publish
// (migration 20261128000100_form_builder_definitions); this module holds the full rules and gives people the messages.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 4.1-4.3.
import { isDay, type Parsed } from "@/lib/attendance/rules";
import { sensitiveProblem } from "./screening-rules";

export type { Parsed };

export const FIELD_TYPES = [
  "SECTION", "SHORT_TEXT", "LONG_TEXT", "NUMBER", "AMOUNT", "DATE", "YES_NO", "DROPDOWN", "RADIO", "CHECKBOXES", "RATING", "EMAIL", "PHONE",
  "URL", "FILE_UPLOAD", "RESUME_UPLOAD",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  SECTION: "Heading or instruction", SHORT_TEXT: "Short answer", LONG_TEXT: "Long answer", NUMBER: "Number", AMOUNT: "Amount (₹)",
  DATE: "Date", YES_NO: "Yes / no", DROPDOWN: "Dropdown", RADIO: "One choice", CHECKBOXES: "Several choices", RATING: "Rating",
  EMAIL: "Email", PHONE: "Phone", URL: "Web link", FILE_UPLOAD: "Photo or PDF", RESUME_UPLOAD: "Résumé",
};
const isFieldType = (v: unknown): v is FieldType => typeof v === "string" && (FIELD_TYPES as readonly string[]).includes(v);
export const CHOICE_TYPES: readonly FieldType[] = ["DROPDOWN", "RADIO", "CHECKBOXES"];
const FILE_TYPES: readonly FieldType[] = ["FILE_UPLOAD", "RESUME_UPLOAD"];

export type FormFamily = "INTERNAL" | "RECRUITMENT";
export const INTERNAL_PURPOSES = ["OUTLET_AUDIT", "SUPERVISION_CHECK", "VOUCHER", "GENERAL"] as const;
export type InternalPurpose = (typeof INTERNAL_PURPOSES)[number];
// Step 4: the candidate-filled recruitment purposes (screening links). Step 5: INTERVIEW_EVALUATION, filled in by the
// interviewers. INITIAL_APPLICATION (D15) waits.
export const CANDIDATE_PURPOSES = ["TECHNICAL_SCREENING", "HR_SCREENING", "ADDITIONAL_INFORMATION"] as const;
export type CandidatePurpose = (typeof CANDIDATE_PURPOSES)[number];
export const RECRUITMENT_PURPOSES = [...CANDIDATE_PURPOSES, "INTERVIEW_EVALUATION"] as const;
export type RecruitmentPurpose = (typeof RECRUITMENT_PURPOSES)[number];
export type FormPurpose = InternalPurpose | RecruitmentPurpose;
export const isRecruitmentPurpose = (p: unknown): p is RecruitmentPurpose => (RECRUITMENT_PURPOSES as readonly unknown[]).includes(p);
export const isCandidatePurpose = (p: unknown): p is CandidatePurpose => (CANDIDATE_PURPOSES as readonly unknown[]).includes(p);
export const PURPOSE_LABELS: Record<FormPurpose, string> = {
  OUTLET_AUDIT: "Outlet audit", SUPERVISION_CHECK: "Supervision check", VOUCHER: "Voucher", GENERAL: "General form",
  TECHNICAL_SCREENING: "Technical screening", HR_SCREENING: "HR screening", ADDITIONAL_INFORMATION: "Additional information",
  INTERVIEW_EVALUATION: "Interview evaluation",
};
export const STARTERS = ["HR_ASSIGNS", "STAFF_STARTS"] as const;
export type Starter = (typeof STARTERS)[number];
export const SUBJECTS = ["OUTLET", "EMPLOYEE", "OUTLET_AND_EMPLOYEE", "NONE"] as const;
export type Subject = (typeof SUBJECTS)[number];
export const REVIEWS = ["NONE", "HR_REVIEW", "APPROVAL", "SIGN_OFF"] as const;
export type Review = (typeof REVIEWS)[number];
export const STARTER_LABELS: Record<Starter, string> = { HR_ASSIGNS: "HR assigns it to a person", STAFF_STARTS: "Staff start it themselves" };
export const SUBJECT_LABELS: Record<Subject, string> = {
  OUTLET: "An outlet", EMPLOYEE: "An employee", OUTLET_AND_EMPLOYEE: "An outlet and an employee", NONE: "Nothing in particular",
};
export const REVIEW_LABELS: Record<Review, string> = {
  NONE: "No review", HR_REVIEW: "HR reviews it", APPROVAL: "Approval (vouchers)", SIGN_OFF: "Sign-off (vouchers)",
};
// The two voucher modes: approved then paid, or only signed off (step 3b).
export const isVoucherReview = (review: Review): boolean => review === "APPROVAL" || review === "SIGN_OFF";

export const VOUCHER_ROLES = ["voucher_amount", "voucher_date", "voucher_description", "voucher_category", "voucher_receipt"] as const;
export type VoucherRole = (typeof VOUCHER_ROLES)[number];
export const VOUCHER_ROLE_LABELS: Record<VoucherRole, string> = {
  voucher_amount: "Voucher amount", voucher_date: "Date spent", voucher_description: "What it was for", voucher_category: "Category",
  voucher_receipt: "Receipt",
};
// On a sign-off form the date is just "Date" (nothing was spent).
export function voucherRoleLabel(role: VoucherRole, review: Review): string {
  return role === "voucher_date" && review === "SIGN_OFF" ? "Date" : VOUCHER_ROLE_LABELS[role];
}
// The type each voucher role must have, and whether the field must be required.
const VOUCHER_ROLE_TYPES: Record<VoucherRole, readonly FieldType[]> = {
  voucher_amount: ["AMOUNT"], voucher_date: ["DATE"], voucher_description: ["SHORT_TEXT", "LONG_TEXT"], voucher_category: ["DROPDOWN"],
  voucher_receipt: ["FILE_UPLOAD"],
};

export type FileKind = "photo" | "pdf";
export type FieldConfig = {
  maxLength?: number; min?: number; max?: number; integer?: boolean; minDate?: string; maxDate?: string; minChoices?: number; maxChoices?: number;
  scale?: number; maxFiles?: number; kinds?: FileKind[]; role?: VoucherRole;
};
export type FieldOption = { key: string; label: string };
export type FieldDef = {
  key: string; label: string; description: string | null; type: FieldType; required: boolean; options: FieldOption[] | null; config: FieldConfig;
};

export const FORM_LIMITS = {
  titleMax: 120, descriptionMax: 1000, labelMax: 200, fieldDescriptionMax: 500, optionLabelMax: 100, optionsMax: 30, fieldsMax: 60,
  fileFieldsMax: 5, shortTextMax: 200, longTextMax: 4000, filesPerField: 3, ratingMin: 3, ratingMax: 10, ratingDefault: 5,
  amountMax: "1000000.00",
  // One size limit, in UTF-8 bytes of the JSON, for a form's fields and for a submission's answers. It is derived from the
  // limits above: the largest legal form (60 choice fields at every text limit, in characters JSON writes as 6 bytes) is
  // about 1.46 MB, and the largest legal answers (60 long answers) about 1.44 MB. The database uses the same number
  // (form_json_max(), migration 20261128000300_form_submit_gate); a test checks they agree.
  jsonMaxBytes: 1_500_000,
  // One range for NUMBER limits and answers: -1e15 to 1e15. Every whole number in it is exact in JavaScript, and the
  // database checks the same range (form_number_abs_max(), migration 20261128000400_form_number_range), so a value the
  // app cannot hold, such as 1e309 (Infinity once parsed), is refused on both sides.
  numberAbsMax: 1e15,
} as const;

// True when a JSON text is over the one size limit (counted in UTF-8 bytes, as the database counts it).
export function jsonTooLarge(json: string): boolean {
  return new TextEncoder().encode(json).length > FORM_LIMITS.jsonMaxBytes;
}
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const AMOUNT = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9 ()-]{7,20}$/;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const optText = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
const inNumberRange = (n: number) => Number.isFinite(n) && Math.abs(n) <= FORM_LIMITS.numberAbsMax;
const num = (v: unknown): number | null => (typeof v === "number" && inNumberRange(v) ? v : null);

// ---------------------------------------------------------------------------
// Template details
// ---------------------------------------------------------------------------
export type TemplateInput =
  | { title: string; description: string | null; family: "INTERNAL"; purpose: InternalPurpose; starter: Starter; subject: Subject; review: Review }
  | { title: string; description: string | null; family: "RECRUITMENT"; purpose: RecruitmentPurpose; starter: null; subject: null; review: null };
// What can change after creation (the family and purpose never do).
export type TemplateDetails = { title: string; description: string | null; starter: Starter | null; subject: Subject | null; review: Review | null };

export function parseTemplateInput(raw: Record<string, unknown>): Parsed<TemplateInput> {
  const errors: Record<string, string> = {};
  const title = text(raw.title);
  if (!title || title.length > FORM_LIMITS.titleMax) errors.title = `Enter a title of up to ${FORM_LIMITS.titleMax} characters.`;
  const description = optText(raw.description);
  if (description && description.length > FORM_LIMITS.descriptionMax) errors.description = `Keep the description to ${FORM_LIMITS.descriptionMax} characters.`;
  if (raw.family === "RECRUITMENT") {
    // A candidate or an interviewer fills it in: no starter, subject or review settings.
    if (!isRecruitmentPurpose(raw.purpose)) errors.purpose = "Choose what the form is for.";
    return Object.keys(errors).length ? { ok: false, errors }
      : { ok: true, value: { title, description, family: "RECRUITMENT", purpose: raw.purpose as RecruitmentPurpose, starter: null, subject: null, review: null } };
  }
  const purpose = raw.purpose as InternalPurpose;
  if (!(INTERNAL_PURPOSES as readonly unknown[]).includes(purpose)) errors.purpose = "Choose what the form is for.";
  let starter = raw.starter as Starter;
  let review = raw.review as Review;
  const subject = raw.subject as Subject;
  if (purpose === "VOUCHER") {
    starter = "STAFF_STARTS";
    review = raw.needsPayment === "no" ? "SIGN_OFF" : "APPROVAL";
  } else if (review === "APPROVAL" || review === "SIGN_OFF") {
    errors.review = "Only voucher forms are approved or signed off. Choose HR review or no review.";
  }
  if (!(STARTERS as readonly unknown[]).includes(starter)) errors.starter = "Choose who starts the form.";
  if (!(SUBJECTS as readonly unknown[]).includes(subject)) errors.subject = "Choose what the form is about.";
  if (!(REVIEWS as readonly unknown[]).includes(review)) errors.review ??= "Choose whether the form is reviewed.";
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: { title, description, family: "INTERNAL", purpose, starter, subject, review } };
}

// ---------------------------------------------------------------------------
// Field definitions (the builder's working copy)
// ---------------------------------------------------------------------------
function parseConfig(type: FieldType, raw: unknown, options: FieldOption[] | null): { config: FieldConfig; error: string | null } {
  const c = isObj(raw) ? raw : {};
  const config: FieldConfig = {};
  if (c.role !== undefined && c.role !== null && c.role !== "") {
    if (!(VOUCHER_ROLES as readonly unknown[]).includes(c.role)) return { config, error: "Unknown voucher role." };
    config.role = c.role as VoucherRole;
  }
  switch (type) {
    case "SHORT_TEXT":
    case "LONG_TEXT": {
      const cap = type === "SHORT_TEXT" ? FORM_LIMITS.shortTextMax : FORM_LIMITS.longTextMax;
      if (c.maxLength !== undefined) {
        const m = int(c.maxLength);
        if (m === null || m < 1 || m > cap) return { config, error: `The length limit must be between 1 and ${cap}.` };
        config.maxLength = m;
      }
      break;
    }
    case "NUMBER": {
      const min = c.min === undefined ? null : num(c.min);
      const max = c.max === undefined ? null : num(c.max);
      if ((c.min !== undefined && min === null) || (c.max !== undefined && max === null)) {
        return { config, error: "Minimum and maximum must be numbers between -1,000,000,000,000,000 and 1,000,000,000,000,000." };
      }
      if (min !== null && max !== null && min > max) return { config, error: "The minimum cannot be above the maximum." };
      if (min !== null) config.min = min;
      if (max !== null) config.max = max;
      if (c.integer === true) config.integer = true;
      break;
    }
    case "DATE": {
      for (const k of ["minDate", "maxDate"] as const) {
        if (c[k] === undefined || c[k] === "") continue;
        if (typeof c[k] !== "string" || !isDay(c[k] as string)) return { config, error: "Enter valid dates for the date limits." };
        config[k] = c[k] as string;
      }
      if (config.minDate && config.maxDate && config.minDate > config.maxDate) return { config, error: "The earliest date cannot be after the latest." };
      break;
    }
    case "CHECKBOXES": {
      const n = options?.length ?? 0;
      for (const k of ["minChoices", "maxChoices"] as const) {
        if (c[k] === undefined) continue;
        const v = int(c[k]);
        if (v === null || v < 0 || v > n) return { config, error: `Choice limits must be between 0 and ${n}.` };
        config[k] = v;
      }
      if (config.minChoices !== undefined && config.maxChoices !== undefined && config.minChoices > config.maxChoices) {
        return { config, error: "The minimum number of choices cannot be above the maximum." };
      }
      break;
    }
    case "RATING": {
      const s = c.scale === undefined ? FORM_LIMITS.ratingDefault : int(c.scale);
      if (s === null || s < FORM_LIMITS.ratingMin || s > FORM_LIMITS.ratingMax) {
        return { config, error: `The rating scale must be ${FORM_LIMITS.ratingMin} to ${FORM_LIMITS.ratingMax}.` };
      }
      config.scale = s;
      break;
    }
    case "FILE_UPLOAD": {
      const m = c.maxFiles === undefined ? 1 : int(c.maxFiles);
      if (m === null || m < 1 || m > FORM_LIMITS.filesPerField) return { config, error: `Allow 1 to ${FORM_LIMITS.filesPerField} files.` };
      const kinds = c.kinds === undefined ? ["photo", "pdf"] : c.kinds;
      if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => k !== "photo" && k !== "pdf") || new Set(kinds).size !== kinds.length) {
        return { config, error: "Allowed files are photos and/or PDF." };
      }
      config.maxFiles = m;
      config.kinds = kinds as FileKind[];
      break;
    }
    default:
      break;
  }
  return { config, error: null };
}

function parseOptions(raw: unknown): { options: FieldOption[] | null; error: string | null } {
  if (!Array.isArray(raw) || raw.length === 0) return { options: null, error: "Add at least one choice." };
  if (raw.length > FORM_LIMITS.optionsMax) return { options: null, error: `Use at most ${FORM_LIMITS.optionsMax} choices.` };
  const out: FieldOption[] = [];
  for (const o of raw) {
    if (!isObj(o)) return { options: null, error: "Each choice needs a label." };
    const label = text(o.label);
    const key = text(o.key).toLowerCase();
    if (!label || label.length > FORM_LIMITS.optionLabelMax) return { options: null, error: `Each choice needs a label of up to ${FORM_LIMITS.optionLabelMax} characters.` };
    if (!KEY.test(key)) return { options: null, error: "A choice has an invalid internal name." };
    if (out.some((x) => x.key === key)) return { options: null, error: "Two choices have the same internal name." };
    out.push({ key, label });
  }
  return { options: out, error: null };
}

export function parseFieldDefs(raw: unknown): Parsed<FieldDef[]> {
  if (!Array.isArray(raw)) return { ok: false, errors: { fields: "The form's fields could not be read. Reload the page and try again." } };
  if (raw.length > FORM_LIMITS.fieldsMax) return { ok: false, errors: { fields: `A form can have at most ${FORM_LIMITS.fieldsMax} fields.` } };
  const errors: Record<string, string> = {};
  const out: FieldDef[] = [];
  const keys = new Set<string>();
  raw.forEach((item, i) => {
    const at = `fields.${i}`;
    if (!isObj(item)) {
      errors[at] = "This field could not be read.";
      return;
    }
    const key = text(item.key).toLowerCase();
    const label = text(item.label);
    const type = item.type;
    if (!isFieldType(type)) return void (errors[at] = "Choose a field type.");
    if (!KEY.test(key)) return void (errors[at] = "The internal name must start with a letter and use only a-z, 0-9 and _ (40 characters at most).");
    if (keys.has(key)) return void (errors[at] = `Two fields have the internal name "${key}".`);
    keys.add(key);
    if (!label || label.length > FORM_LIMITS.labelMax) return void (errors[at] = `Give the field a label of up to ${FORM_LIMITS.labelMax} characters.`);
    const description = optText(item.description);
    if (description && description.length > FORM_LIMITS.fieldDescriptionMax) {
      return void (errors[at] = `Keep the help text to ${FORM_LIMITS.fieldDescriptionMax} characters.`);
    }
    let options: FieldOption[] | null = null;
    if (CHOICE_TYPES.includes(type)) {
      const o = parseOptions(item.options);
      if (o.error) return void (errors[at] = o.error);
      options = o.options;
    }
    const c = parseConfig(type, item.config, options);
    if (c.error) return void (errors[at] = c.error);
    out.push({ key, label, description, type, required: type === "SECTION" ? false : item.required === true, options, config: c.config });
  });
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: out };
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------
// Problems that stop a form being published; empty means it can be published. `publishedTypes`: the type each key had
// in the newest published version (a key keeps its type for life, so earlier answers stay readable).
// Field types a candidate cannot be asked for (design 4.3, Ruling R2 of the step 4 plan).
const NOT_ON_CANDIDATE_FORMS: readonly FieldType[] = ["RATING", "RESUME_UPLOAD", "AMOUNT"];
// Field types an interview evaluation cannot hold (step 5 plan, Ruling R2): no interviewer uploads, résumé or money.
const NOT_ON_EVALUATION_FORMS: readonly FieldType[] = ["FILE_UPLOAD", "RESUME_UPLOAD", "AMOUNT"];

export function publishProblems(fields: FieldDef[], purpose: FormPurpose, publishedTypes: Record<string, FieldType>, review: Review = "APPROVAL"): string[] {
  const problems: string[] = [];
  if (!fields.some((f) => f.type !== "SECTION")) problems.push("Add at least one question.");
  if (fields.length > FORM_LIMITS.fieldsMax) problems.push(`A form can have at most ${FORM_LIMITS.fieldsMax} fields.`);
  if (fields.filter((f) => FILE_TYPES.includes(f.type)).length > FORM_LIMITS.fileFieldsMax) {
    problems.push(`A form can have at most ${FORM_LIMITS.fileFieldsMax} file fields.`);
  }
  if (isRecruitmentPurpose(purpose)) {
    if (isCandidatePurpose(purpose) && fields.some((f) => NOT_ON_CANDIDATE_FORMS.includes(f.type))) {
      problems.push("Candidate forms can't have ratings, amounts or résumé uploads. The résumé comes with the application.");
    }
    if (purpose === "INTERVIEW_EVALUATION" && fields.some((f) => NOT_ON_EVALUATION_FORMS.includes(f.type))) {
      problems.push("Evaluation forms can't have file uploads, résumé uploads or amounts.");
    }
    if (fields.some((f) => sensitiveProblem(f))) problems.push(sensitiveProblem(fields.find((f) => sensitiveProblem(f))!)!);
  } else if (fields.some((f) => f.type === "RESUME_UPLOAD")) problems.push("Résumé uploads belong to recruitment forms. Use a photo or PDF field instead.");
  for (const f of fields) {
    const was = publishedTypes[f.key];
    if (was && was !== f.type) problems.push(`The field "${f.key}" was a ${FIELD_TYPE_LABELS[was]} in an earlier version; its type cannot change. Add a new field instead.`);
  }
  const withRole = fields.filter((f) => f.config.role);
  if (purpose !== "VOUCHER") {
    if (withRole.length) problems.push("Voucher roles can only be used in voucher forms.");
  } else {
    // A payment voucher needs every role, required; a sign-off voucher needs only the description (the others are
    // optional, at most one each). The database checks the same (form_check_publish, migration 20261203000000).
    for (const role of VOUCHER_ROLES) {
      const label = voucherRoleLabel(role, review);
      const needed = review !== "SIGN_OFF" || role === "voucher_description";
      const these = withRole.filter((f) => f.config.role === role);
      if (these.length > 1 || (needed && these.length === 0)) {
        problems.push(needed ? `A voucher form needs exactly one "${label}" field.` : `A voucher form can have only one "${label}" field.`);
        continue;
      }
      const f = these[0];
      if (!f) continue;
      const types = VOUCHER_ROLE_TYPES[role].map((t) => FIELD_TYPE_LABELS[t]).join(" or ");
      if (!VOUCHER_ROLE_TYPES[role].includes(f.type) || (needed && !f.required)) {
        problems.push(`The "${label}" field must be a ${needed ? "required " : ""}${types} field.`);
      }
    }
    if (fields.filter((f) => f.type === "AMOUNT").length > 1) problems.push("A voucher form can have only one amount.");
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------
const isEmpty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

// A message for a wrong answer, or null when the answer is acceptable (an optional field may be left empty).
export function validateAnswer(field: FieldDef, value: unknown): string | null {
  if (field.type === "SECTION") return null;
  if (isEmpty(value)) return field.required ? "Answer this question." : null;
  const c = field.config;
  switch (field.type) {
    case "SHORT_TEXT":
    case "LONG_TEXT": {
      if (typeof value !== "string") return "Enter text.";
      const cap = Math.min(c.maxLength ?? Infinity, field.type === "SHORT_TEXT" ? FORM_LIMITS.shortTextMax : FORM_LIMITS.longTextMax);
      return value.trim().length > cap ? `Keep it to ${cap} characters.` : null;
    }
    case "EMAIL":
      return typeof value === "string" && EMAIL.test(value.trim()) && value.length <= 254 ? null : "Enter a valid email address.";
    case "PHONE":
      return typeof value === "string" && PHONE.test(value.trim()) ? null : "Enter a valid phone number.";
    case "URL": {
      if (typeof value !== "string" || value.length > 500) return "Enter a web link starting with https://.";
      try {
        return new URL(value.trim()).protocol === "https:" ? null : "Enter a web link starting with https://.";
      } catch {
        return "Enter a web link starting with https://.";
      }
    }
    case "NUMBER": {
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
      if (!Number.isFinite(n)) return "Enter a number.";
      if (!inNumberRange(n)) return "That number is too large.";
      if (c.integer && !Number.isInteger(n)) return "Enter a whole number.";
      if (c.min !== undefined && n < c.min) return `Enter ${c.min} or more.`;
      if (c.max !== undefined && n > c.max) return `Enter ${c.max} or less.`;
      return null;
    }
    case "AMOUNT": {
      if (typeof value !== "string" || !AMOUNT.test(value.trim())) return "Enter an amount in rupees, with up to 2 decimals.";
      const n = Number(value);
      if (n <= 0) return "Enter an amount above zero.";
      return n > Number(FORM_LIMITS.amountMax) ? "Enter an amount of ₹10,00,000 or less." : null;
    }
    case "DATE":
      if (typeof value !== "string" || !isDay(value)) return "Enter a valid date.";
      if (c.minDate && value < c.minDate) return `Choose ${c.minDate} or later.`;
      if (c.maxDate && value > c.maxDate) return `Choose ${c.maxDate} or earlier.`;
      return null;
    case "YES_NO":
      return typeof value === "boolean" ? null : "Choose yes or no.";
    case "DROPDOWN":
    case "RADIO":
      return typeof value === "string" && (field.options ?? []).some((o) => o.key === value) ? null : "Choose one of the options.";
    case "CHECKBOXES": {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !(field.options ?? []).some((o) => o.key === v))) return "Choose from the options.";
      if (new Set(value).size !== value.length) return "Choose each option once.";
      if (c.minChoices !== undefined && value.length < c.minChoices) return `Choose at least ${c.minChoices}.`;
      if (c.maxChoices !== undefined && value.length > c.maxChoices) return `Choose at most ${c.maxChoices}.`;
      return null;
    }
    case "RATING": {
      const s = c.scale ?? FORM_LIMITS.ratingDefault;
      return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= s ? null : `Choose a rating from 1 to ${s}.`;
    }
    case "FILE_UPLOAD":
    case "RESUME_UPLOAD": {
      const max = field.type === "RESUME_UPLOAD" ? 1 : (c.maxFiles ?? 1);
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return "Attach a file.";
      return value.length > max ? `Attach at most ${max} file${max === 1 ? "" : "s"}.` : null;
    }
  }
}

// Every answer of a form, by field key (empty when all are acceptable). Keys that are not answerable questions of the form
// are refused, so nothing unexpected is stored; `fileCounts` is how many files each file field holds (the database checks
// the same on submit: design 4.2).
export function validateAnswers(fields: FieldDef[], answers: Record<string, unknown>, fileCounts: Record<string, number>): Record<string, string> {
  const errors: Record<string, string> = {};
  const byKey = new Map(fields.filter((x) => x.type !== "SECTION").map((x) => [x.key, x]));
  for (const key of Object.keys(answers)) if (!byKey.has(key)) errors[key] = "This question is not in the form.";
  for (const field of byKey.values()) {
    const value = answers[field.key];
    const message = validateAnswer(field, value);
    if (message) errors[field.key] = message;
    else if (field.type === "FILE_UPLOAD" && (fileCounts[field.key] ?? 0) > (field.config.maxFiles ?? 1)) {
      errors[field.key] = `Attach at most ${field.config.maxFiles ?? 1} file${(field.config.maxFiles ?? 1) === 1 ? "" : "s"}.`;
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// The builder: an internal name from a label ("Floor is clean?" -> "floor_is_clean", or "_2", "_3" ... when taken).
// ---------------------------------------------------------------------------
export function slugKey(label: string, taken: Set<string>): string {
  let base = label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 36);
  if (!/^[a-z]/.test(base)) base = `q_${base}`.replace(/_+$/, "").slice(0, 36);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

// ---------------------------------------------------------------------------
// Editor and renderer helpers
// ---------------------------------------------------------------------------
// The text an answer input shows: a stored number is shown as typed (a number input must not be cleared).
export function answerInputText(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

// Renames choice `index`. A choice that was already saved keeps its internal name (answers are stored by it); a new
// choice takes one from its label that no other choice uses.
export function relabelOption(options: FieldOption[], index: number, label: string, savedKeys: ReadonlySet<string>): FieldOption[] {
  return options.map((o, i) => {
    if (i !== index) return o;
    if (savedKeys.has(o.key)) return { key: o.key, label };
    const taken = new Set(options.filter((_, j) => j !== index).map((x) => x.key));
    return { key: slugKey(label || `option ${index + 1}`, taken), label };
  });
}
