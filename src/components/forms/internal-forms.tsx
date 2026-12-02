"use client";

import { Paperclip, Trash2 } from "lucide-react";
import { useActionState, useRef, useState, useTransition } from "react";
import {
  assignFormAction, cancelAssignmentAction, cancelFormAction, decideAction, reassignAction, removeFileAction, saveDraftAction, startOwnAction,
  submitFormAction, uploadFileAction,
} from "@/app/(app)/forms/internal-actions";
import { FormMessage, SelectField, TextField } from "@/components/attendance/form-bits";
import { Answer } from "@/components/forms/form-renderer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Textarea } from "@/components/ui/input";
import type { FieldDef } from "@/lib/forms/fields";
import { EMPTY_FORM_STATE } from "@/lib/recruitment/form-state";

// The internal forms' screens: plain forms posting to Server Actions; the server and the database decide. Props are
// plain values. Files go up one per request as soon as they are chosen, and their ids become the field's answer.

type Answers = Record<string, unknown>;
type FileItem = { id: string; name: string; locked: boolean };

const ACCEPT: Record<string, string> = { photo: "image/jpeg,image/png,image/webp,image/heic,.heic", pdf: "application/pdf" };

export function FillForm({ submissionId, revision, fields, initialAnswers, files }: {
  submissionId: string; revision: number; fields: FieldDef[]; initialAnswers: Answers; files: { id: string; fieldKey: string; name: string; locked: boolean }[];
}) {
  const [answers, setAnswers] = useState<Answers>(initialAnswers);
  const [names, setNames] = useState<Record<string, FileItem>>(() => Object.fromEntries(files.map((f) => [f.id, { id: f.id, name: f.name, locked: f.locked }])));
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [saveState, saveAction, saving] = useActionState(saveDraftAction, EMPTY_FORM_STATE);
  const [submitState, submitAction, submitting] = useActionState(submitFormAction, EMPTY_FORM_STATE);
  const [uploading, startUpload] = useTransition();
  const json = JSON.stringify(answers);
  const errors = submitState.fieldErrors;
  const set = (key: string, value: unknown) => setAnswers((a) => ({ ...a, [key]: value }));

  const upload = (key: string, input: HTMLInputElement) => {
    const file = input.files?.[0];
    if (!file) return;
    const data = new FormData();
    data.set("submissionId", submissionId);
    data.set("fieldKey", key);
    data.set("file", file);
    startUpload(async () => {
      const r = await uploadFileAction(data);
      input.value = "";
      if (!r.ok) return setFileErrors((e) => ({ ...e, [key]: r.message }));
      setFileErrors((e) => ({ ...e, [key]: "" }));
      setNames((n) => ({ ...n, [r.fileId]: { id: r.fileId, name: r.name, locked: false } }));
      setAnswers((a) => ({ ...a, [key]: [...(Array.isArray(a[key]) ? (a[key] as string[]) : []), r.fileId] }));
    });
  };
  const remove = (key: string, item: FileItem) => {
    setAnswers((a) => ({ ...a, [key]: (Array.isArray(a[key]) ? (a[key] as string[]) : []).filter((x) => x !== item.id) }));
    if (item.locked) return; // already part of an earlier submit: it is only taken out of this answer
    const data = new FormData();
    data.set("fileId", item.id);
    startUpload(async () => {
      const r = await removeFileAction(data);
      if (!r.ok) setFileErrors((e) => ({ ...e, [key]: r.message ?? "" }));
    });
  };

  return (
    <div className="space-y-5">
      {fields.map((f) => {
        const id = `ans-${f.key}`;
        const err = errors[f.key] || fileErrors[f.key];
        if (f.type === "SECTION") {
          return (
            <div key={f.key} className="border-b border-border pb-2 pt-2">
              <h3 className="text-sm font-semibold text-fg">{f.label}</h3>
              {f.description && <p className="mt-0.5 text-[13px] text-fg-muted">{f.description}</p>}
            </div>
          );
        }
        const chosen = Array.isArray(answers[f.key]) ? (answers[f.key] as string[]) : [];
        const max = f.config.maxFiles ?? 1;
        return (
          <div key={f.key} className="space-y-1.5">
            <Label htmlFor={id}>
              {f.label}
              {f.required && <span className="ml-0.5 text-danger" aria-hidden>*</span>}
              {f.required && <span className="sr-only"> (required)</span>}
            </Label>
            {f.description && <p className="text-xs text-fg-muted">{f.description}</p>}
            {f.type === "FILE_UPLOAD" ? (
              <div className="space-y-2">
                {chosen.length > 0 && (
                  <ul className="space-y-1 text-[13px]">
                    {chosen.map((fid) => {
                      const item = names[fid] ?? { id: fid, name: "File", locked: true };
                      return (
                        <li key={fid} className="flex items-center gap-2">
                          <Paperclip className="size-3.5 text-fg-muted" aria-hidden />
                          <a href={`/api/form-files/${fid}`} className="truncate text-fg hover:underline">{item.name}</a>
                          <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${item.name}`} disabled={uploading} onClick={() => remove(f.key, item)}>
                            <Trash2 aria-hidden />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {chosen.length < max && (
                  <Input id={id} type="file" className="h-auto py-1.5" disabled={uploading} aria-invalid={err ? true : undefined}
                    accept={(f.config.kinds ?? ["photo", "pdf"]).map((k) => ACCEPT[k]).join(",")} onChange={(e) => upload(f.key, e.currentTarget)} />
                )}
                <p className="text-xs text-fg-muted">
                  {(f.config.kinds ?? ["photo", "pdf"]).length === 1 ? (f.config.kinds![0] === "photo" ? "Photo" : "PDF") : "Photo or PDF"}, up to {max} file
                  {max === 1 ? "" : "s"}, 5 MB each.{uploading ? " Uploading…" : ""}
                </p>
              </div>
            ) : (
              <Answer field={f} id={id} value={answers[f.key]} onChange={(v) => set(f.key, v)} invalid={Boolean(err)} />
            )}
            {err && <p className="text-xs font-medium text-danger">{err}</p>}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <form action={submitAction}>
          <input type="hidden" name="submissionId" value={submissionId} />
          <input type="hidden" name="revision" value={revision} />
          <input type="hidden" name="answers" value={json} />
          <Button type="submit" disabled={submitting || saving || uploading}>
            {revision > 0 ? "Submit again" : "Submit"}
          </Button>
        </form>
        <form action={saveAction}>
          <input type="hidden" name="submissionId" value={submissionId} />
          <input type="hidden" name="answers" value={json} />
          <Button type="submit" variant="secondary" disabled={submitting || saving || uploading}>
            Save draft
          </Button>
        </form>
        <FormMessage state={submitState.message ? submitState : saveState} />
      </div>
    </div>
  );
}

// HR: mark as reviewed, or ask for changes with a note the filler sees.
export function DecisionPanel({ submissionId, revision }: { submissionId: string; revision: number }) {
  const [state, action, pending] = useActionState(decideAction, EMPTY_FORM_STATE);
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="submissionId" value={submissionId} />
      <input type="hidden" name="revision" value={revision} />
      <div className="space-y-1">
        <Label htmlFor="decision-note">Note for the person who filled it in (needed to ask for changes)</Label>
        <Textarea id="decision-note" name="note" rows={3} maxLength={1000} defaultValue={state.values?.note} aria-invalid={state.fieldErrors.note ? true : undefined} />
        {state.fieldErrors.note && <p className="text-xs font-medium text-danger">{state.fieldErrors.note}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" name="decision" value="review" disabled={pending}>
          Mark as reviewed
        </Button>
        <Button type="submit" name="decision" value="changes" variant="secondary" disabled={pending}>
          Ask for changes
        </Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function CancelFormButton({ submissionId, needReason }: { submissionId: string; needReason: boolean }) {
  const [state, action, pending] = useActionState(cancelFormAction, EMPTY_FORM_STATE);
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <Button type="button" variant="ghost" onClick={() => setOpen(true)}>
        Cancel this form
      </Button>
    );
  }
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="submissionId" value={submissionId} />
      <TextField label={needReason ? "Reason" : "Reason (optional)"} name="reason" maxLength={1000} required={needReason} error={state.fieldErrors.reason} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="danger" disabled={pending}>
          Cancel the form
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Keep it
        </Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export type AssignChoices = { subject: string; fillers: { id: string; label: string }[]; outlets: { id: string; name: string }[]; employees: { id: string; label: string }[] };

export function AssignForm({ templateId, choices }: { templateId: string; choices: AssignChoices }) {
  const [state, action, pending] = useActionState(assignFormAction, EMPTY_FORM_STATE);
  const e = state.fieldErrors;
  const wantsOutlet = choices.subject === "OUTLET" || choices.subject === "OUTLET_AND_EMPLOYEE";
  const wantsEmployee = choices.subject === "EMPLOYEE" || choices.subject === "OUTLET_AND_EMPLOYEE";
  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="templateId" value={templateId} />
      <SelectField label="Who fills it in" name="filler" defaultValue={state.values?.filler ?? ""} required error={e.filler}
        hint="Only employees with an active login can fill in forms.">
        <option value="">Choose…</option>
        {choices.fillers.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
      </SelectField>
      {wantsOutlet && (
        <SelectField label="Outlet" name="outlet" defaultValue={state.values?.outlet ?? ""} required error={e.outlet}>
          <option value="">Choose…</option>
          {choices.outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </SelectField>
      )}
      {wantsEmployee && (
        <SelectField label="Employee being checked" name="employee" defaultValue={state.values?.employee ?? ""} required error={e.employee}
          hint="They do not see the check.">
          <option value="">Choose…</option>
          {choices.employees.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
        </SelectField>
      )}
      <TextField label="Due date (optional)" name="dueOn" type="date" defaultValue={state.values?.dueOn ?? ""} error={e.dueOn} className="max-w-56" />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>
          Assign
        </Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function StartOwnForm({ templateId, title, outlets }: { templateId: string; title: string; outlets: { id: string; name: string }[] | null }) {
  const [state, action, pending] = useActionState(startOwnAction, EMPTY_FORM_STATE);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="templateId" value={templateId} />
      {outlets && (
        <SelectField label={`Outlet for “${title}”`} name="outlet" required defaultValue={outlets.length === 1 ? outlets[0]!.id : ""}>
          <option value="">Choose…</option>
          {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </SelectField>
      )}
      <Button type="submit" variant="secondary" disabled={pending}>
        Start
      </Button>
      <FormMessage state={state} />
    </form>
  );
}

// HR, for work whose filler left (reassign) or that is no longer needed (cancel).
export function AssignmentAdmin({ assignmentId, unavailable, fillers }: { assignmentId: string; unavailable: boolean; fillers: { id: string; label: string }[] }) {
  const [rState, rAction, rPending] = useActionState(reassignAction, EMPTY_FORM_STATE);
  const [cState, cAction, cPending] = useActionState(cancelAssignmentAction, EMPTY_FORM_STATE);
  const reasonRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-end gap-4">
      {unavailable && (
        <form action={rAction} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="assignmentId" value={assignmentId} />
          <SelectField label="Give it to" name="filler" defaultValue="" error={rState.fieldErrors.filler}>
            <option value="">Choose…</option>
            {fillers.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </SelectField>
          <Button type="submit" size="sm" disabled={rPending}>Reassign</Button>
          <FormMessage state={rState} />
        </form>
      )}
      <form action={cAction} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="assignmentId" value={assignmentId} />
        <div className="space-y-1">
          <Label htmlFor={`cancel-${assignmentId}`}>Reason to cancel</Label>
          <Input id={`cancel-${assignmentId}`} ref={reasonRef} name="reason" maxLength={1000} aria-invalid={cState.fieldErrors.reason ? true : undefined} />
        </div>
        <Button type="submit" size="sm" variant="secondary" disabled={cPending}>Cancel</Button>
        {cState.message && <Alert tone={cState.done ? "success" : "danger"}>{cState.message}</Alert>}
      </form>
    </div>
  );
}
