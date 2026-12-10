"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { usePermissions } from "@/hooks/use-permissions";
import { requiredPermissionFor } from "./dashboard-routes";

/**
 * Sends a user who lacks the permission for the current dashboard path back to
 * `/dashboard`, using the same table as the sidebar. UX only: the API is the
 * boundary and refuses the data on its own.
 */
export function RoutePermissionGuard({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { can, isLoading } = usePermissions();
  const required = requiredPermissionFor(pathname);
  const allowed = required === "all" || can(required);

  useEffect(() => {
    if (!isLoading && !allowed) router.replace("/dashboard");
  }, [isLoading, allowed, router]);

  if (isLoading || !allowed) return null;

  return <>{children}</>;
}
