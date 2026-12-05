"use client";

import { Check, Copy } from "lucide-react";
import { useActionState, useId, useState } from "react";
import { cancelScreeningAction, type SendState, sendScreeningAction } from "@/app/(app)/recruitment/screening-actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/input";
import { LINK_DAYS } from "@/lib/forms/screening-rules";
import { EMPTY_FORM_STATE } from "@/lib/recruitment/form-state";

// Sending a screening form and cancelling a link (Form Builder step 4). The link comes back once, in the action's
// answer, and is shown here until the page is left: it is not stored anywhere it could be shown again.

const EMPTY_SEND: SendState = EMPTY_FORM_STATE;

// openIds: the links still waiting for the candidate. A link cancelled (or used) since it was created is no longer shown.
export function ScreeningSender({ applicationId, templates, openIds }: {
  applicationId: string; templates: { id: string; title: string }[]; openIds: string[];
}) {
  const [state, formAction, pending] = useActionState(sendScreeningAction, EMPTY_SEND);
  const [copied, setCopied] = useState(false);
  const formId = useId();
  const daysId = useId();
  const linkId = useId();
  if (templates.length === 0) {
    return <p className="text-[13px] text-fg-muted">No published screening form yet. Publish one under Forms to send it.</p>;
  }
  const copy = async () => {
    if (!state.link) return;
    try {
      await navigator.clipboard.writeText(state.link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="space-y-3">
      <form key={state.done ?? 0} action={formAction} className="flex flex-wrap items-end gap-3" onSubmit={() => setCopied(false)}>
        <input type="hidden" name="applicationId" value={applicationId} />
        <div className="min-w-48 flex-1 space-y-1.5">
          <Label htmlFor={formId}>Form</Label>
          <Select id={formId} name="templateId" defaultValue="" required aria-invalid={state.fieldErrors.templateId ? true : undefined}>
            <option value="">Choose a form…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>{t.title}</option>
            ))}
          </Select>
        </div>
        <div className="w-28 space-y-1.5">
          <Label htmlFor={daysId}>Valid for (days)</Label>
          <Input id={daysId} name="days" type="number" min={LINK_DAYS.min} max={LINK_DAYS.max} defaultValue={LINK_DAYS.default} required />
        </div>
        <Button type="submit" size="md" loading={pending}>Create link</Button>
      </form>
      {state.message && <Alert tone="danger">{state.message}</Alert>}
      {state.link && state.assignmentId && openIds.includes(state.assignmentId) && (
        <div className="space-y-1.5 rounded-[10px] border border-border bg-surface-muted p-3">
          <Label htmlFor={linkId}>Link for the candidate</Label>
          <div className="flex gap-2">
            <Input id={linkId} readOnly value={state.link} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
            <Button type="button" size="md" variant="secondary" onClick={copy}>
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-fg-muted">
            Copy it now and send it to the candidate yourself. It is shown only once: only a fingerprint of it is kept. Anyone
            holding the link can open this one form, so send it only to the candidate.
          </p>
        </div>
      )}
    </div>
  );
}

export function CancelLinkButton({ assignmentId }: { assignmentId: string }) {
  const [state, formAction, pending] = useActionState(cancelScreeningAction, EMPTY_FORM_STATE);
  return (
    <form action={formAction} className="flex items-center gap-2">
      <input type="hidden" name="assignmentId" value={assignmentId} />
      <Button type="submit" size="sm" variant="secondary" loading={pending}>Cancel link</Button>
      {state.message && <span className="text-xs font-medium text-danger">{state.message}</span>}
    </form>
  );
}
