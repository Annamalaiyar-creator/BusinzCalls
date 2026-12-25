'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import {
  Activity,
  Bot,
  Briefcase,
  Crown,
  FileText,
  LogOut,
  MessageSquare,
  Settings,
  Shield,
  User,
  UserCog,
  UsersRound,
  X,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { useAccess } from '@/hooks/use-access';
import { CompanySwitcher } from '@/components/layout/company-switcher';
import { BrandMark } from '@/components/layout/brand-mark';
import {
  NAV_GROUPS,
  SETTINGS_ITEM,
  isActivePath,
  type NavItem,
} from '@/components/layout/nav-items';
import type { AccountRole } from '@/lib/auth/roles';

// Per-role chip metadata used in the sidebar's account strip + the
// Members tab roster. Keeping this near both consumers in a single
// place avoids drift between the two surfaces — when a designer
// wants to recolour "agent" rows, this is the one diff.
const ROLE_CHIP: Record<AccountRole, { icon: typeof Crown; labelKey: string }> =
  {
    owner: {
      icon: Crown,
      labelKey: 'roleOwner',
    },
    admin: {
      icon: Shield,
      labelKey: 'roleAdmin',
    },
    manager: {
      icon: Shield,
      labelKey: 'roleAdmin',
    },
    agent: {
      icon: UserCog,
      labelKey: 'roleAgent',
    },
    employee: {
      icon: UserCog,
      labelKey: 'roleAgent',
    },
    viewer: {
      icon: User,
      labelKey: 'roleViewer',
    },
  };
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
}

import { useTranslations } from 'next-intl';

const COLLAPSED_STORAGE_KEY = 'callz:sidebar-collapsed';

