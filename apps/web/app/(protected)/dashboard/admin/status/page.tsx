"use client";

import { SystemStatusView } from "@/components/features/ops-console/system-status-view";
import { useOpsPageTitle } from "@/components/features/ops-console/ops-shared";

export default function SystemStatusPage() {
  useOpsPageTitle("System status");
  return <SystemStatusView />;
}
