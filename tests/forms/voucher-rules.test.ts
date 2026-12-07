// Form Builder step 3: the pure voucher rules (lifecycle, amount and date from the answers, rupees). Design §6.3, §6.4, D12.
import { describe, expect, it } from "vitest";
import type { FieldDef } from "@/lib/forms/fields";
import { voucherRoleLabel } from "@/lib/forms/fields";
import { isFinal, nextStatus, statusLabel } from "@/lib/forms/internal-rules";
import { formatRupees, paymentLines, voucherFacts } from "@/lib/forms/voucher-rules";

const f = (o: Partial<FieldDef> & Pick<FieldDef, "key" | "type">): FieldDef =>
  ({ label: o.key, description: null, required: true, options: null, config: {}, ...o });
const FIELDS: FieldDef[] = [
  f({ key: "amount", type: "AMOUNT", config: { role: "voucher_amount" } }),
  f({ key: "spent", type: "DATE", config: { role: "voucher_date" } }),
  f({ key: "what", type: "SHORT_TEXT", config: { role: "voucher_description" } }),
];

describe("voucher lifecycle (design §6.3)", () => {
  it("follows every arrow of the voucher diagram", () => {
    expect(nextStatus("APPROVAL", "DRAFT", "submit")).toBe("PENDING_APPROVAL");
    expect(nextStatus("APPROVAL", "PENDING_APPROVAL", "approve")).toBe("APPROVED");
    expect(nextStatus("APPROVAL", "PENDING_APPROVAL", "reject")).toBe("REJECTED");
    expect(nextStatus("APPROVAL", "PENDING_APPROVAL", "request_changes")).toBe("CHANGES_REQUESTED");
    expect(nextStatus("APPROVAL", "CHANGES_REQUESTED", "submit")).toBe("PENDING_APPROVAL");
    expect(nextStatus("APPROVAL", "APPROVED", "mark_paid")).toBe("PAID");
    for (const from of ["DRAFT", "PENDING_APPROVAL", "CHANGES_REQUESTED", "APPROVED"] as const) expect(nextStatus("APPROVAL", from, "cancel"), from).toBe("CANCELLED");
  });
  it("refuses moves the diagram does not have", () => {
    expect(nextStatus("APPROVAL", "PAID", "cancel")).toBeNull();
    expect(nextStatus("APPROVAL", "REJECTED", "approve")).toBeNull();
    expect(nextStatus("APPROVAL", "APPROVED", "approve")).toBeNull();
    expect(nextStatus("APPROVAL", "DRAFT", "mark_paid")).toBeNull();
    expect(nextStatus("APPROVAL", "PENDING_APPROVAL", "review")).toBeNull();
  });
  it("knows which states are final", () => {
    for (const s of ["REJECTED", "PAID", "CANCELLED", "REVIEWED"] as const) expect(isFinal(s), s).toBe(true);
    for (const s of ["DRAFT", "PENDING_APPROVAL", "APPROVED", "CHANGES_REQUESTED", "SUBMITTED"] as const) expect(isFinal(s), s).toBe(false);
  });
});

describe("amount and date from the answers (D12)", () => {
  it("reads the role-marked amount and date", () => {
    expect(voucherFacts(FIELDS, { amount: "1250.5", spent: "2026-11-28", what: "Milk" })).toEqual({ amount: "1250.50", spentOn: "2026-11-28" });
  });
  it("gives null when either is missing or not valid", () => {
    expect(voucherFacts(FIELDS, { spent: "2026-11-28" })).toBeNull();
    expect(voucherFacts(FIELDS, { amount: "0", spent: "2026-11-28" })).toBeNull();
    expect(voucherFacts(FIELDS, { amount: "12", spent: "2026-02-30" })).toBeNull();
    expect(voucherFacts(FIELDS.slice(1), { amount: "12", spent: "2026-11-28" })).toBeNull();
  });
});

describe("rupees", () => {
  it("writes amounts in Indian grouping with two decimals", () => {
    expect(formatRupees("1000000.00")).toBe("₹10,00,000.00");
    expect(formatRupees("1250.5")).toBe("₹1,250.50");
    expect(formatRupees("12")).toBe("₹12.00");
    expect(formatRupees("123456.78")).toBe("₹1,23,456.78");
  });
});

describe("payment history (final review)", () => {
  it("shows each record with its own correction note, the current one first", () => {
    // Latest first, as the database returns them: the original payment, then two corrections.
    const lines = paymentLines([
      { kind: "CORRECTION", paidOn: "2026-11-30", reference: "UPI 3", note: "Second fix" },
      { kind: "CORRECTION", paidOn: "2026-11-30", reference: "UPI 2", note: "First fix" },
      { kind: "PAID", paidOn: "2026-11-29", reference: "UPI 1", note: null },
    ]);
    expect(lines).toEqual([
      { current: true, text: "Paid on 30 Nov 2026, reference UPI 3. Correction: “Second fix”" },
      { current: false, text: "Earlier record: paid on 30 Nov 2026, reference UPI 2. Correction: “First fix”" },
      { current: false, text: "Earlier record: paid on 29 Nov 2026, reference UPI 1. First payment record." },
    ]);
  });
});

describe("sign-off vouchers (step 3b)", () => {
  it("go waiting → signed off and stop there", () => {
    expect(nextStatus("SIGN_OFF", "DRAFT", "submit")).toBe("PENDING_APPROVAL");
    expect(nextStatus("SIGN_OFF", "PENDING_APPROVAL", "approve")).toBe("APPROVED");
    expect(nextStatus("SIGN_OFF", "PENDING_APPROVAL", "reject")).toBe("REJECTED");
    expect(nextStatus("SIGN_OFF", "PENDING_APPROVAL", "request_changes")).toBe("CHANGES_REQUESTED");
    expect(nextStatus("SIGN_OFF", "PENDING_APPROVAL", "cancel")).toBe("CANCELLED");
    expect(nextStatus("SIGN_OFF", "APPROVED", "mark_paid")).toBeNull();
    expect(nextStatus("SIGN_OFF", "APPROVED", "cancel")).toBeNull();
  });
  it("a signed-off voucher is final; an approved payment voucher is not", () => {
    expect(isFinal("APPROVED", false)).toBe(true);
    expect(isFinal("APPROVED")).toBe(false);
    expect(isFinal("APPROVED", true)).toBe(false);
  });
  it("labels the statuses and the date for sign-off", () => {
    expect(statusLabel("APPROVED", false)).toBe("Signed off");
    expect(statusLabel("PENDING_APPROVAL", false)).toBe("Waiting for sign-off");
    expect(statusLabel("APPROVED")).toBe("Approved");
    expect(statusLabel("PENDING_APPROVAL", true)).toBe("Waiting for approval");
    expect(voucherRoleLabel("voucher_date", "SIGN_OFF")).toBe("Date");
    expect(voucherRoleLabel("voucher_date", "APPROVAL")).toBe("Date spent");
    expect(voucherRoleLabel("voucher_amount", "SIGN_OFF")).toBe("Voucher amount");
  });
});
