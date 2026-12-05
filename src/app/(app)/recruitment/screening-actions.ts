"use server";

import { refresh } from "next/cache";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { cancelScreeningLink, sendScreeningForm } from "@/lib/forms/screening";
import { LINK_DAYS } from "@/lib/forms/screening-rules";
import { actionFailure, signedInAction, singleString } from "@/lib/recruitment/action-helpers";
import type { FormState } from "@/lib/recruitment/form-state";

// HR sends a screening form to an application, or cancels a link not yet used (Form Builder step 4). The link is
// returned to this one response only and shown once; it is never stored or logged. The services and the database
// check the permission (form:assign), the organisation and the application again.

export type SendState = FormState & { link?: string; assignmentId?: string };

export async function sendScreeningAction(prev: SendState, formData: FormData): Promise<SendState> {
  const applicationId = singleString(formData, "applicationId");
  const templateId = singleString(formData, "templateId");
  const days = Number(singleString(formData, "days") ?? LINK_DAYS.default);
  if (!applicationId) return { message: "That application was not found.", fieldErrors: {} };
  if (!templateId) return { message: "Check the highlighted fields.", fieldErrors: { templateId: "Choose a form." } };
  let sent: { link: string; assignmentId: string };
  try {
    const { ctx, deps } = await signedInAction();
    sent = await sendScreeningForm({ ...deps, appOrigin: getAuthRuntime().appOrigin }, ctx, { applicationId, templateId, days });
  } catch (error) {
    return actionFailure(error, "screening.send");
  }
  refresh();
  return { message: null, fieldErrors: {}, done: (prev.done ?? 0) + 1, link: sent.link, assignmentId: sent.assignmentId };
}

export async function cancelScreeningAction(prev: FormState, formData: FormData): Promise<FormState> {
  const assignmentId = singleString(formData, "assignmentId");
  if (!assignmentId) return { message: "That link was not found.", fieldErrors: {} };
  try {
    const { ctx, deps } = await signedInAction();
    await cancelScreeningLink(deps, ctx, assignmentId);
  } catch (error) {
    return actionFailure(error, "screening.cancel");
  }
  refresh();
  return { message: null, fieldErrors: {}, done: (prev.done ?? 0) + 1 };
}
