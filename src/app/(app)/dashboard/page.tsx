import { Building2, UserRound } from "lucide-react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Suspense } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { isRoleKey, ROLE_LABELS } from "@/lib/auth/roles";
import { getAuthRuntime } from "@/lib/auth/runtime";
import { getCurrentAuth } from "@/lib/auth/server-session";
import { staleVoucherCount } from "@/lib/forms/vouchers";
import { EmployeeHome } from "@/components/dashboard/employee-home";
import { WelcomeBanner } from "@/components/dashboard/welcome-banner";
import { NAV_ICONS } from "@/components/shell/nav-icons";
import { focusRing } from "@/components/ui/focus";
import { buildNavigation } from "@/lib/navigation";
import { cn } from "@/lib/ui/cn";

export const metadata: Metadata = { title: "Dashboard" };

// Any of these means the person works on HR or administration, not only on themselves.
const HR_AREAS = ["job:read", "application:read", "user:read", "employee:read", "attendance:read", "leave:read", "report:read"] as const;

export default function DashboardPage() {
  return (
    <Suspense fallback={<DashboardSkeleton />}>
      <DashboardContent />
    </Suspense>
  );
}

// Only real information is shown here: the areas this person may open (the same list as the sidebar) and their account.
async function DashboardContent() {
  const auth = await getCurrentAuth();
  if (!auth) redirect("/login?next=%2Fdashboard&reason=expired");
  const firstName = auth.user.name.trim().split(/\s+/)[0] || auth.user.name;

  // Signed in with no organisation: only possible for someone holding an open invitation (they may sign in to accept
  // it; migration 20261206020000_sign_in_with_open_invitation). Nothing of any company can be shown to them yet.
  if (!auth.organization) {
    return (
      <div className="space-y-6">
        <PageHeader title={`Welcome, ${firstName}`} description="You are not in an organisation yet." />
        <Card>
          <EmptyState
            icon={Building2}
            title="Open your invitation link to join"
            description="You have been invited to an organisation. Open the invitation link you were given and choose Join. If you no longer have the link, ask the person who invited you for a new one."
          />
        </Card>
      </div>
    );
  }

  // Someone without any HR or administrative permission (an Employee) gets the self-service home.
  // Deciding by permissions, not by role name, keeps this right if a role's permissions ever change.
  const isStaffAdmin = HR_AREAS.some((p) => auth.permissions.has(p));
  if (!isStaffAdmin) {
    const role = auth.roleKeys.find(isRoleKey);
    return <EmployeeHome firstName={firstName} organizationName={auth.organization.name} orgSlug={auth.organization.slug} roleLabel={role ? ROLE_LABELS[role] : "Employee"} />;
  }

  // The Super Admin (org:update) is warned of vouchers nobody else can approve (design 6.4).
  const stuck = auth.permissions.has("org:update") ? await staleVoucherCount(getAuthRuntime().db, auth) : 0;

  const areas = buildNavigation(auth.permissions).filter((item) => item.key !== "dashboard");

  return (
    <div className="space-y-6">
      <WelcomeBanner firstName={firstName} description={`Your workspace at ${auth.organization.name}.`} orgSlug={auth.organization.slug} />
      {stuck > 0 && (
        <Alert tone="warning">
          {stuck} voucher{stuck === 1 ? " is" : "s are"} waiting because nobody else can approve {stuck === 1 ? "it" : "them"}.{" "}
          <Link href="/vouchers" className="font-medium underline">Open Vouchers</Link>
        </Alert>
      )}

      <nav aria-label="Your areas">
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {areas.map((item) => {
            const Icon = NAV_ICONS[item.key];
            return (
              <li key={item.key}>
                <Link
                  href={item.href}
                  className={cn("flex h-full items-center gap-3 rounded-[10px] border border-border bg-surface p-3 text-sm font-medium text-fg transition-colors hover:border-accent sm:p-4", focusRing)}
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft">
                    <Icon className="size-[18px] text-accent-fg" aria-hidden />
                  </span>
                  <span className="min-w-0">{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Your account</CardTitle>
              <CardDescription>The details you sign in with.</CardDescription>
            </div>
            <UserRound className="size-5 text-fg-subtle" aria-hidden />
          </CardHeader>
          <CardBody>
            <dl className="grid gap-3 text-[13px]">
              <Row label="Name">{auth.user.name}</Row>
              <Row label="Email">{auth.user.email}</Row>
            </dl>
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>Organisation</CardTitle>
              <CardDescription>Your access in this organisation.</CardDescription>
            </div>
            <Building2 className="size-5 text-fg-subtle" aria-hidden />
          </CardHeader>
          <CardBody>
            <dl className="grid gap-3 text-[13px]">
              <Row label="Organisation">{auth.organization?.name ?? "None"}</Row>
              <Row label="Roles">
                {auth.roleKeys.length > 0 ? (
                  <span className="flex flex-wrap gap-1.5">
                    {auth.roleKeys.map((role) => (
                      <Badge key={role} tone="accent">
                        {roleLabel(role)}
                      </Badge>
                    ))}
                  </span>
                ) : (
                  <span className="text-fg-muted">No roles assigned</span>
                )}
              </Row>
            </dl>
          </CardBody>
        </Card>
      </div>

    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] items-baseline gap-3">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 font-medium break-words text-fg">{children}</dd>
    </div>
  );
}

// Display names come from the one role definition (src/lib/auth/roles.ts).
const roleLabel = (key: string) => (isRoleKey(key) ? ROLE_LABELS[key] : key);

function DashboardSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading dashboard">
      <div className="space-y-2">
        <Skeleton className="h-28 rounded-xl sm:h-32" />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
      <Skeleton className="h-44" />
    </div>
  );
}
