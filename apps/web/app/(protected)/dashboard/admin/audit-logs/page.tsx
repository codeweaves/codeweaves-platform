"use client";

import { AuditLogsTable } from "@/components/features/ops-console/audit-logs-table";
import { useOpsPageTitle } from "@/components/features/ops-console/ops-shared";

export default function AuditLogsPage() {
  useOpsPageTitle("Audit log");
  return <AuditLogsTable />;
}
