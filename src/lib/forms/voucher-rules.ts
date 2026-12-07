// Form Builder step 3: pure voucher rules (amount and date from the answers, rupees). The database repeats the amount and
// date check on every revision (trigger check_voucher_revision). Design: docs/superpowers/specs/2026-11-28-form-builder-design.md
// sections 6.1 and 6.4, decision D12.
import { isDay } from "@/lib/attendance/rules";
import { formatDay } from "@/lib/recruitment/labels";
import { type FieldDef, FORM_LIMITS } from "./fields";

const AMOUNT = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/;

// The amount ("1250.50") and date spent of a voucher's answers, from its fields marked voucher_amount and voucher_date;
// null when either is missing or not valid.
export function voucherFacts(fields: FieldDef[], answers: Record<string, unknown>): { amount: string; spentOn: string } | null {
  const amountField = fields.find((x) => x.config.role === "voucher_amount" && x.type === "AMOUNT");
  const dateField = fields.find((x) => x.config.role === "voucher_date" && x.type === "DATE");
  if (!amountField || !dateField) return null;
  const a = answers[amountField.key];
  const d = answers[dateField.key];
  if (typeof a !== "string" || !AMOUNT.test(a.trim()) || typeof d !== "string" || !isDay(d)) return null;
  const n = Number(a.trim());
  if (n <= 0 || n > Number(FORM_LIMITS.amountMax)) return null;
  return { amount: n.toFixed(2), spentOn: d };
}

// "₹1,23,456.78": Indian grouping (last three digits, then pairs), always two decimals.
export function formatRupees(amount: string): string {
  const [whole, frac = ""] = Number(amount).toFixed(2).split(".");
  const last3 = whole!.slice(-3);
  const rest = whole!.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `₹${rest ? `${rest},${last3}` : last3}.${frac}`;
}

export type PaymentRecord = { kind: "PAID" | "CORRECTION"; paidOn: string; reference: string; note: string | null };

// The payment history as lines, latest first: the current record, then the earlier ones. Each correction shows its own
// reason (why it replaced the record before it); the first record says so.
export function paymentLines(records: PaymentRecord[]): { current: boolean; text: string }[] {
  return records.map((p, i) => {
    const base = `${i === 0 ? "Paid" : "Earlier record: paid"} on ${formatDay(p.paidOn)}, reference ${p.reference}.`;
    const why = p.kind === "CORRECTION" ? ` Correction: “${p.note ?? ""}”` : " First payment record.";
    return { current: i === 0, text: base + (i === 0 && p.kind === "PAID" ? "" : why) };
  });
}