export function Sidebar({ open = false, onClose }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { profile, profileLoading, account, accountRole, signOut } = useAuth();
  const access = useAccess();
  const totalUnread = useTotalUnread();
  const unreadNotifications = useUnreadNotifications();
  // Desktop collapse: shrink sidebar to icons-only width.
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    // Read after mount so the server and first client render match.
    try {
      if (localStorage.getItem(COLLAPSED_STORAGE_KEY) === 'true') {
        setCollapsed(true);
      }
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_STORAGE_KEY, String(next));
    } catch {
      // Persistence is best-effort.
    }
  };
  // Only surface the account-name strip when it actually carries
  // information. A solo user's personal account is named after them
  // (the 017 signup trigger seeds it from `full_name`), so showing it
  // here would just duplicate the user name in the footer below. Once
  // the account is renamed or the user joins a shared account, the
  // name diverges and the strip becomes meaningful — that's the signal
  // we gate on. Wait for the profile fetch to settle first, otherwise
  // the strip flashes in once the row resolves (a layout jump).
  const showAccountStrip =
    !profileLoading && !!account?.name && account.name !== profile?.full_name;

  // Close the drawer when route changes — users opened it to navigate,
  // so once they pick a destination the drawer should get out of the way.
  useEffect(() => {
    onClose?.();
    // Only pathname drives this — onClose identity doesn't need to re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll and allow Escape to close while the drawer is open on
  // mobile. No-ops on desktop because the sidebar isn't positioned there.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const renderItem = (item: NavItem) => {
    const isActive = isActivePath(pathname, item.href);
    const showUnreadDot =
      item.href === '/inbox' && totalUnread > 0 && !isActive;
    // Unlike the inbox dot, this count stays visible on its own page: it
    // reflects unread state, not "currently viewing this section".
    const showNotificationBadge =
      item.href === '/notifications' && unreadNotifications > 0;

    return (
      <li key={item.href}>
        <Link
          href={item.href}
          aria-current={isActive ? 'page' : undefined}
          title={collapsed ? t(item.labelKey) : undefined}
          className={cn(
            // Taller on mobile so fingers can hit the row reliably (≥44px).
            'focus-visible:ring-sidebar-ring relative flex items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-[13px] transition-colors outline-none focus-visible:ring-2 lg:py-1.5',
            collapsed && 'lg:justify-center lg:px-2 lg:py-2',
            isActive
              ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
              : 'text-sidebar-foreground/75 hover:bg-sidebar-accent/70 hover:text-sidebar-foreground'
          )}
        >
          <item.icon
            className={cn(
              'size-4 shrink-0',
              isActive ? 'text-primary' : 'text-sidebar-foreground/60'
            )}
          />
          <span className={cn('flex-1 truncate', collapsed && 'lg:sr-only')}>
            {t(item.labelKey)}
          </span>
          {item.beta && (
            <span
              className={cn(
                'bg-sidebar-accent text-sidebar-foreground/65 rounded px-1.5 py-0.5 text-[10px] font-medium',
                collapsed && 'lg:hidden'
              )}
            >
              {t('beta')}
            </span>
          )}
          {showUnreadDot && (
            <span
              aria-label={t('unreadConversations', { count: totalUnread })}
              className={cn(
                'bg-primary text-primary-foreground flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold',
                collapsed && 'lg:absolute lg:top-0.5 lg:right-0.5 lg:h-4 lg:min-w-4'
              )}
            >
              {totalUnread > 99 ? '99+' : totalUnread}
            </span>
          )}
          {showNotificationBadge && (
            <span
              aria-label={t('unreadNotifications', {
                count: unreadNotifications,
              })}
              className={cn(
                'flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-rose-500 px-1.5 text-[10px] font-semibold text-white',
                collapsed && 'lg:absolute lg:top-0.5 lg:right-0.5 lg:h-4 lg:min-w-4'
              )}
            >
              {unreadNotifications > 9 ? '9+' : unreadNotifications}
            </span>
          )}
        </Link>
      </li>
    );
  };

  return (
    <>
      {/* Backdrop — only exists on mobile and only when open. Clicking
          it closes the drawer. Hidden from lg+ since the sidebar is
          part of the main flex row there. */}
      <button
        type="button"
        aria-label={t('closeMenu')}
        onClick={onClose}
        className={cn(
          'bg-background/70 fixed inset-0 z-30 backdrop-blur-sm transition-opacity lg:hidden',
          open
            ? 'pointer-events-auto opacity-100'
            : 'pointer-events-none opacity-0'
        )}
      />

      <aside
        className={cn(
          // Mobile: fixed drawer that slides in from the left.
          'fixed inset-y-0 left-0 z-40 flex h-full flex-col',
          'bg-sidebar text-sidebar-foreground border-sidebar-border border-r',
          'transition-transform duration-200 ease-out will-change-transform',
          open ? 'translate-x-0' : '-translate-x-full',
          // Desktop: static, always visible — reset all the mobile framing.
          'lg:static lg:z-0 lg:translate-x-0 lg:transition-none',
          'w-64',
          collapsed ? 'lg:w-16' : 'lg:w-56'
        )}
        aria-label={t('primaryNav')}
      >
        {/* Workspace / Brand row */}
        <div className="border-sidebar-border flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3.5">
          <Link
            href="/dashboard"
            className={cn(
              'flex min-w-0 items-center gap-2',
              collapsed && 'lg:hidden'
            )}
          >
            <BrandMark />
            <span className="text-sidebar-foreground truncate text-sm font-semibold tracking-tight">
              {showAccountStrip && account?.name ? account.name : t('title')}
            </span>
          </Link>
          {/* Collapse toggle (desktop) */}
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={t(collapsed ? 'expandMenu' : 'collapseMenu')}
            className="text-sidebar-foreground/65 hover:bg-sidebar-accent hover:text-sidebar-foreground hidden h-8 w-8 items-center justify-center rounded-md lg:flex"
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
          {/* Close button (mobile) */}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('closeMenu')}
            className="text-sidebar-foreground/65 hover:bg-sidebar-accent hover:text-sidebar-foreground flex h-9 w-9 items-center justify-center rounded-md lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Main navigation */}
        <nav className="flex flex-1 flex-col gap-5 overflow-y-auto px-3 py-3">
          {access.restrictedEmployeeView ? (
            <div>
              <p
                className={cn(
                  'text-sidebar-foreground/65 px-3 pb-1.5 text-xs font-medium',
                  collapsed && 'lg:sr-only'
                )}
              >
                Employee Workspace
              </p>
              <ul className="flex flex-col gap-0.5">
                {[
                  ...(access.allowedSections.includes('my_inbox')
                    ? [{ href: '/inbox', label: 'My Inbox', icon: MessageSquare }]
                    : []),
                  ...(access.allowedSections.includes('my_leads')
                    ? [{ href: '/my-leads', label: 'My Leads', icon: Briefcase }]
                    : []),
                  ...(access.allowedSections.includes('my_ai')
                    ? [{ href: '/my-ai', label: 'My AI', icon: Bot }]
                    : []),
                  { href: '/settings?tab=profile', label: 'Profile', icon: User },
                ].map((item) => {
                  const active = isActivePath(pathname, item.href.split('?')[0]);
                  const Icon = item.icon;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        title={collapsed ? item.label : undefined}
                        className={cn(
                          'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors',
                          collapsed && 'lg:justify-center lg:px-0',
                          active
                            ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                            : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                        )}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className={cn('truncate', collapsed && 'lg:hidden')}>
                          {item.label}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <>
              {NAV_GROUPS.map((group) => (
                <div key={group.labelKey}>
                  <p
                    className={cn(
                      'text-sidebar-foreground/65 px-3 pb-1.5 text-xs font-medium',
                      collapsed && 'lg:sr-only'
                    )}
                  >
                    {t(group.labelKey)}
                  </p>
                  <ul className="flex flex-col gap-0.5">
                    {group.items.map(renderItem)}
                    {group.labelKey === 'groupWorkspace' &&
                      (access.permissions['monitoring.view'] ||
                        accountRole === 'owner' ||
                        accountRole === 'admin' ||
                        accountRole === 'manager') && (
                        <>
                          <li>
                            <Link
                              href="/monitoring"
                              title={collapsed ? 'Monitoring' : undefined}
                              className={cn(
                                'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors',
                                collapsed && 'lg:justify-center lg:px-0',
                                isActivePath(pathname, '/monitoring')
                                  ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                                  : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                              )}
                            >
                              <Activity className="h-4 w-4 shrink-0" />
                              <span className={cn('truncate', collapsed && 'lg:hidden')}>
                                Monitoring
                              </span>
                            </Link>
                          </li>
                          <li>
                            <Link
                              href="/reports"
                              title={collapsed ? 'Reports' : undefined}
                              className={cn(
                                'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors',
                                collapsed && 'lg:justify-center lg:px-0',
                                isActivePath(pathname, '/reports')
                                  ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                                  : 'text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                              )}
                            >
                              <FileText className="h-4 w-4 shrink-0" />
                              <span className={cn('truncate', collapsed && 'lg:hidden')}>
                                Reports
                              </span>
                            </Link>
                          </li>
                        </>
                      )}
                  </ul>
                </div>
              ))}
              <ul className="mt-auto flex flex-col gap-0.5">
                {renderItem(SETTINGS_ITEM)}
              </ul>
            </>
          )}
        </nav>

        {/* User section */}
        <div className="border-sidebar-border shrink-0 border-t p-3">
          <CompanySwitcher
            currentName={account?.name ?? t('title')}
            collapsed={collapsed}
          />
          {/* Account name display — surfaced only when the account
              name differs from the user's own name (see
              `showAccountStrip`). For a default solo account the two
              match, so we hide it to avoid duplicating the user name
              below; for renamed or shared accounts it tells the user
              which account they're acting in. */}
          {showAccountStrip && account?.name ? (
            <div
              className={cn(
                'text-sidebar-foreground/65 mb-2 flex items-center gap-2 px-3 text-xs',
                collapsed && 'lg:hidden'
              )}
            >
              <UsersRound className="size-3.5 shrink-0" />
              {/* `title=` exposes the full name on hover when it
                  gets truncated (long account names + narrow
                  sidebars). Cheap a11y win. */}
              <span className="truncate" title={account.name}>
                {account.name}
              </span>
              {accountRole
                ? // Always render the chip — owners used to be
                  // invisible here, which made them indistinguishable
                  // from admins at a glance. Now everyone sees their
                  // role (with a colour cue) regardless of tier.
                  (() => {
                    const meta = ROLE_CHIP[accountRole];
                    const Icon = meta.icon;
                    return (
                      <span
                        className={`border-sidebar-border bg-sidebar-accent text-sidebar-foreground/85 ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium tracking-wider uppercase`}
                      >
                        <Icon className="size-3" />
                        {t(meta.labelKey as string)}
                      </span>
                    );
                  })()
                : null}
            </div>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                'hover:bg-sidebar-accent focus:bg-sidebar-accent data-popup-open:bg-sidebar-accent flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors focus:outline-none',
                collapsed && 'lg:justify-center lg:px-0'
              )}
            >
              <Avatar className="size-8 shrink-0">
                {profile?.avatar_url ? (
                  <AvatarImage
                    src={profile.avatar_url}
                    alt={profile.full_name ?? t('defaultAvatar')}
                  />
                ) : null}
                <AvatarFallback className="bg-sidebar-primary text-sidebar-primary-foreground text-sm font-medium">
                  {profile?.full_name?.charAt(0)?.toUpperCase() ??
                    profile?.email?.charAt(0)?.toUpperCase() ??
                    'U'}
                </AvatarFallback>
              </Avatar>
              <div className={cn('min-w-0 flex-1', collapsed && 'lg:sr-only')}>
                <p className="text-sidebar-foreground truncate text-sm font-medium">
                  {profile?.full_name ?? t('defaultUser')}
                </p>
                <p className="text-sidebar-foreground/65 truncate text-xs">
                  {profile?.email ?? ''}
                </p>
              </div>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="top"
              sideOffset={6}
              className="bg-popover text-popover-foreground ring-border min-w-56"
            >
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=profile"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <User className="size-4" />
                {t('menuProfile')}
              </DropdownMenuItem>
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=whatsapp"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <Settings className="size-4" />
                {t('menuSettings')}
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                onClick={signOut}
                className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
              >
                <LogOut className="size-4" />
                {t('menuSignOut')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </aside>
    </>
  );
}
