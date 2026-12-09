import { FileQuestion } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { AnswersView, EventsList, SubmissionBadge } from "@/components/forms/internal-bits";
import { CancelFormButton } from "@/components/forms/internal-forms";
import { CorrectPaymentForm, PayVoucherForm, VoucherDecision } from "@/components/forms/voucher-forms";
import { NoAccess } from "@/components/recruitment/job-bits";
import { Alert } from "@/components/ui/alert";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { attendanceTimezone } from "@/lib/attendance/attendance";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { formatRupees, paymentLines } from "@/lib/forms/voucher-rules";
import { type VoucherDetail, voucherDetail } from "@/lib/forms/vouchers";
import { RecruitmentError } from "@/lib/recruitment/errors";
import { formatDateTime, formatDay } from "@/lib/recruitment/labels";

export const metadata: Metadata = { title: "Voucher · HRMS" };

export default function VoucherPage(props: PageProps<"/vouchers/[submissionId]">) {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <VoucherContent params={props.params} />
    </Suspense>
  );
}

async function VoucherContent({ params }: { params: Promise<{ submissionId: string }> }) {
  const { submissionId } = await params;
  const auth = await getCurrentAuth();
  if (!auth) redirect(`/login?next=${encodeURIComponent(`/vouchers/${submissionId}`)}&reason=expired`);
  // The same permissions voucherDetail asks for, checked here so the answer is "no access", not the error page.
  if (!(["voucher:approve", "voucher:pay", "form:review", "self:form"] as const).some((p) => auth.permissions.has(p))) {
    return (
      <div className="space-y-6">
        <PageHeader title="Voucher" />
        <NoAccess what="see vouchers" />
      </div>
    );
  }
  const db = getAuthRuntime().db;
  let v: VoucherDetail | null = null;
  try {
    v = await voucherDetail(db, auth, submissionId);
  } catch (error) {
    if (!(error instanceof RecruitmentError && error.code === "not_found")) throw error;
  }
  if (!v) {
    return (
      <div className="space-y-6">
        <PageHeader title="Voucher" />
        <Card><EmptyState icon={FileQuestion} title="Voucher not found" description="The link may be wrong, or it is not yours to see." /></Card>
      </div>
    );
  }
  const tz = await attendanceTimezone(db, auth);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
  const latest = v.revisions.at(-1);
  const current = v.payments[0];
  const canCancel = auth.permissions.has("form:review") && !v.ownForm && (v.status === "PENDING_APPROVAL" || (v.status === "APPROVED" && v.needsPayment));
  const signOff = !v.needsPayment;

  return (
    <div className="space-y-6">
      <PageHeader title={`${v.number ?? "Voucher"} · ${v.amount ? formatRupees(v.amount) : "—"}`}
        description={`${v.subjectLabel}${v.spentOn ? ` · ${signOff ? "" : "spent "}${formatDay(v.spentOn)}` : ""}${v.raisedBy ? ` · raised by ${v.raisedBy}` : ""}`}
        actions={<Link href="/vouchers" className="text-[13px] font-medium text-accent hover:underline">Back to Vouchers</Link>} />
      <div className="flex flex-wrap items-center gap-2"><SubmissionBadge status={v.status} needsPayment={v.needsPayment} /></div>
      {v.signedOff && (
        <Alert tone="success">Signed off{v.signedOff.by ? ` by ${v.signedOff.by}` : ""} on {formatDateTime(v.signedOff.at, tz)}.</Alert>
      )}
      {v.needsAnotherApprover && (
        <Alert tone="warning">Nobody else can {signOff ? "sign off" : "approve"} this voucher: the only approver is the person it is for. It waits until another approver exists, or they cancel it.</Alert>
      )}

      {v.canApprove && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>{signOff ? "Sign off" : "Decide"}</CardTitle>
              <CardDescription>
                {signOff ? `You are signing off revision ${v.currentRevision}: the answers shown below.`
                  : `You are deciding revision ${v.currentRevision}: the amount, date, description and receipt shown below.`}
              </CardDescription>
            </div>
          </CardHeader>
          <CardBody><VoucherDecision submissionId={v.id} revision={v.currentRevision} signOff={signOff} /></CardBody>
        </Card>
      )}
      {v.canPay && (
        <Card>
          <CardHeader><CardTitle>Record the payment</CardTitle></CardHeader>
          <CardBody><PayVoucherForm submissionId={v.id} revision={v.currentRevision} today={today} /></CardBody>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>{latest ? `${signOff ? "What was reported" : "What was claimed"} (revision ${latest.revision})` : "Not sent yet"}</CardTitle>
              {latest && <CardDescription>Sent {formatDateTime(latest.at, tz)}{latest.by ? ` by ${latest.by}` : ""}</CardDescription>}
            </div>
          </CardHeader>
          <CardBody>
            {latest ? <AnswersView fields={v.fields} answers={latest.answers} files={v.files} /> : <p className="text-[13px] text-fg-muted">The voucher is still a draft.</p>}
          </CardBody>
        </Card>
        <div className="space-y-6">
          {signOff ? (
            v.approvals.length > 0 && (
              <Card>
                <CardHeader><CardTitle>Sign-off</CardTitle></CardHeader>
                <CardBody className="text-[13px] text-fg-muted">
                  {v.approvals.map((a) => `Revision ${a.revision}${a.approver ? ` signed off by ${a.approver}` : ""} on ${formatDateTime(a.at, tz)}`).join("; ")}.
                </CardBody>
              </Card>
            )
          ) : (
          <Card>
            <CardHeader><CardTitle>Payment</CardTitle></CardHeader>
            <CardBody className="space-y-3 text-[13px]">
              {current ? (
                <>
                  <ul className="space-y-1">
                    {paymentLines(v.payments).map((line, i) => (
                      <li key={i} className={line.current ? "text-fg" : "text-fg-muted"}>
                        {line.text}{v.payments[i].by ? ` Recorded by ${v.payments[i].by}.` : ""}
                      </li>
                    ))}
                  </ul>
                  {auth.permissions.has("voucher:pay") && !v.ownForm && v.status === "PAID" && <CorrectPaymentForm submissionId={v.id} today={today} />}
                </>
              ) : (
                <p className="text-fg-muted">Not paid yet.</p>
              )}
              {v.approvals.length > 0 && (
                <p className="text-fg-muted">Approved: {v.approvals.map((a) => `revision ${a.revision}${a.approver ? ` by ${a.approver}` : ""}`).join(", ")}</p>
              )}
            </CardBody>
          </Card>
          )}
          <Card>
            <CardHeader><CardTitle>History</CardTitle></CardHeader>
            <CardBody className="space-y-4">
              <EventsList events={v.events} tz={tz} signOff={signOff} />
              {canCancel && <CancelFormButton submissionId={v.id} needReason />}
            </CardBody>
          </Card>
        </div>
      </div>
    </div>
  );
}
