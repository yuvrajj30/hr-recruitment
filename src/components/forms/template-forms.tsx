"use client";

import { useActionState, useState } from "react";
import {
  archiveAction, createTemplateAction, deleteAction, publishAction, restoreAction, updateTemplateAction,
} from "@/app/(app)/forms/actions";
import { FormMessage, SelectField, TextField } from "@/components/attendance/form-bits";
import { Button } from "@/components/ui/button";
import { Label, Textarea } from "@/components/ui/input";
import {
  CANDIDATE_PURPOSES, type FormFamily, type FormPurpose, FORM_LIMITS, INTERNAL_PURPOSES, isVoucherReview, PURPOSE_LABELS, REVIEW_LABELS, REVIEWS,
  type Review, STARTER_LABELS, STARTERS, type Starter, SUBJECT_LABELS, SUBJECTS, type Subject,
} from "@/lib/forms/fields";
import { EMPTY_FORM_STATE, type FormState } from "@/lib/recruitment/form-state";

// The template forms: plain forms posting to Server Actions; the server and the database decide. Props are plain values.

export type DetailValues = {
  title: string; description: string; family: FormFamily; purpose: FormPurpose; starter: Starter | null; subject: Subject | null; review: Review | null;
};

export function TemplateDetailsForm({ templateId, initial }: { templateId?: string; initial: DetailValues }) {
  const [state, action, pending] = useActionState(templateId ? updateTemplateAction : createTemplateAction, EMPTY_FORM_STATE);
  const v = (k: keyof DetailValues): string => state.values?.[k] ?? initial[k] ?? "";
  // Who fills it in: staff (internal family), a candidate (screening) or an interviewer (evaluation, step 5).
  type Filler = "INTERNAL" | "CANDIDATE" | "INTERVIEWER";
  const [filler, setFiller] = useState<Filler>(initial.family === "INTERNAL" ? "INTERNAL" : initial.purpose === "INTERVIEW_EVALUATION" ? "INTERVIEWER" : "CANDIDATE");
  const [purpose, setPurpose] = useState<FormPurpose>(initial.purpose);
  const family: FormFamily = filler === "INTERNAL" ? "INTERNAL" : "RECRUITMENT";
  const voucher = purpose === "VOUCHER";
  const candidate = family === "RECRUITMENT";
  const purposes: readonly FormPurpose[] = filler === "INTERNAL" ? INTERNAL_PURPOSES : filler === "CANDIDATE" ? CANDIDATE_PURPOSES : ["INTERVIEW_EVALUATION"];
  const firstPurpose: Record<Filler, FormPurpose> = { INTERNAL: "OUTLET_AUDIT", CANDIDATE: "HR_SCREENING", INTERVIEWER: "INTERVIEW_EVALUATION" };
  const e = state.fieldErrors;
  return (
    <form action={action} className="space-y-4">
      {templateId && <input type="hidden" name="templateId" value={templateId} />}
      <TextField label="Title" name="title" defaultValue={v("title")} maxLength={FORM_LIMITS.titleMax} required error={e.title} />
      <div className="space-y-1">
        <Label htmlFor="f-description">Description (optional)</Label>
        <Textarea id="f-description" name="description" defaultValue={v("description")} maxLength={FORM_LIMITS.descriptionMax} rows={2} />
        {e.description && <p className="text-xs font-medium text-danger">{e.description}</p>}
      </div>
      <input type="hidden" name="family" value={family} />
      {!templateId && (
        <SelectField label="Who fills it in?" name="filler" value={filler}
          onChange={(ev) => { const f = ev.target.value as Filler; setFiller(f); setPurpose(firstPurpose[f]); }}>
          <option value="INTERNAL">Staff (audits, checks, vouchers, general forms)</option>
          <option value="CANDIDATE">A candidate, through a private link</option>
          <option value="INTERVIEWER">The interviewers, with their interview feedback</option>
        </SelectField>
      )}
      {templateId ? (
        <>
          <input type="hidden" name="purpose" value={purpose} />
          <p className="text-[13px] text-fg-muted">
            Kind: <span className="font-medium text-fg">{PURPOSE_LABELS[purpose]}</span> (fixed once the form is created)
          </p>
        </>
      ) : (
        <SelectField label="What is it for?" name="purpose" value={purpose} onChange={(ev) => setPurpose(ev.target.value as FormPurpose)} error={e.purpose}>
          {purposes.map((p) => (
            <option key={p} value={p}>
              {PURPOSE_LABELS[p]}
            </option>
          ))}
        </SelectField>
      )}
      {candidate ? (
        filler === "INTERVIEWER" ? (
          <p className="text-[13px] text-fg-muted">
            HR attaches this form to an interview. Each interviewer fills it in with their feedback and submits both together.
            Evaluation forms can&apos;t ask about date of birth, identity numbers or health, and can&apos;t have file uploads,
            résumé uploads or amounts.
          </p>
        ) : (
          <p className="text-[13px] text-fg-muted">
            HR sends this form to a candidate from their application. Candidate forms can&apos;t ask about date of birth, identity
            numbers or health, and can&apos;t have ratings, amounts or résumé uploads.
          </p>
        )
      ) : (
      <div className="grid gap-4 sm:grid-cols-3">
        {voucher ? (
          <>
            <input type="hidden" name="starter" value="STAFF_STARTS" />
            <SelectField key="needsPayment" label="Needs payment" name="needsPayment" error={e.review}
              defaultValue={state.values?.needsPayment ?? (initial.review === "SIGN_OFF" ? "no" : "yes")}>
              <option value="yes">Yes: approved, then paid</option>
              <option value="no">No: only signed off</option>
            </SelectField>
            <p className="self-end text-[13px] text-fg-muted">
              Vouchers are always started by staff themselves and are approved or signed off by someone else.
            </p>
          </>
        ) : (
          <>
            <SelectField label="Who starts it?" name="starter" defaultValue={v("starter")} error={e.starter}>
              {STARTERS.map((s) => (
                <option key={s} value={s}>
                  {STARTER_LABELS[s]}
                </option>
              ))}
            </SelectField>
            <SelectField key="review" label="Review" name="review" defaultValue={isVoucherReview(v("review") as Review) ? "HR_REVIEW" : v("review")} error={e.review}>
              {REVIEWS.filter((r) => !isVoucherReview(r)).map((r) => (
                <option key={r} value={r}>
                  {REVIEW_LABELS[r]}
                </option>
              ))}
            </SelectField>
          </>
        )}
        <SelectField label="What is it about?" name="subject" defaultValue={v("subject")} error={e.subject}>
          {SUBJECTS.map((s) => (
            <option key={s} value={s}>
              {SUBJECT_LABELS[s]}
            </option>
          ))}
        </SelectField>
      </div>
      )}
      <FormMessage state={state} />
      <Button type="submit" disabled={pending}>
        {templateId ? "Save details" : "Create form"}
      </Button>
    </form>
  );
}

