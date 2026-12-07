import { Paperclip } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { FieldDef } from "@/lib/forms/fields";
import type { EventView, FileView } from "@/lib/forms/internal";
import { ASSIGNMENT_LABELS, type AssignmentStatus, statusLabel, type SubmissionStatus } from "@/lib/forms/internal-rules";
import { formatRupees } from "@/lib/forms/voucher-rules";
import { formatDateTime, formatDay } from "@/lib/recruitment/labels";

// Display pieces for the internal forms screens (server components; plain values only).

const SUBMISSION_TONES: Record<SubmissionStatus, "neutral" | "accent" | "success" | "warning" | "danger"> = {
  DRAFT: "neutral", SUBMITTED: "accent", CHANGES_REQUESTED: "warning", REVIEWED: "success", CANCELLED: "danger",
  PENDING_APPROVAL: "accent", APPROVED: "success", REJECTED: "danger", PAID: "success",
};
// needsPayment false: a sign-off voucher, which waits for and gets a sign-off (step 3b).
export function SubmissionBadge({ status, needsPayment }: { status: SubmissionStatus; needsPayment?: boolean | null }) {
  return <Badge tone={SUBMISSION_TONES[status]}>{statusLabel(status, needsPayment !== false)}</Badge>;
}

const ASSIGNMENT_TONES: Record<AssignmentStatus, "neutral" | "accent" | "success" | "warning" | "danger"> = {
  OPEN: "accent", SUBMITTED: "success", CANCELLED: "neutral", FILLER_UNAVAILABLE: "warning",
};
export function AssignmentBadge({ status }: { status: AssignmentStatus }) {
  return <Badge tone={ASSIGNMENT_TONES[status]}>{ASSIGNMENT_LABELS[status]}</Badge>;
}

export function answerText(f: FieldDef, v: unknown): string | null {
  if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) return null;
  switch (f.type) {
    case "YES_NO":
      return v === true ? "Yes" : v === false ? "No" : String(v);
    case "DROPDOWN":
    case "RADIO":
      return f.options?.find((o) => o.key === v)?.label ?? String(v);
    case "CHECKBOXES":
      return Array.isArray(v) ? v.map((k) => f.options?.find((o) => o.key === k)?.label ?? String(k)).join(", ") : String(v);
    case "RATING":
      return `${String(v)} of ${f.config.scale ?? 5}`;
    case "AMOUNT":
      return typeof v === "string" ? formatRupees(v) : String(v);
    case "DATE":
      return typeof v === "string" ? formatDay(v) : String(v);
    default:
      return typeof v === "string" || typeof v === "number" ? String(v) : JSON.stringify(v);
  }
}

// The answers of one revision, question by question; files link to the download route.
export function AnswersView({ fields, answers, files }: { fields: FieldDef[]; answers: Record<string, unknown>; files: FileView[] }) {
  const fileName = new Map(files.map((f) => [f.id, f.name]));
  return (
    <dl className="space-y-4">
      {fields.map((f) => {
        if (f.type === "SECTION") {
          return <h3 key={f.key} className="border-b border-border pb-1 pt-2 text-sm font-semibold text-fg">{f.label}</h3>;
        }
        const v = answers[f.key];
        return (
          <div key={f.key}>
            <dt className="text-[13px] font-medium text-fg-muted">{f.label}</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-sm text-fg">
              {f.type === "FILE_UPLOAD" ? (
                Array.isArray(v) && v.length ? (
                  <ul className="space-y-1">
                    {(v as string[]).map((id) => (
                      <li key={id} className="flex items-center gap-2">
                        <Paperclip className="size-3.5 text-fg-muted" aria-hidden />
                        <a href={`/api/form-files/${id}`} className="hover:underline">{fileName.get(id) ?? "File"}</a>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-fg-subtle">No file</span>
                )
              ) : (
                answerText(f, v) ?? <span className="text-fg-subtle">No answer</span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

const EVENT_LABELS: Record<string, string> = {
  ASSIGNED: "Assigned", SUBMITTED: "Submitted", CHANGES_REQUESTED: "Changes requested", REVIEWED: "Reviewed", CANCELLED: "Cancelled",
  REASSIGNED: "Reassigned", FILLER_UNAVAILABLE: "Needs a new person",
  APPROVED: "Approved", REJECTED: "Rejected", PAID: "Paid", PAYMENT_CORRECTED: "Payment record corrected",
};
// signOff: the history of a sign-off voucher, where APPROVED reads "Signed off".
export function EventsList({ events, tz, signOff = false }: { events: EventView[]; tz: string; signOff?: boolean }) {
  if (events.length === 0) return <p className="text-[13px] text-fg-muted">Nothing yet.</p>;
  return (
    <ol className="space-y-3">
      {events.map((e) => (
        <li key={e.id} className="text-[13px]">
          <p className="text-fg">
            <span className="font-medium">{signOff && e.kind === "APPROVED" ? "Signed off" : (EVENT_LABELS[e.kind] ?? e.kind)}</span>
            {e.actor && <span className="text-fg-muted"> by {e.actor}</span>}
          </p>
          {e.note && <p className="mt-0.5 whitespace-pre-wrap text-fg-muted">“{e.note}”</p>}
          <p className="text-xs text-fg-subtle">{formatDateTime(e.at, tz)}</p>
        </li>
      ))}
    </ol>
  );
}
