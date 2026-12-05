// Candidate screening forms (Form Builder step 4): the pure rules shared by the builder, the staff screens and the
// candidate's link page. The database checks the same things (migrations 20261204000100-20261204000300).
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 5.2, 5.5 and D6/D7.
import type { FieldDef } from "./fields";

// D6: candidate forms may not ask for a date of birth, identity numbers or health. Matched as whole words, case
// ignored, in a question's label, description and option labels. The database holds the same list
// (form_is_sensitive, migration 20261204000100); a test checks they agree on SENSITIVE_SAMPLES.
export const SENSITIVE_TERMS = [
  "date of birth", "birth date", "birthdate", "dob", "aadhaar", "aadhar", "pan card", "pan number", "passport", "voter id",
  "identity number", "id number", "national id", "health", "medical", "illness", "disease", "disability", "pregnant", "pregnancy",
] as const;
const SENSITIVE = new RegExp(`(?<![A-Za-z0-9_])(?:${SENSITIVE_TERMS.map((t) => t.replace(/ /g, "\\s+")).join("|")})(?![A-Za-z0-9_])`, "i");
export const SENSITIVE_MESSAGE = "Candidate forms can't ask about date of birth, identity numbers or health.";

export const isSensitiveText = (s: string | null | undefined): boolean => !!s && SENSITIVE.test(s);

export function sensitiveProblem(field: FieldDef): string | null {
  const texts = [field.label, field.description, ...(field.options ?? []).map((o) => o.label)];
  return texts.some(isSensitiveText) ? SENSITIVE_MESSAGE : null;
}

// Labels the app and the database must judge the same way (true = sensitive).
export const SENSITIVE_SAMPLES: readonly (readonly [string, boolean])[] = [
  ["Date of birth", true], ["Your DOB", true], ["Aadhaar no.", true], ["Aadhar number", true], ["PAN card", true],
  ["Passport-size photo", true], ["Voter ID", true], ["Any health issues?", true], ["Medical history", true],
  ["Do you have a disability?", true], ["Are you pregnant?", true], ["National  ID", true],
  ["Update your address", false], ["Shealth", false], ["Do you have a work permit?", false], ["Expected salary", false],
  ["Pandemic experience", false], ["Birthday cake skills", false], ["ID card photo", false],
];

// D7: how long a link stays valid, in days.
export const LINK_DAYS = { min: 1, max: 30, default: 7 } as const;

// Rate limits held by the database (app_rform_*, migration 20261204000200). Per address per 10 minutes, per link per
// hour; visitors whose address is unknown share one bucket with 5x the address numbers.
export const LINK_LIMITS = {
  open: { perAddress: 30, perLink: 60 },
  upload: { perAddress: 20, perLink: 20 },
  submit: { perAddress: 5, perLink: 5 },
  addressWindowMinutes: 10, linkWindowMinutes: 60, unknownAddressFactor: 5,
} as const;

export type LinkState = "open" | "expired" | "submitted" | "cancelled";
export function linkState(a: { status: string; tokenExpiresAt: Date }, now: Date): LinkState {
  if (a.status === "SUBMITTED") return "submitted";
  if (a.status === "CANCELLED") return "cancelled";
  if (a.status === "EXPIRED" || a.tokenExpiresAt.getTime() <= now.getTime()) return "expired";
  return "open";
}

// The address a visitor's attempts are counted under. One IPv6 subscriber usually holds a whole /64, so counting each
// IPv6 address apart would let one person rotate through millions of them; IPv4 (and IPv4 written as IPv6) stays whole.
export function rateAddress(ip: string | null): string | null {
  if (!ip) return null;
  const a = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) return mapped[1]!;
  if (!a.includes(":")) return a;
  const [head = "", tail = ""] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = a.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = a.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

// What the candidate is told for a database refusal. A removal race must not tell the link holder that the candidate's
// data was removed (HR wording); they see the plain "not available".
export function candidateCode(code: string): string {
  return code === "candidate_removed" ? "form_link_unavailable" : code;
}
