import type { LucideIcon } from "lucide-react";
import {
  LayoutDashboard,
  Bot,
  Building2,
  BarChart3,
  MessageSquare,
  Inbox,
  Database,
  Users,
  Wrench,
  UserCog,
  IndianRupee,
  Tags,
  ScrollText,
  Activity,
  HeartPulse,
} from "lucide-react";

export interface NavItem {
  name: string;
  href: string;
  icon: LucideIcon;
  /**
   * Permission that unlocks this entry and every route under `href`, or 'all'
   * for anyone signed in.
   *
   * Gates on a permission rather than a role list so the nav follows the API
   * automatically: change what a role grants and this needs no edit. Hiding an
   * entry is UX only, since every page behind it is enforced server-side.
   */
  requires: "all" | string;
}

export const navigation: NavItem[] = [
  {
    name: "Dashboard",
    href: "/dashboard",
    icon: LayoutDashboard,
    requires: "all",
  },
  {
    name: "Organizations",
    href: "/dashboard/organizations",
    icon: Building2,
    requires: "Organization:ReadAll",
  },
  {
    name: "Agents",
    href: "/dashboard/agents",
    icon: Bot,
    requires: "Agent:Read",
  },
  {
    name: "Conversations",
    href: "/dashboard/conversations",
    icon: MessageSquare,
    requires: "ChatSession:Read",
  },
  {
    name: "Inbox",
    href: "/dashboard/inbox",
    icon: Inbox,
    requires: "Handover:Read",
  },
  {
    name: "Collected Data",
    href: "/dashboard/collected-data",
    icon: Database,
    requires: "CollectedData:Read",
  },
  {
    name: "Analytics",
    href: "/dashboard/analytics",
    icon: BarChart3,
    requires: "Analytics:Read",
  },
  {
    name: "Team",
    href: "/dashboard/team",
    icon: Users,
    requires: "Member:Read",
  },
  {
    name: "Users",
    href: "/dashboard/users",
    icon: UserCog,
    requires: "User:ReadAll",
  },
  // Platform-owner tooling (email template copy, etc.) — not customer-facing.
  {
    name: "Utilities",
    href: "/dashboard/utilities/email",
    icon: Wrench,
    requires: "EmailTemplate:Read",
  },
];

/**
 * Platform console. Every permission here is platform-only (no org role can
 * hold it), so org users never see this group.
 */
export const adminNavigation: NavItem[] = [
  {
    name: "Usage & cost",
    href: "/dashboard/admin/usage",
    icon: IndianRupee,
    requires: "Usage:Read",
  },
  {
    name: "Prices",
    href: "/dashboard/admin/prices",
    icon: Tags,
    requires: "Usage:Read",
  },
  {
    name: "Audit log",
    href: "/dashboard/admin/audit-logs",
    icon: ScrollText,
    requires: "AuditLog:Read",
  },
  {
    name: "Event log",
    href: "/dashboard/admin/event-logs",
    icon: Activity,
    requires: "AuditLog:Read",
  },
  {
    name: "System status",
    href: "/dashboard/admin/status",
    icon: HeartPulse,
    requires: "AuditLog:Read",
  },
];

export function isWithinRoute(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The permission a dashboard path needs: the entry with the longest `href`
 * that contains the path. A path no entry covers is open to anyone signed in.
 */
export function requiredPermissionFor(pathname: string): NavItem["requires"] {
  let match: NavItem | undefined;
  for (const item of [...navigation, ...adminNavigation]) {
    if (
      isWithinRoute(pathname, item.href) &&
      (!match || item.href.length > match.href.length)
    ) {
      match = item;
    }
  }
  return match?.requires ?? "all";
}
