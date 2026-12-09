import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type FieldDef, parseTemplateInput, publishProblems } from "@/lib/forms/fields";
import { hashLinkToken, newLinkToken } from "@/lib/forms/link-token";
import { candidateCode, LINK_DAYS, linkState, rateAddress, SENSITIVE_SAMPLES, sensitiveProblem } from "@/lib/forms/screening-rules";
import { PRIVACY_NOTICE_VERSION } from "@/lib/recruitment/privacy-rules";

const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef =>
  ({ label: o.key, description: null, required: false, options: null, config: {}, ...o });

describe("candidate screening forms", () => {
  it("refuses rating, résumé, amount and voucher roles on candidate forms", () => {
    const ok = [f({ key: "permit", type: "YES_NO", label: "Do you have a work permit?" })];
    expect(publishProblems(ok, "HR_SCREENING", {})).toEqual([]);
    for (const bad of [f({ key: "r", type: "RATING" }), f({ key: "cv", type: "RESUME_UPLOAD" }), f({ key: "a", type: "AMOUNT" }),
      f({ key: "d", type: "SHORT_TEXT", config: { role: "voucher_description" } })]) {
      expect(publishProblems([...ok, bad], "TECHNICAL_SCREENING", {})).not.toEqual([]);
    }
    // Internal forms keep their rules: a rating is fine there.
    expect(publishProblems([f({ key: "r", type: "RATING" })], "OUTLET_AUDIT", {})).toEqual([]);
  });

  it("finds sensitive questions by whole word in labels, descriptions and options", () => {
    for (const label of ["Date of birth", "Aadhaar no.", "Any health issues?", "Passport-size photo", "Your DOB"]) {
      expect(sensitiveProblem(f({ key: "q", type: "SHORT_TEXT", label })), label).not.toBeNull();
    }
    for (const label of ["Update your address", "Shealth", "Do you have a work permit?", "Expected salary"]) {
      expect(sensitiveProblem(f({ key: "q", type: "SHORT_TEXT", label })), label).toBeNull();
    }
    expect(sensitiveProblem(f({ key: "q", type: "SHORT_TEXT", label: "Anything else?", description: "Medical conditions we should know" }))).not.toBeNull();
    expect(sensitiveProblem(f({ key: "q", type: "RADIO", label: "ID you hold", options: [{ key: "a", label: "Voter ID" }] }))).not.toBeNull();
    expect(publishProblems([f({ key: "q", type: "SHORT_TEXT", label: "Date of birth" })], "HR_SCREENING", {}))
      .toContain("Candidate forms can't ask about date of birth, identity numbers or health.");
    // Internal forms are not candidate forms: the check does not apply there.
    expect(publishProblems([f({ key: "q", type: "YES_NO", label: "Health and safety poster displayed?" })], "OUTLET_AUDIT", {})).toEqual([]);
    expect(SENSITIVE_SAMPLES.length).toBeGreaterThan(8);
  });

  it("a link token is 43 base64url characters and hashes to sha256 hex; a bad token hashes to null", () => {
    const a = newLinkToken();
    const b = newLinkToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toBe(createHash("sha256").update(a.token).digest("hex"));
    expect(hashLinkToken(a.token)).toBe(a.hash);
    for (const bad of ["", "abc", `${a.token}x`, `${a.token.slice(0, 42)}!`, "../etc/passwd"]) expect(hashLinkToken(bad)).toBeNull();
    expect(LINK_DAYS).toEqual({ min: 1, max: 30, default: 7 });
  });

  it("link state: open, expired at exactly the expiry time, submitted, cancelled", () => {
    const at = new Date("2026-12-04T10:00:00Z");
    expect(linkState({ status: "PENDING", tokenExpiresAt: new Date(at.getTime() + 1) }, at)).toBe("open");
    expect(linkState({ status: "PENDING", tokenExpiresAt: at }, at)).toBe("expired");
    expect(linkState({ status: "EXPIRED", tokenExpiresAt: new Date(at.getTime() + 1000) }, at)).toBe("expired");
    expect(linkState({ status: "SUBMITTED", tokenExpiresAt: at }, at)).toBe("submitted");
    expect(linkState({ status: "CANCELLED", tokenExpiresAt: new Date(at.getTime() + 1000) }, at)).toBe("cancelled");
  });

  it("recruitment templates parse with no starter, subject or review", () => {
    const r = parseTemplateInput({ title: "HR screening", family: "RECRUITMENT", purpose: "HR_SCREENING", starter: "HR_ASSIGNS", review: "NONE" });
    expect(r).toEqual({ ok: true, value: { title: "HR screening", description: null, family: "RECRUITMENT", purpose: "HR_SCREENING", starter: null, subject: null, review: null } });
    // Step 5 allows INTERVIEW_EVALUATION (tests/forms/evaluation-rules.test.ts); INITIAL_APPLICATION stays refused (D15).
    expect(parseTemplateInput({ title: "x", family: "RECRUITMENT", purpose: "INITIAL_APPLICATION" }).ok).toBe(false);
    expect(parseTemplateInput({ title: "x", family: "RECRUITMENT", purpose: "OUTLET_AUDIT" }).ok).toBe(false);
    expect(parseTemplateInput({ title: "x", purpose: "HR_SCREENING", starter: "HR_ASSIGNS", subject: "NONE", review: "NONE" }).ok).toBe(false);
  });

  it("uses the December privacy notice", () => {
    expect(PRIVACY_NOTICE_VERSION).toBe("2026-12-2");
  });

  it("counts IPv6 visitors by their /64 network, IPv4 by the whole address", () => {
    expect(rateAddress("203.0.113.7")).toBe("203.0.113.7");
    expect(rateAddress("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(rateAddress("2001:DB8:1:2:ffff:1:2:3")).toBe("2001:db8:1:2::/64");
    expect(rateAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(rateAddress("::ffff:cb00:7107")).toBe("203.0.113.7"); // the same address in hex
    expect(rateAddress("0:0:0:0:0:ffff:cb00:7107")).toBe("203.0.113.7");
    expect(rateAddress("1:0:0:0:0:ffff:cb00:7107")).toBe("1:0:0:0::/64"); // a real IPv6 address
    expect(rateAddress("::ffff:1:2:3")).toBe("0:0:0:0::/64"); // not a mapped IPv4 address
    expect(rateAddress(null)).toBeNull();
  });

  it("never tells the candidate that their data was removed", () => {
    expect(candidateCode("candidate_removed")).toBe("form_link_unavailable");
    expect(candidateCode("form_link_used")).toBe("form_link_used");
  });
});
