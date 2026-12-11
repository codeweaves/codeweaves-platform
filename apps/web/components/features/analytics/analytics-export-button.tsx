"use client";

import { useCallback, useState } from "react";
import { Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useApiClient } from "@/lib/api-client";
import { exportToCsv, exportToJson } from "@/lib/export-utils";
import {
  useFetchAnalyticsExport,
  type AnalyticsParams,
  type AnalyticsSummaryResponse,
} from "@/hooks/use-analytics";

interface AnalyticsExportButtonProps {
  summaryData: AnalyticsSummaryResponse | undefined;
  /** The page's current filters; the export covers exactly these. */
  params: AnalyticsParams;
  orgName: string;
  disabled?: boolean;
}

export function AnalyticsExportButton({
  summaryData,
  params,
  orgName,
  disabled,
}: AnalyticsExportButtonProps) {
  const api = useApiClient();
  const fetchExportSections = useFetchAnalyticsExport();
  const [exporting, setExporting] = useState(false);

  const handleExport = useCallback(
    async (format: "csv" | "json") => {
      if (!summaryData) return;

      const { startDate, endDate } = params;
      const safeOrgName = orgName.replace(/[^a-zA-Z0-9-_]/g, "_");
      const filename = `analytics-${safeOrgName}-${startDate}-${endDate}.${format}`;

      setExporting(true);
      try {
        const sections = await fetchExportSections(params);
        const data = { summary: summaryData, ...sections };
        if (format === "csv") {
          exportToCsv(data, filename);
        } else {
          exportToJson(data, filename);
        }
      } catch {
        toast.error("Failed to export analytics. Please try again.");
        return;
      } finally {
        setExporting(false);
      }

      // Log export to audit trail (non-blocking)
      api
        .post("/analytics/export-log", {
          format,
          startDate,
          endDate,
        })
        .catch(() => {});
    },
    [summaryData, params, orgName, fetchExportSections, api],
  );

  const isDisabled = disabled || !summaryData || exporting;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={isDisabled}>
          <Download className="size-4" />
          Export
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => handleExport("csv")}>
          Export CSV
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => handleExport("json")}>
          Export JSON
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
