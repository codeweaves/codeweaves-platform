"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { useAgentEditor } from "../agent-editor-context";
import { FormSection } from "../form-section";
import { usePermissions } from "@/hooks/use-permissions";

export function GeneralSettings() {
  const { agent, formData, updateFormData, fieldErrors, clearFieldError } =
    useAgentEditor();
  const { can } = usePermissions();
  // Guards the organization mapping, which only cross-org callers can change.
  const isAdmin = can("Organization:ReadAll");
  const nameError = fieldErrors.name;

  return (
    <div className="space-y-6">
      <FormSection title="General" description="Basic details and ownership">
        <div className="space-y-4">
          <div className="grid grid-cols-3 items-start gap-4">
            <Label htmlFor="agentName" className="pt-2 text-sm font-medium">
              Agent Name
            </Label>
            <div className="col-span-2 space-y-1">
              <Input
                id="agentName"
                value={formData.name}
                onChange={(e) => {
                  clearFieldError("name");
                  updateFormData("name", e.target.value);
                }}
                placeholder="e.g., Customer Support Bot"
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? "agentName-error" : undefined}
                className={cn(
                  nameError &&
                    "border-destructive focus-visible:ring-destructive/30",
                )}
              />
              {nameError && (
                <p id="agentName-error" className="text-xs text-destructive">
                  {nameError}
                </p>
              )}
            </div>
          </div>

          {isAdmin && (
            <div className="grid grid-cols-3 items-center gap-4">
              <Label className="text-sm font-medium">Organization</Label>
              <Input
                value={agent.organization?.name ?? "-"}
                disabled
                className="col-span-2 bg-muted"
              />
            </div>
          )}
        </div>
      </FormSection>
    </div>
  );
}
