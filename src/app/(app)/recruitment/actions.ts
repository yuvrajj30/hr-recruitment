"use server";

import { redirect } from "next/navigation";
import { actionFailure, signedInAction, singleString } from "@/lib/recruitment/action-helpers";
import type { FormState } from "@/lib/recruitment/form-state";
import { formDataToJobFields, parseJobInput } from "@/lib/recruitment/job-input";
import { isJobAction } from "@/lib/recruitment/job-status";
import { changeJobStatus, createJob, updateJob } from "@/lib/recruitment/jobs";

// The entry points the job forms call. Anyone can POST to these directly, so each one checks the
// session itself first (src/lib/recruitment/action-helpers.ts), reads only the fields it expects, and hands the real
// decisions (permission, organisation, rules) to the service in src/lib/recruitment/jobs.ts.

export async function createJobAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = formDataToJobFields(formData);
  let jobId: string;
  try {
    const { ctx, deps } = await signedInAction();
    const parsed = parseJobInput(values);
    if (!parsed.ok) return { message: "Check the highlighted fields.", fieldErrors: parsed.errors, values };
    jobId = (await createJob(deps, ctx, parsed.value)).id;
  } catch (error) {
    return actionFailure(error, "job.create", values);
  }
  redirect(`/recruitment/jobs/${jobId}?saved=created`);
}

export async function updateJobAction(jobId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const values = formDataToJobFields(formData);
  try {
    const { ctx, deps } = await signedInAction();
    const parsed = parseJobInput(values);
    if (!parsed.ok) return { message: "Check the highlighted fields.", fieldErrors: parsed.errors, values };
    await updateJob(deps, ctx, jobId, parsed.value);
  } catch (error) {
    return actionFailure(error, "job.update", values);
  }
  redirect(`/recruitment/jobs/${jobId}?saved=updated`);
}

export async function changeJobStatusAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const jobId = singleString(formData, "jobId");
  const action = singleString(formData, "action");
  if (!jobId || !isJobAction(action)) return { message: "That change is not possible.", fieldErrors: {} };
  try {
    const { ctx, deps } = await signedInAction();
    await changeJobStatus(deps, ctx, jobId, action);
  } catch (error) {
    return actionFailure(error, `job.${action}`);
  }
  // A fresh address, so an older "Changes saved." notice from the URL is replaced by this one.
  redirect(`/recruitment/jobs/${jobId}?saved=${action}`);
}
