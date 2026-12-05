import { Paperclip } from "lucide-react";
import { answerText } from "@/components/forms/internal-bits";
import { CancelLinkButton, ScreeningSender } from "@/components/recruitment/screening-controls";
import { Badge } from "@/components/ui/badge";
import type { ScreeningItem } from "@/lib/forms/screening";
import type { LinkState } from "@/lib/forms/screening-rules";
import { formatDateTime } from "@/lib/recruitment/labels";

// The screening forms of one application (Form Builder step 4): send a form, the links sent so far with their state,
// and the answers of submitted ones. Files are candidate documents, downloaded through the permission-checked route.

const STATE: Record<LinkState, { label: string; tone: "accent" | "success" | "neutral" | "warning" }> = {
  open: { label: "Waiting for the candidate", tone: "accent" },
  submitted: { label: "Answered", tone: "success" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "warning" },
};

function Answers({ item, canReadDocuments }: { item: ScreeningItem; canReadDocuments: boolean }) {
  const rows = item.answers ?? [];
  return (
    <dl className="mt-3 space-y-3 border-t border-border pt-3">
      {item.fields.map((f) => {
        if (f.type === "SECTION") return <h4 key={f.key} className="pt-1 text-[13px] font-semibold text-fg">{f.label}</h4>;
        const mine = rows.filter((r) => r.key === f.key);
        return (
          <div key={f.key}>
            <dt className="text-xs font-medium text-fg-muted">{f.label}</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-[13px] text-fg">
              {f.type === "FILE_UPLOAD" ? (
                mine.some((r) => r.documentId) ? (
                  <ul className="space-y-1">
                    {mine.filter((r) => r.documentId).map((r, i) => (
                      <li key={r.documentId} className="flex items-center gap-2">
                        <Paperclip className="size-3.5 text-fg-muted" aria-hidden />
                        {canReadDocuments ? (
                          <a href={`/api/documents/${r.documentId}`} download className="font-medium text-accent-fg hover:underline">File {i + 1}</a>
                        ) : (
                          <span>File {i + 1} (your role does not include candidate documents)</span>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-fg-subtle">No file</span>
                )
              ) : (
                answerText(f, mine[0]?.value) ?? <span className="text-fg-subtle">No answer</span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function ScreeningPanel({ applicationId, items, templates, canSend, canReadDocuments, timezone }: {
  applicationId: string; items: ScreeningItem[]; templates: { id: string; title: string }[] | null; canSend: boolean;
  canReadDocuments: boolean; timezone: string;
}) {
  return (
    <div className="space-y-4">
      {canSend && templates && <ScreeningSender applicationId={applicationId} templates={templates} openIds={items.filter((i) => i.state === "open").map((i) => i.assignmentId)} />}
      {items.length === 0 ? (
        <p className="text-[13px] text-fg-muted">No screening form has been sent for this application.</p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((item) => (
            <li key={item.assignmentId} className="py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span className="min-w-0 text-[13px]">
                  <span className="font-medium text-fg">{item.title}</span>
                  <span className="text-fg-muted"> · version {item.version}</span>
                  <span className="block text-xs text-fg-muted">
                    Sent {formatDateTime(item.sentAt, timezone)}
                    {item.state === "open" && ` · valid until ${formatDateTime(item.expiresAt, timezone)}`}
                    {item.state === "submitted" && item.submittedAt && ` · answered ${formatDateTime(item.submittedAt, timezone)}`}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  <Badge tone={STATE[item.state].tone}>{STATE[item.state].label}</Badge>
                  {canSend && item.state === "open" && <CancelLinkButton assignmentId={item.assignmentId} />}
                </span>
              </div>
              {item.answers && <Answers item={item} canReadDocuments={canReadDocuments} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
