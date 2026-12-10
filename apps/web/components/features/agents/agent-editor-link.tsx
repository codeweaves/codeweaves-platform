"use client";

import Link from "next/link";
import { useEditorSections } from "./agent-editor/agent-editor-sidebar";

interface AgentEditorLinkProps {
  agentId: string;
  className?: string;
  /** Used instead of `className` when the user cannot open the editor. */
  plainClassName?: string;
  children: React.ReactNode;
}

/**
 * Links to the agent editor for a user who can open it, and renders the same
 * content as plain text for one who cannot, so nobody clicks into a redirect.
 */
export function AgentEditorLink({
  agentId,
  className,
  plainClassName,
  children,
}: AgentEditorLinkProps) {
  const canOpenEditor = useEditorSections().length > 0;

  if (!canOpenEditor) {
    return <span className={plainClassName ?? className}>{children}</span>;
  }

  return (
    <Link href={`/dashboard/agents/${agentId}`} className={className}>
      {children}
    </Link>
  );
}
