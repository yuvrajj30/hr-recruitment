"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/attendance/rules";
import { AuthError } from "@/lib/auth/errors";
import { jsonTooLarge } from "@/lib/forms/fields";
import {
  assignForm, cancelAssignment, cancelForm, reassign, removeFile, requestChanges, reviewForm, saveDraft, startAssignment, startOwn, submitForm, uploadFile,
} from "@/lib/forms/internal";
import { actionFailure, signedInAction, singleString } from "@/lib/recruitment/action-helpers";
import type { FormState } from "@/lib/recruitment/form-state";

// Entry points for the internal forms screens (My forms, filling in, Form records, Assign). Each one checks the session
// itself, reads only the fields it expects, and leaves every decision (permission, organisation, what may change) to
// src/lib/forms/internal.ts and the database.

const done = (prev: FormState, message: string | null = null): FormState => ({ message, fieldErrors: {}, done: (prev.done ?? 0) + 1 });
const NOT_POSSIBLE: FormState = { message: "That change is not possible. Reload the page and try again.", fieldErrors: {} };
const idOf = (formData: FormData, name: string): string | null => {
  const v = singleString(formData, name);
  return v && isUuid(v) ? v : null;
};
const optionalId = (formData: FormData, name: string): string | null => idOf(formData, name);
function answersOf(formData: FormData): Record<string, unknown> | null {
  const json = singleString(formData, "answers");
  if (json === null || jsonTooLarge(json)) return null;
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// HR assigns a published form.
export async function assignFormAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const templateId = idOf(formData, "templateId");
  if (!templateId) return NOT_POSSIBLE;
  const values = {
    filler: singleString(formData, "filler") ?? "", outlet: singleString(formData, "outlet") ?? "", employee: singleString(formData, "employee") ?? "",
    dueOn: singleString(formData, "dueOn") ?? "",
  };
  if (!isUuid(values.filler)) return { message: "Check the highlighted fields.", fieldErrors: { filler: "Choose who fills it in." }, values };
  try {
    const { ctx, deps } = await signedInAction();
    await assignForm(deps, ctx, {
      templateId, fillerEmployeeId: values.filler, subjectOutletId: optionalId(formData, "outlet"), subjectEmployeeId: optionalId(formData, "employee"),
      dueOn: values.dueOn || null,
    });
  } catch (error) {
    return actionFailure(error, "form.assign", values);
  }
  redirect("/forms/submissions?assigned=1");
}

// The filler opens an assignment (creating the draft the first time).
export async function startAssignmentAction(formData: FormData): Promise<void> {
  const assignmentId = idOf(formData, "assignmentId");
  if (!assignmentId) redirect("/forms/inbox");
  let id: string;
  try {
    const { ctx, deps } = await signedInAction();
    id = await startAssignment(deps, ctx, assignmentId);
  } catch (error) {
    // A plain form with no message area: the reason goes to My forms as a notice. actionFailure still logs an
    // unexpected failure and passes Next.js's own signals through.
    actionFailure(error, "form.start_assignment");
    if (error instanceof AuthError && error.status === 401) redirect("/login?next=%2Fforms%2Finbox&reason=expired");
    redirect("/forms/inbox?notice=unavailable");
  }
  redirect(`/forms/inbox/${id}`);
}

// Staff start a form themselves.
export async function startOwnAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const templateId = idOf(formData, "templateId");
  if (!templateId) return NOT_POSSIBLE;
  let id: string;
  try {
    const { ctx, deps } = await signedInAction();
    id = await startOwn(deps, ctx, templateId, { outletId: optionalId(formData, "outlet"), employeeId: optionalId(formData, "employee") });
  } catch (error) {
    return actionFailure(error, "form.start");
  }
  redirect(`/forms/inbox/${id}`);
}

export async function saveDraftAction(prev: FormState, formData: FormData): Promise<FormState> {
  const submissionId = idOf(formData, "submissionId");
  const answers = answersOf(formData);
  if (!submissionId || !answers) return NOT_POSSIBLE;
  try {
    const { ctx, deps } = await signedInAction();
    await saveDraft(deps, ctx, submissionId, answers);
  } catch (error) {
    return actionFailure(error, "form.save_draft");
  }
  return done(prev, "Draft saved.");
}

