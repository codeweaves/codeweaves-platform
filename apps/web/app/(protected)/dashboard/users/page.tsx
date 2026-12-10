"use client";

import { useEffect } from "react";
import { usePageHeader } from "@/components/layout/page-header";
import { UsersDataTable } from "@/components/features/users/users-data-table";

/**
 * Manage Users. Access is gated by the dashboard route guard; `GET /users`
 * also requires `User:ReadAll` server-side.
 */
export default function UsersPage() {
  const { setTitle } = usePageHeader();

  useEffect(() => {
    setTitle("Users");
    return () => setTitle("");
  }, [setTitle]);

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        Everyone with an account. Open a person to see and change what they can
        do.
      </p>
      <UsersDataTable />
    </div>
  );
}
