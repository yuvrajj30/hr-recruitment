"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/attendance/rules";
import { approveVoucher, correctVoucherPayment, markVoucherPaid, raiseVoucherFor, rejectVoucher, requestVoucherChanges } from "@/lib/forms/vouchers";
import { actionFailure, signedInAction, singleString } from "@/lib/recruitment/action-helpers";
import type { FormState } from "@/lib/recruitment/form-state";

// Entry points for the voucher screens. Each one checks the session itself, reads only the fields it expects, and leaves
// every decision (permission, nobody acting on their own voucher, the revision) to src/lib/forms/vouchers.ts and the
// database.

const done = (prev: FormState, message: string | null = null): FormState => ({ message, fieldErrors: {}, done: (prev.done ?? 0) + 1 });
const NOT_POSSIBLE: FormState = { message: "That change is not possible. Reload the page and try again.", fieldErrors: {} };
const idOf = (formData: FormData, name: string): string | null => {
  const v = singleString(formData, name);
  return v && isUuid(v) ? v : null;
};
const revisionOf = (formData: FormData): number | null => {
  const n = Number(singleString(formData, "revision"));
  return Number.isInteger(n) && n >= 1 ? n : null;
};

// Approve, reject (with a reason) or ask for changes (with a note) on the revision shown.
export async function decideVoucherAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = idOf(formData, "submissionId");
  const revision = revisionOf(formData);
  const decision = singleString(formData, "decision");
  const note = singleString(formData, "note") ?? "";
  if (!id || !revision || !["approve", "reject", "changes"].includes(decision ?? "")) return NOT_POSSIBLE;
  if (decision !== "approve" && !note.trim()) {
    const msg = decision === "reject" ? "Say why it is rejected." : "Say what needs to change.";
    return { message: msg, fieldErrors: { note: msg }, values: { note } };
  }
  try {
    const { ctx, deps } = await signedInAction();
    if (decision === "approve") await approveVoucher(deps, ctx, id, revision);
    else if (decision === "reject") await rejectVoucher(deps, ctx, id, revision, note);
    else await requestVoucherChanges(deps, ctx, id, revision, note);
  } catch (error) {
    return actionFailure(error, "voucher.decide", { note });
  }
  refresh();
  return done(prev, decision === "approve" ? "Approved." : decision === "reject" ? "Rejected." : "Changes asked for.");
}

export async function payVoucherAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = idOf(formData, "submissionId");
  const revision = revisionOf(formData);
  const values = { paidOn: singleString(formData, "paidOn") ?? "", reference: singleString(formData, "reference") ?? "" };
  if (!id || !revision) return NOT_POSSIBLE;
  try {
    const { ctx, deps } = await signedInAction();
    await markVoucherPaid(deps, ctx, id, revision, values);
  } catch (error) {
    return actionFailure(error, "voucher.pay", values);
  }
  refresh();
  return done(prev, "Marked as paid.");
}

export async function correctPaymentAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = idOf(formData, "submissionId");
  const values = {
    paidOn: singleString(formData, "paidOn") ?? "", reference: singleString(formData, "reference") ?? "", note: singleString(formData, "note") ?? "",
  };
  if (!id) return NOT_POSSIBLE;
  if (!values.note.trim()) return { message: "Say what was wrong.", fieldErrors: { note: "Say what was wrong." }, values };
  try {
    const { ctx, deps } = await signedInAction();
    await correctVoucherPayment(deps, ctx, id, values);
  } catch (error) {
    return actionFailure(error, "voucher.correct_payment", values);
  }
  refresh();
  return done(prev, "Payment record corrected.");
}

// HR raises a voucher for an employee without a login, then fills it in like any voucher.
export async function raiseForAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = { templateId: singleString(formData, "templateId") ?? "", employee: singleString(formData, "employee") ?? "", outlet: singleString(formData, "outlet") ?? "" };
  let id: string;
  try {
    const { ctx, deps } = await signedInAction();
    id = await raiseVoucherFor(deps, ctx, { templateId: values.templateId, employeeId: values.employee, outletId: values.outlet });
  } catch (error) {
    return actionFailure(error, "voucher.raise_for", values);
  }
  redirect(`/forms/inbox/${id}`);
}
