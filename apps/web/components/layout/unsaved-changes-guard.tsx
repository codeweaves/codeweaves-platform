"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

interface UnsavedChangesGuardValue {
  setDirty: (dirty: boolean) => void;
  /** Navigates in-app, asking first while a form has unsaved changes. */
  navigate: (href: string) => void;
}

const UnsavedChangesGuardContext =
  createContext<UnsavedChangesGuardValue | null>(null);

function inAppHref(event: MouseEvent): string | null {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !(event.target instanceof Element)
  ) {
    return null;
  }
  const anchor = event.target.closest("a[href]");
  if (
    !(anchor instanceof HTMLAnchorElement) ||
    (anchor.target && anchor.target !== "_self") ||
    anchor.hasAttribute("download")
  ) {
    return null;
  }
  const url = new URL(anchor.href, window.location.href);
  // Other sites unload the page, which the beforeunload prompt already covers.
  if (url.origin !== window.location.origin) return null;
  if (
    url.pathname === window.location.pathname &&
    url.search === window.location.search
  ) {
    return null;
  }
  return url.pathname + url.search + url.hash;
}

/**
 * The App Router has no API to block a route change, so the dashboard asks
 * here: a capture-phase click listener stops in-app links before Next's
 * `<Link>` handler runs, and buttons that navigate call `navigate`.
 */
export function UnsavedChangesGuardProvider({
  children,
}: {
  children: ReactNode;
}) {
  const router = useRouter();
  const dirtyRef = useRef(false);
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  const setDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const navigate = useCallback(
    (href: string) => {
      if (dirtyRef.current) setPendingHref(href);
      else router.push(href);
    },
    [router],
  );

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (!dirtyRef.current) return;
      const href = inAppHref(event);
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      setPendingHref(href);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  const leave = () => {
    if (!pendingHref) return;
    dirtyRef.current = false;
    router.push(pendingHref);
    setPendingHref(null);
  };

  const value = useMemo(() => ({ setDirty, navigate }), [setDirty, navigate]);

  return (
    <UnsavedChangesGuardContext.Provider value={value}>
      {children}
      <AlertDialog
        open={pendingHref !== null}
        onOpenChange={(open) => !open && setPendingHref(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes. If you leave, they will be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <AlertDialogAction onClick={leave}>Leave</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </UnsavedChangesGuardContext.Provider>
  );
}

export function useUnsavedChangesGuard() {
  return useContext(UnsavedChangesGuardContext);
}

/** `router.push` that respects the unsaved-changes guard when one is mounted. */
export function useGuardedNavigate() {
  const guard = useContext(UnsavedChangesGuardContext);
  const router = useRouter();
  return guard?.navigate ?? ((href: string) => router.push(href));
}