// Saves the answers on screen, then submits them.
export async function submitFormAction(prev: FormState, formData: FormData): Promise<FormState> {
  const submissionId = idOf(formData, "submissionId");
  const answers = answersOf(formData);
  const revision = Number(singleString(formData, "revision"));
  if (!submissionId || !answers || !Number.isInteger(revision) || revision < 0) return NOT_POSSIBLE;
  let number: string;
  try {
    const { ctx, deps } = await signedInAction();
    await saveDraft(deps, ctx, submissionId, answers);
    const r = await submitForm(deps, ctx, submissionId, revision);
    if (!r.ok) return { message: "Some answers need attention.", fieldErrors: r.fieldErrors };
    number = r.number;
  } catch (error) {
    return actionFailure(error, "form.submit");
  }
  redirect(`/forms/inbox/${submissionId}?submitted=${encodeURIComponent(number)}`);
}

export type UploadResult = { ok: true; fileId: string; name: string } | { ok: false; message: string };

// One file per request (the request size limit), called from the fill-in screen.
export async function uploadFileAction(formData: FormData): Promise<UploadResult> {
  const submissionId = idOf(formData, "submissionId");
  const fieldKey = singleString(formData, "fieldKey");
  const file = formData.get("file");
  if (!submissionId || !fieldKey || !file || typeof file === "string" || file.size === 0) return { ok: false, message: "Choose a file." };
  if (file.size > 5 * 1024 * 1024) return { ok: false, message: "That file is larger than 5 MB." };
  try {
    const { ctx, deps } = await signedInAction();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileId = await uploadFile(deps, ctx, submissionId, fieldKey, { name: file.name || "file", size: bytes.length, bytes });
    return { ok: true, fileId, name: file.name || "file" };
  } catch (error) {
    const r = actionFailure(error, "form.upload");
    return { ok: false, message: r.message ?? "The file could not be added." };
  }
}

export async function removeFileAction(formData: FormData): Promise<{ ok: boolean; message?: string }> {
  const fileId = idOf(formData, "fileId");
  if (!fileId) return { ok: false, message: "That file was not found." };
  try {
    const { ctx, deps } = await signedInAction();
    await removeFile(deps, ctx, fileId);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: actionFailure(error, "form.remove_file").message ?? "The file could not be removed." };
  }
}

// HR's decisions.
export async function decideAction(prev: FormState, formData: FormData): Promise<FormState> {
  const submissionId = idOf(formData, "submissionId");
  const revision = Number(singleString(formData, "revision"));
  const decision = singleString(formData, "decision");
  const note = singleString(formData, "note") ?? "";
  if (!submissionId || !Number.isInteger(revision) || (decision !== "review" && decision !== "changes")) return NOT_POSSIBLE;
  if (decision === "changes" && !note.trim()) return { message: "Say what needs to change.", fieldErrors: { note: "Say what needs to change." }, values: { note } };
  try {
    const { ctx, deps } = await signedInAction();
    if (decision === "review") await reviewForm(deps, ctx, submissionId, revision);
    else await requestChanges(deps, ctx, submissionId, revision, note);
  } catch (error) {
    return actionFailure(error, "form.decide", { note });
  }
  refresh();
  return done(prev, decision === "review" ? "Marked as reviewed." : "Changes requested.");
}

export async function cancelFormAction(prev: FormState, formData: FormData): Promise<FormState> {
  const submissionId = idOf(formData, "submissionId");
  if (!submissionId) return NOT_POSSIBLE;
  const reason = singleString(formData, "reason") ?? "";
  try {
    const { ctx, deps } = await signedInAction();
    await cancelForm(deps, ctx, submissionId, reason.trim() || null);
  } catch (error) {
    return actionFailure(error, "form.cancel", { reason });
  }
  refresh();
  return done(prev, "Cancelled.");
}

export async function cancelAssignmentAction(prev: FormState, formData: FormData): Promise<FormState> {
  const assignmentId = idOf(formData, "assignmentId");
  if (!assignmentId) return NOT_POSSIBLE;
  const reason = singleString(formData, "reason") ?? "";
  if (!reason.trim()) return { message: "Give a reason.", fieldErrors: { reason: "Give a reason." }, values: { reason } };
  try {
    const { ctx, deps } = await signedInAction();
    await cancelAssignment(deps, ctx, assignmentId, reason);
  } catch (error) {
    return actionFailure(error, "form.cancel_assignment", { reason });
  }
  refresh();
  return done(prev, "Cancelled.");
}

export async function reassignAction(prev: FormState, formData: FormData): Promise<FormState> {
  const assignmentId = idOf(formData, "assignmentId");
  const filler = singleString(formData, "filler") ?? "";
  if (!assignmentId) return NOT_POSSIBLE;
  if (!isUuid(filler)) return { message: "Choose who fills it in.", fieldErrors: { filler: "Choose who fills it in." } };
  try {
    const { ctx, deps } = await signedInAction();
    await reassign(deps, ctx, assignmentId, filler);
  } catch (error) {
    return actionFailure(error, "form.reassign");
  }
  refresh();
  return done(prev, "Reassigned.");
}
