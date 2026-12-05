import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { type FormPurpose, isRecruitmentPurpose, PURPOSE_LABELS } from "@/lib/forms/fields";
import type { TemplateStatus } from "@/lib/forms/templates";

// Small display pieces for the Form Builder screens (server components; plain values only).

export function FormsNav({ active, canManage }: { active?: "list" | "archived" | "new"; canManage: boolean }) {
  const items = [
    { key: "list", href: "/forms", label: "Forms" },
    { key: "archived", href: "/forms?show=archived", label: "Archived" },
    ...(canManage ? [{ key: "new", href: "/forms/new", label: "New form" }] : []),
  ];
  return (
    <nav aria-label="Forms" className="flex flex-wrap gap-2 text-[13px]">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={i.key === active ? "page" : undefined}
          className={`rounded-md border px-3 py-1.5 font-medium ${i.key === active ? "border-accent bg-accent-soft text-accent-fg" : "border-border-strong text-fg hover:bg-surface-muted"}`}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

const STATUS: Record<TemplateStatus, { label: string; tone: "neutral" | "success" | "warning" }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  PUBLISHED: { label: "Published", tone: "success" },
  ARCHIVED: { label: "Archived", tone: "warning" },
};

export function StatusBadge({ status }: { status: TemplateStatus }) {
  return <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>;
}

export function PurposeBadge({ purpose }: { purpose: FormPurpose }) {
  return <Badge tone="accent">{isRecruitmentPurpose(purpose) ? `Candidate · ${PURPOSE_LABELS[purpose]}` : PURPOSE_LABELS[purpose]}</Badge>;
}

// "v2" or "v2 · unpublished changes" or "Not published yet".
export function VersionLabel({ current, changes }: { current: number | null; changes: boolean }) {
  if (current === null) return <span className="text-fg-muted">Not published yet</span>;
  return (
    <span>
      v{current}
      {changes && <span className="ml-1.5 text-xs font-medium text-warning">· unpublished changes</span>}
    </span>
  );
}
