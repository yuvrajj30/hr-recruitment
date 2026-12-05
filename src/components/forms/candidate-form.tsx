"use client";

import { CheckCircle2, Paperclip, Trash2 } from "lucide-react";
import { useActionState, useState, useTransition } from "react";
import { submitAction, unstageAction, uploadAction } from "@/app/f/[token]/actions";
import { Answer } from "@/components/forms/form-renderer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import type { FieldDef } from "@/lib/forms/fields";
import { EMPTY_FORM_STATE } from "@/lib/recruitment/form-state";

// The candidate's screening form. Files go up one per request as soon as they are chosen; their ids become the
// question's answer. Nothing is trusted from here: the server and the database check everything again.

type Answers = Record<string, unknown>;
type Staged = { id: string; fieldKey: string; name: string };
const ACCEPT: Record<string, string> = { photo: "image/jpeg,image/png,image/webp,image/heic,.heic", pdf: "application/pdf" };

export function CandidateForm({ token, fields, staged, formToken, trapField }: {
  token: string; fields: FieldDef[]; staged: Staged[]; formToken: string; trapField: string;
}) {
  const [answers, setAnswers] = useState<Answers>(() => {
    const a: Answers = {};
    for (const s of staged) a[s.fieldKey] = [...((a[s.fieldKey] as string[] | undefined) ?? []), s.id];
    return a;
  });
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(staged.map((s) => [s.id, s.name])));
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [state, action, submitting] = useActionState(submitAction.bind(null, token), EMPTY_FORM_STATE);
  const [uploading, startUpload] = useTransition();
  const set = (key: string, value: unknown) => setAnswers((a) => ({ ...a, [key]: value }));

  if (state.done) {
    return (
      <div className="px-6 py-8 text-center">
        <CheckCircle2 className="mx-auto size-8 text-success" aria-hidden />
        <h2 className="mt-3 text-lg font-semibold text-fg">Thank you. Your answers were sent.</h2>
        <p className="mt-1 text-sm text-fg-muted">You can close this page. The link works only once.</p>
      </div>
    );
  }

  const upload = (key: string, input: HTMLInputElement) => {
    const file = input.files?.[0];
    if (!file) return;
    const data = new FormData();
    data.set("fieldKey", key);
    data.set("file", file);
    startUpload(async () => {
      const r = await uploadAction(token, data);
      input.value = "";
      if (!r.ok) return setFileErrors((e) => ({ ...e, [key]: r.message }));
      setFileErrors((e) => ({ ...e, [key]: "" }));
      setNames((n) => ({ ...n, [r.fileId]: r.name }));
      setAnswers((a) => ({ ...a, [key]: [...(Array.isArray(a[key]) ? (a[key] as string[]) : []), r.fileId] }));
    });
  };
  const remove = (key: string, id: string) => {
    startUpload(async () => {
      const r = await unstageAction(token, id);
      // Taken off the answer either way: a file the server no longer has (cleared after 24 hours) must still be
      // removable here, and a staged file left out of the answers is deleted when the form is sent.
      setFileErrors((e) => ({ ...e, [key]: r.ok || /not found/i.test(r.message ?? "") ? "" : (r.message ?? "") }));
      setAnswers((a) => ({ ...a, [key]: (Array.isArray(a[key]) ? (a[key] as string[]) : []).filter((x) => x !== id) }));
    });
  };
  const errors = state.fieldErrors;

  return (
    <form action={action} className="space-y-5">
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
        const kinds = f.config.kinds ?? ["photo", "pdf"];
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
                    {chosen.map((fid) => (
                      <li key={fid} className="flex items-center gap-2">
                        <Paperclip className="size-3.5 text-fg-muted" aria-hidden />
                        <span className="truncate text-fg">{names[fid] ?? "File"}</span>
                        <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${names[fid] ?? "file"}`} disabled={uploading} onClick={() => remove(f.key, fid)}>
                          <Trash2 aria-hidden />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {chosen.length < max && (
                  <Input id={id} type="file" className="h-auto py-1.5" disabled={uploading} aria-invalid={err ? true : undefined}
                    accept={kinds.map((k) => ACCEPT[k]).join(",")} onChange={(e) => upload(f.key, e.currentTarget)} />
                )}
                <p className="text-xs text-fg-muted">
                  {kinds.length === 1 ? (kinds[0] === "photo" ? "Photo" : "PDF") : "Photo or PDF"}, up to {max} file{max === 1 ? "" : "s"}, 5 MB each.
                  {uploading ? " Uploading…" : ""}
                </p>
              </div>
            ) : (
              <Answer field={f} id={id} value={answers[f.key]} onChange={(v) => set(f.key, v)} invalid={Boolean(err)} />
            )}
            {err && <p className="text-xs font-medium text-danger">{err}</p>}
          </div>
        );
      })}
      <input type="hidden" name="answers" value={JSON.stringify(answers)} />
      <input type="hidden" name="formToken" value={formToken} />
      <div aria-hidden className="absolute -left-[9999px] size-px overflow-hidden">
        <label>
          Leave this empty
          <input type="text" name={trapField} tabIndex={-1} autoComplete="off" defaultValue="" />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
        <Button type="submit" disabled={submitting || uploading}>
          {submitting ? "Sending…" : "Send answers"}
        </Button>
        {state.message && <Alert tone="danger">{state.message}</Alert>}
      </div>
    </form>
  );
}
