"use client";

import { EventLogsTable } from "@/components/features/ops-console/event-logs-table";
import { useOpsPageTitle } from "@/components/features/ops-console/ops-shared";

export default function EventLogsPage() {
  useOpsPageTitle("Event log");
  return <EventLogsTable />;
}
