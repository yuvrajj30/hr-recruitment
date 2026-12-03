"use client";

import { useActionState, useState } from "react";
import { correctPaymentAction, decideVoucherAction, payVoucherAction, raiseForAction } from "@/app/(app)/vouchers/actions";
import { FormMessage, SelectField, TextField } from "@/components/attendance/form-bits";
import { Button } from "@/components/ui/button";
import { Label, Textarea } from "@/components/ui/input";
import { EMPTY_FORM_STATE } from "@/lib/recruitment/form-state";

// The voucher screens' forms: plain forms posting to Server Actions; the server and the database decide.

export function VoucherDecision({ submissionId, revision, signOff = false }: { submissionId: string; revision: number; signOff?: boolean }) {
  const [state, action, pending] = useActionState(decideVoucherAction, EMPTY_FORM_STATE);
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="submissionId" value={submissionId} />
      <input type="hidden" name="revision" value={revision} />
      <div className="space-y-1">
        <Label htmlFor="voucher-note">Note for the person who raised it (needed to reject or ask for changes)</Label>
        <Textarea id="voucher-note" name="note" rows={3} maxLength={1000} defaultValue={state.values?.note} aria-invalid={state.fieldErrors.note ? true : undefined} />
        {state.fieldErrors.note && <p className="text-xs font-medium text-danger">{state.fieldErrors.note}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" name="decision" value="approve" disabled={pending}>{signOff ? "Sign off" : "Approve"}</Button>
        <Button type="submit" name="decision" value="changes" variant="secondary" disabled={pending}>Ask for changes</Button>
        <Button type="submit" name="decision" value="reject" variant="danger" disabled={pending}>Reject</Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function PayVoucherForm({ submissionId, revision, today }: { submissionId: string; revision: number; today: string }) {
  const [state, action, pending] = useActionState(payVoucherAction, EMPTY_FORM_STATE);
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="submissionId" value={submissionId} />
      <input type="hidden" name="revision" value={revision} />
      <TextField label="Paid on" name="paidOn" type="date" max={today} defaultValue={state.values?.paidOn ?? today} required error={state.fieldErrors.paidOn} />
      <TextField label="Payment reference" name="reference" maxLength={100} placeholder="UPI, cash or cheque number" defaultValue={state.values?.reference}
        required error={state.fieldErrors.reference} />
      <Button type="submit" disabled={pending}>Mark as paid</Button>
      <FormMessage state={state} />
    </form>
  );
}

export function CorrectPaymentForm({ submissionId, today }: { submissionId: string; today: string }) {
  const [state, action, pending] = useActionState(correctPaymentAction, EMPTY_FORM_STATE);
  const [open, setOpen] = useState(false);
  if (!open) {
    return <Button type="button" variant="ghost" onClick={() => setOpen(true)}>Correct the payment record</Button>;
  }
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="submissionId" value={submissionId} />
      <div className="flex flex-wrap items-end gap-3">
        <TextField label="Paid on" name="paidOn" type="date" max={today} defaultValue={state.values?.paidOn ?? today} required />
        <TextField label="Payment reference" name="reference" maxLength={100} defaultValue={state.values?.reference} required />
      </div>
      <TextField label="What was wrong" name="note" maxLength={1000} defaultValue={state.values?.note} required error={state.fieldErrors.note} />
      <p className="text-xs text-fg-muted">The earlier record is kept; this one is added after it.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>Save the correction</Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Keep it</Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function RaiseForForm({ templates, employees, outlets }: {
  templates: { id: string; title: string }[]; employees: { id: string; label: string; outletId: string | null }[]; outlets: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(raiseForAction, EMPTY_FORM_STATE);
  const [employee, setEmployee] = useState(state.values?.employee ?? "");
  const home = employees.find((e) => e.id === employee)?.outletId ?? "";
  return (
    <form action={action} className="space-y-4">
      <SelectField label="Voucher form" name="templateId" defaultValue={state.values?.templateId ?? templates[0]?.id ?? ""} required>
        {templates.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
      </SelectField>
      <SelectField label="Employee (without a login)" name="employee" value={employee} onChange={(e) => setEmployee(e.target.value)} required
        error={state.fieldErrors.employee} hint="Employees with a login raise their own vouchers.">
        <option value="">Choose…</option>
        {employees.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
      </SelectField>
      <SelectField key={home} label="Outlet" name="outlet" defaultValue={state.values?.outlet ?? home} required error={state.fieldErrors.outlet}>
        <option value="">Choose…</option>
        {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </SelectField>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>Continue</Button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}
