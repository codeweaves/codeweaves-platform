"use client";

import { useEffect } from "react";
import { usePermissions } from "@/hooks/use-permissions";
import { usePageHeader } from "@/components/layout/page-header";
import { OrganizationsDataTable } from "@/components/features/organizations/organizations-data-table";
import { CreateOrganizationDialog } from "@/components/features/organizations/create-organization-dialog";

export default function OrganizationsPage() {
  const { can } = usePermissions();
  const { setTitle, setActions } = usePageHeader();

  const isSuperAdmin = can("Organization:Create");

  useEffect(() => {
    setTitle("Organizations");
    return () => setTitle("");
  }, [setTitle]);

  useEffect(() => {
    if (isSuperAdmin) {
      setActions(<CreateOrganizationDialog />);
    }
    return () => setActions(null);
  }, [isSuperAdmin, setActions]);

  return (
    <div className="space-y-6">
      <OrganizationsDataTable
        emptyAction={isSuperAdmin ? <CreateOrganizationDialog /> : undefined}
      />
    </div>
  );
}