function OneButton({ templateId, action, label, variant = "secondary", confirm }: {
  templateId: string; action: (prev: FormState, fd: FormData) => Promise<FormState>; label: string; variant?: "primary" | "secondary" | "danger";
  confirm?: string;
}) {
  const [state, run, pending] = useActionState(action, EMPTY_FORM_STATE);
  const [asking, setAsking] = useState(false);
  return (
    <form action={run} className="space-y-2">
      <input type="hidden" name="templateId" value={templateId} />
      {confirm && !asking ? (
        <Button type="button" variant={variant === "danger" ? "secondary" : variant} onClick={() => setAsking(true)}>
          {label}
        </Button>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {confirm && <span className="text-[13px] text-fg">{confirm}</span>}
          <Button type="submit" variant={variant} disabled={pending}>
            {confirm ? `Yes, ${label.toLowerCase()}` : label}
          </Button>
          {confirm && (
            <Button type="button" variant="ghost" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          )}
        </div>
      )}
      <FormMessage state={state} />
    </form>
  );
}

// Publish / archive / restore / delete, each shown only when its step is possible.
export function TemplateActions({ templateId, status, published, changes }: { templateId: string; status: "DRAFT" | "PUBLISHED" | "ARCHIVED"; published: boolean; changes: boolean }) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      {status !== "ARCHIVED" && (!published || changes) && (
        <OneButton templateId={templateId} action={publishAction} label={published ? "Publish changes" : "Publish"} variant="primary"
          confirm={published ? "People will get the new version from now on. Continue?" : undefined} />
      )}
      {status !== "ARCHIVED" && <OneButton templateId={templateId} action={archiveAction} label="Archive" confirm="Nothing new can start on an archived form." />}
      {status === "ARCHIVED" && <OneButton templateId={templateId} action={restoreAction} label="Restore" />}
      {!published && <OneButton templateId={templateId} action={deleteAction} label="Delete" variant="danger" confirm="This deletes the form and its fields." />}
    </div>
  );
}
