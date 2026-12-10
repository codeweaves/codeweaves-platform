import { AuthGuard } from "@/components/features/auth/auth-guard";
import { DashboardShell } from "@/components/layout/dashboard-shell";
import { RoutePermissionGuard } from "@/components/layout/route-permission-guard";

export default function ProtectedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <AuthGuard>
      <DashboardShell>
        <RoutePermissionGuard>{children}</RoutePermissionGuard>
      </DashboardShell>
    </AuthGuard>
  );
}
