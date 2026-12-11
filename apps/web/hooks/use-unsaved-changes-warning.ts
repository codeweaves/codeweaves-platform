"use client";

import { useEffect, useRef } from "react";
import { useUnsavedChangesGuard } from "@/components/layout/unsaved-changes-guard";

/**
 * Warns users about unsaved changes on browser tab close/refresh (beforeunload),
 * browser back/forward navigation (popstate), and in-app links and navigation
 * buttons (through the dashboard's UnsavedChangesGuardProvider).
 */
export function useUnsavedChangesWarning(isDirty: boolean) {
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const historyPushedRef = useRef(false);
  const guard = useUnsavedChangesGuard();

  useEffect(() => {
    guard?.setDirty(isDirty);
  }, [guard, isDirty]);

  useEffect(() => () => guard?.setDirty(false), [guard]);

  // Browser tab close / refresh
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirtyRef.current) {
        e.preventDefault();
      }
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, []);

  // Back / forward navigation — only push sentinel state when dirty
  useEffect(() => {
    if (isDirty && !historyPushedRef.current) {
      window.history.pushState(
        { unsavedGuard: true },
        "",
        window.location.href,
      );
      historyPushedRef.current = true;
    }

    if (!isDirty && historyPushedRef.current) {
      // Clean up sentinel state when no longer dirty
      historyPushedRef.current = false;
    }
  }, [isDirty]);

  useEffect(() => {
    const handlePopState = () => {
      if (isDirtyRef.current) {
        const leave = window.confirm(
          "You have unsaved changes. Are you sure you want to leave?",
        );
        if (!leave) {
          window.history.pushState(
            { unsavedGuard: true },
            "",
            window.location.href,
          );
        } else {
          historyPushedRef.current = false;
        }
      }
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);
}
