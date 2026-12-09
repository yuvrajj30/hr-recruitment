"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/attendance/rules";
import { jsonTooLarge, parseFieldDefs, parseTemplateInput } from "@/lib/forms/fields";
import { archiveTemplate, createTemplate, deleteTemplate, publishTemplate, restoreTemplate, saveFields, updateTemplate } from "@/lib/forms/templates";
import { actionFailure, signedInAction, singleString } from "@/lib/recruitment/action-helpers";
import type { FormState } from "@/lib/recruitment/form-state";

// Entry points for the Form Builder screens. Each one checks the session itself, reads only the fields it expects, and
// leaves every decision (permission, organisation, what may change) to src/lib/forms/templates.ts and the database.

const done = (prev: FormState, message: string | null = null): FormState => ({ message, fieldErrors: {}, done: (prev.done ?? 0) + 1 });
const NOT_POSSIBLE: FormState = { message: "That change is not possible. Reload the page and try again.", fieldErrors: {} };
const invalidFields = (errors: Record<string, string>, values: Record<string, string>): FormState => ({
  message: "Check the highlighted fields.", fieldErrors: errors, values,
});

const DETAIL_KEYS = ["title", "description", "family", "purpose", "starter", "subject", "review", "needsPayment"] as const;
function detailValues(formData: FormData): Record<string, string> {
  const values: Record<string, string> = {};
  for (const k of DETAIL_KEYS) values[k] = singleString(formData, k) ?? "";
  return values;
}
const templateIdOf = (formData: FormData): string | null => {
  const id = singleString(formData, "templateId");
  return id && isUuid(id) ? id : null;
};

export async function createTemplateAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const values = detailValues(formData);
  let id: string;
  try {
    const { ctx, deps } = await signedInAction();
    const parsed = parseTemplateInput(values);
    if (!parsed.ok) return invalidFields(parsed.errors, values);
    id = await createTemplate(deps, ctx, parsed.value);
  } catch (error) {
    return actionFailure(error, "form.create", values);
  }
  redirect(`/forms/${id}`);
}

export async function updateTemplateAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = templateIdOf(formData);
  if (!id) return NOT_POSSIBLE;
  const values = detailValues(formData);
  try {
    const { ctx, deps } = await signedInAction();
    // The purpose never changes; it is sent back with the form only so the same checks apply.
    const parsed = parseTemplateInput(values);
    if (!parsed.ok) return invalidFields(parsed.errors, values);
    const { title, description, starter, subject, review } = parsed.value;
    await updateTemplate(deps, ctx, id, { title, description, starter, subject, review });
  } catch (error) {
    return actionFailure(error, "form.update", values);
  }
  refresh();
  return done(prev, "Details saved.");
}

// The editor sends the whole field list as one JSON value.
export async function saveFieldsAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = templateIdOf(formData);
  const json = singleString(formData, "fields");
  if (!id || json === null || jsonTooLarge(json)) return NOT_POSSIBLE;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return NOT_POSSIBLE;
  }
  const parsed = parseFieldDefs(raw);
  if (!parsed.ok) return { message: "Some fields need attention.", fieldErrors: parsed.errors };
  try {
    const { ctx, deps } = await signedInAction();
    await saveFields(deps, ctx, id, parsed.value);
  } catch (error) {
    return actionFailure(error, "form.save_fields");
  }
  refresh();
  return done(prev, "Fields saved.");
}

export async function publishAction(prev: FormState, formData: FormData): Promise<FormState> {
  const id = templateIdOf(formData);
  if (!id) return NOT_POSSIBLE;
  let version: number;
  try {
    const { ctx, deps } = await signedInAction();
    version = await publishTemplate(deps, ctx, id);
  } catch (error) {
    return actionFailure(error, "form.publish");
  }
  refresh();
  return done(prev, `Published as version ${version}.`);
}

async function simpleAction(prev: FormState, formData: FormData, fn: typeof archiveTemplate, action: string, message: string): Promise<FormState> {
  const id = templateIdOf(formData);
  if (!id) return NOT_POSSIBLE;
  try {
    const { ctx, deps } = await signedInAction();
    await fn(deps, ctx, id);
  } catch (error) {
    return actionFailure(error, action);
  }
  refresh();
  return done(prev, message);
}

export async function archiveAction(prev: FormState, formData: FormData): Promise<FormState> {
  return simpleAction(prev, formData, archiveTemplate, "form.archive", "Form archived. Nothing new can start on it.");
}

export async function restoreAction(prev: FormState, formData: FormData): Promise<FormState> {
  return simpleAction(prev, formData, restoreTemplate, "form.restore", "Form restored.");
}

export async function deleteAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const id = templateIdOf(formData);
  if (!id) return NOT_POSSIBLE;
  try {
    const { ctx, deps } = await signedInAction();
    await deleteTemplate(deps, ctx, id);
  } catch (error) {
    return actionFailure(error, "form.delete");
  }
  redirect("/forms");
}
