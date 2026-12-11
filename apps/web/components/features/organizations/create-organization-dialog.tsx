"use client";

import { useState, useMemo } from "react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCreateOrganization } from "@/hooks/use-organizations";
import { ApiError } from "@/lib/api-client";
import { ORG_NAME_MAX, ORG_NAME_MIN } from "./organization-name-limits";

function generateSlugPreview(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/[\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function CreateOrganizationDialog() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const createOrganization = useCreateOrganization();

  const slugPreview = useMemo(() => generateSlugPreview(name), [name]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (name.trim().length < ORG_NAME_MIN) {
      setError(`Name must be at least ${ORG_NAME_MIN} characters`);
      return;
    }

    try {
      await createOrganization.mutateAsync({ name: name.trim() });
      toast.success("Organization created successfully");
      setOpen(false);
      setName("");
    } catch (err) {
      // A 409 carries "An organization with this name already exists."
      setError(
        err instanceof ApiError
          ? (err.fieldErrors[0]?.message ?? err.message)
          : "Failed to create organization",
      );
    }
  };

  const handleOpenChange = (isOpen: boolean) => {
    setOpen(isOpen);
    if (!isOpen) {
      setName("");
      setError("");
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          className="rounded-full bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 hover:text-white"
        >
          Create New Organization
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-[425px]">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Create Organization</DialogTitle>
            <DialogDescription>
              Add a new organization to the platform.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="org-name">Name</Label>
              <Input
                id="org-name"
                placeholder="e.g. Acme Corp"
                value={name}
                onChange={(e) => {
                  setName(e.target.value.trimStart());
                  setError("");
                }}
                maxLength={ORG_NAME_MAX}
                disabled={createOrganization.isPending}
                aria-invalid={error ? true : undefined}
                aria-describedby={
                  error ? "org-name-error org-name-count" : "org-name-count"
                }
                autoFocus
              />
              <div className="flex items-start justify-between gap-2">
                {error ? (
                  <p id="org-name-error" className="text-sm text-destructive">
                    {error}
                  </p>
                ) : (
                  <span />
                )}
                <p
                  id="org-name-count"
                  className="shrink-0 text-xs text-muted-foreground tabular-nums"
                >
                  {name.length}/{ORG_NAME_MAX}
                </p>
              </div>
            </div>
            {slugPreview && (
              <div className="grid gap-2">
                <Label className="text-muted-foreground">Slug preview</Label>
                <p className="text-sm font-mono text-muted-foreground bg-muted px-3 py-2 rounded-md truncate">
                  {slugPreview}
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={createOrganization.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                createOrganization.isPending ||
                name.trim().length < ORG_NAME_MIN
              }
            >
              {createOrganization.isPending ? "Creating..." : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
