// Form Builder step 2: the pure rules of internal forms (outlet audits, supervision checks, general forms), shared by the
// screens and services. The database functions (app_iform_*) enforce the same lifecycle and numbering.
// Design: docs/superpowers/specs/2026-11-28-form-builder-design.md sections 6.1-6.3.
import type { InternalPurpose, Review, Subject } from "./fields";

export const SUBMISSION_STATUSES = [
  "DRAFT", "SUBMITTED", "CHANGES_REQUESTED", "REVIEWED", "CANCELLED", "PENDING_APPROVAL", "APPROVED", "REJECTED", "PAID",
] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];
export const ASSIGNMENT_STATUSES = ["OPEN", "SUBMITTED", "CANCELLED", "FILLER_UNAVAILABLE"] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];
export type FormAction = "submit" | "review" | "request_changes" | "cancel" | "approve" | "reject" | "mark_paid";

export const STATUS_LABELS: Record<SubmissionStatus, string> = {
  DRAFT: "Draft", SUBMITTED: "Submitted", CHANGES_REQUESTED: "Changes requested", REVIEWED: "Reviewed", CANCELLED: "Cancelled",
  PENDING_APPROVAL: "Waiting for approval", APPROVED: "Approved", REJECTED: "Rejected", PAID: "Paid",
};
const FINAL: readonly SubmissionStatus[] = ["REVIEWED", "CANCELLED", "REJECTED", "PAID"];
// A sign-off voucher (needsPayment false) is final once signed off (APPROVED); a payment voucher then waits to be paid.
export const isFinal = (status: SubmissionStatus, needsPayment = true): boolean =>
  FINAL.includes(status) || (status === "APPROVED" && needsPayment === false);
// The label of a status; a sign-off voucher waits for and gets a sign-off rather than an approval.
export function statusLabel(status: SubmissionStatus, needsPayment = true): string {
  if (needsPayment === false && status === "PENDING_APPROVAL") return "Waiting for sign-off";
  if (needsPayment === false && status === "APPROVED") return "Signed off";
  return STATUS_LABELS[status];
}
export const ASSIGNMENT_LABELS: Record<AssignmentStatus, string> = {
  OPEN: "Open", SUBMITTED: "Submitted", CANCELLED: "Cancelled", FILLER_UNAVAILABLE: "Needs a new person",
};

export const NUMBER_PREFIX: Record<InternalPurpose, string> = { OUTLET_AUDIT: "AUD", SUPERVISION_CHECK: "SUP", GENERAL: "FRM", VOUCHER: "VCH" };

// AUD-2026-0012: at least 4 digits, more after 9999.
export function formNumber(purpose: InternalPurpose, year: number, n: number): string {
  return `${NUMBER_PREFIX[purpose]}-${year}-${String(n).padStart(4, "0")}`;
}

// The next status, or null when the move is not in the lifecycle (design 6.3). A form without a review is final once
// submitted; a voucher (review APPROVAL) is approved, rejected or sent back, then paid; a sign-off voucher (review
// SIGN_OFF, step 3b) is signed off and stops there.
export function nextStatus(review: Review, from: SubmissionStatus, action: FormAction): SubmissionStatus | null {
  if (review === "APPROVAL" || review === "SIGN_OFF") {
    const paid = review === "APPROVAL";
    if (action === "submit") return from === "DRAFT" || from === "CHANGES_REQUESTED" ? "PENDING_APPROVAL" : null;
    if (action === "approve") return from === "PENDING_APPROVAL" ? "APPROVED" : null;
    if (action === "reject") return from === "PENDING_APPROVAL" ? "REJECTED" : null;
    if (action === "request_changes") return from === "PENDING_APPROVAL" ? "CHANGES_REQUESTED" : null;
    if (action === "mark_paid") return paid && from === "APPROVED" ? "PAID" : null;
    if (action === "cancel") return ["DRAFT", "PENDING_APPROVAL", "CHANGES_REQUESTED", ...(paid ? ["APPROVED"] : [])].includes(from) ? "CANCELLED" : null;
    return null;
  }
  if (action === "approve" || action === "reject" || action === "mark_paid") return null;
  if (action === "submit") return from === "DRAFT" || (from === "CHANGES_REQUESTED" && review === "HR_REVIEW") ? "SUBMITTED" : null;
  if (review !== "HR_REVIEW") return action === "cancel" && from === "DRAFT" ? "CANCELLED" : null;
  if (action === "review") return from === "SUBMITTED" ? "REVIEWED" : null;
  if (action === "request_changes") return from === "SUBMITTED" ? "CHANGES_REQUESTED" : null;
  return from === "DRAFT" || from === "SUBMITTED" || from === "CHANGES_REQUESTED" ? "CANCELLED" : null;
}

// Who may try which action in which status: the filler works on and cancels their own draft; HR reviews, asks for
// changes and cancels anything not final (with a reason).
export function canAct(status: SubmissionStatus, role: "filler" | "hr", action: FormAction): boolean {
  if (role === "filler") {
    if (action === "submit") return status === "DRAFT" || status === "CHANGES_REQUESTED";
    if (action === "cancel") return status === "DRAFT" || status === "CHANGES_REQUESTED";
    return false;
  }
  if (action === "submit") return false;
  if (action === "cancel") return status === "DRAFT" || status === "SUBMITTED" || status === "CHANGES_REQUESTED";
  if (action !== "review" && action !== "request_changes") return false; // voucher decisions: see voucher-rules.ts
  return status === "SUBMITTED";
}

// What a form of each purpose may be about: an audit is about an outlet, a check about an employee (often at an outlet),
// a general form about anything.
export function subjectAllowed(purpose: InternalPurpose, subject: Subject): boolean {
  if (purpose === "OUTLET_AUDIT") return subject === "OUTLET";
  if (purpose === "SUPERVISION_CHECK") return subject === "EMPLOYEE" || subject === "OUTLET_AND_EMPLOYEE";
  if (purpose === "VOUCHER") return subject === "OUTLET"; // the requester is the employee; the outlet is chosen (step 3)
  return true;
}
