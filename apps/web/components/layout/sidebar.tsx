"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { usePermissions } from "@/hooks/use-permissions";
import { useInboxCount } from "@/hooks/use-handover";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import {
  adminNavigation,
  isWithinRoute,
  navigation,
  type NavItem,
} from "./dashboard-routes";

const ACTIVE_ITEM_CLASS =
  "data-[active=true]:bg-primary data-[active=true]:text-primary-foreground data-[active=true]:shadow-sm data-[active=true]:hover:bg-primary data-[active=true]:hover:text-primary-foreground";

function isActivePath(pathname: string, href: string): boolean {
  return href === "/dashboard"
    ? pathname === "/dashboard"
    : isWithinRoute(pathname, href);
}

function NavMenu({ items, pathname }: { items: NavItem[]; pathname: string }) {
  return (
    <SidebarMenu>
      {items.map((item) => (
        <SidebarMenuItem key={item.name}>
          <SidebarMenuButton
            asChild
            isActive={isActivePath(pathname, item.href)}
            tooltip={item.name}
            className={ACTIVE_ITEM_CLASS}
          >
            <Link href={item.href}>
              <item.icon />
              <span className="flex-1">{item.name}</span>
              {item.href === "/dashboard/inbox" && <InboxNavBadge />}
              <ChevronRight className="ml-auto size-4 -translate-x-1 opacity-0 transition-all duration-200 group-hover/menu-item:translate-x-0 group-hover/menu-item:opacity-60 group-data-[collapsible=icon]:hidden" />
            </Link>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

/**
 * Live count of conversations waiting for a human. Polls (+ realtime) in the
 * background so the flag is visible from any dashboard screen. Hidden at zero.
 */
function InboxNavBadge() {
  const count = useInboxCount();
  if (!count) return null;
  return (
    <>
      {/* Expanded: full count pill on the right of the row. */}
      <span className="ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground tabular-nums group-data-[collapsible=icon]:hidden">
        {count > 99 ? "99+" : count}
      </span>
      {/* Collapsed (icon-only): the pill is hidden, so show a dot on the icon
          corner (ringed to sit cleanly over the sidebar) — otherwise a waiting
          visitor is invisible until you expand the rail. */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute right-1.5 top-1 hidden size-2.5 rounded-full bg-destructive ring-2 ring-sidebar group-data-[collapsible=icon]:block"
      />
    </>
  );
}

export function AppSidebar() {
  const pathname = usePathname();
  const { can } = usePermissions();

  // Inbox is always present; if no bot has takeover on, the page itself shows
  // an empty state. (Conditionally hiding the nav left it stale until reload.)
  const visibleNavigation = navigation.filter(
    (item) => item.requires === "all" || can(item.requires),
  );
  const visibleAdmin = adminNavigation.filter((item) => can(item.requires));

  return (
    <Sidebar
      collapsible="icon"
      variant="inset"
      className="[&_[data-slot=sidebar-inner]]:rounded-xl [&_[data-slot=sidebar-inner]]:bg-background [&_[data-slot=sidebar-inner]]:shadow-sm"
    >
      <SidebarHeader className="px-3 py-4">
        <div className="flex items-center gap-2.5 px-1 group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:justify-center">
          <Image
            src="/klivo-logo-remove.png"
            alt="Klivo"
            width={32}
            height={32}
            priority
            className="size-8 shrink-0 object-contain"
          />
          <span className="truncate text-lg font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
            Klivo
          </span>
        </div>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <NavMenu items={visibleNavigation} pathname={pathname} />
          </SidebarGroupContent>
        </SidebarGroup>

        {visibleAdmin.length > 0 && (
          <SidebarGroup>
            <SidebarGroupLabel>Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <NavMenu items={visibleAdmin} pathname={pathname} />
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>

      <SidebarRail />
    </Sidebar>
  );
}
