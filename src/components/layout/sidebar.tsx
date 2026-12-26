'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import {
  Bell,
  Bot,
  Briefcase,
  ChevronsUpDown,
  Compass,
  Crown,
  FileText,
  Home,
  LogOut,
  MessageSquare,
  Search,
  Settings,
  Shield,
  User,
  UserCog,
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
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

const ROLE_CHIP: Record<AccountRole, { icon: typeof Crown; labelKey: string }> =
  {
    owner: { icon: Crown, labelKey: 'roleOwner' },
    admin: { icon: Shield, labelKey: 'roleAdmin' },
    manager: { icon: Shield, labelKey: 'roleAdmin' },
    agent: { icon: UserCog, labelKey: 'roleAgent' },
    employee: { icon: UserCog, labelKey: 'roleAgent' },
    viewer: { icon: User, labelKey: 'roleViewer' },
  };

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
}

const COLLAPSED_STORAGE_KEY = 'callz:sidebar-collapsed';

const RAIL_ITEMS = [
  {
    key: 'groupWorkspace',
    href: '/dashboard',
    icon: Home,
    label: 'Workspace',
    subtitle: 'WhatsApp · AI · CRM',
    matchPrefixes: ['/dashboard', '/inbox', '/notifications'],
  },
  {
    key: 'groupGrow',
    href: '/contacts',
    icon: Compass,
    label: 'Grow',
    subtitle: 'Contacts · Sales · Outreach',
    matchPrefixes: ['/contacts', '/pipelines', '/outreach', '/broadcasts'],
  },
  {
    key: 'groupAutomate',
    href: '/automations',
    icon: Bot,
    label: 'Automate',
    subtitle: 'Workflows · AI Agents',
    matchPrefixes: ['/automations', '/flows', '/agents'],
  },
  {
    key: 'reports',
    href: '/reports',
    icon: FileText,
    label: 'Reports',
    subtitle: 'Analytics · Dispatch Reports',
    matchPrefixes: ['/reports'],
  },
] as const;

type RailKey = (typeof RAIL_ITEMS)[number]['key'] | 'settings';

function getRailKeyForPath(pathname: string): RailKey {
  if (isActivePath(pathname, '/settings')) return 'settings';
  for (const rail of RAIL_ITEMS) {
    if (rail.matchPrefixes.some((p) => isActivePath(pathname, p))) {
      return rail.key;
    }
  }
  return 'groupWorkspace';
}

export function Sidebar({ open = false, onClose }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const { profile, profileLoading, account, accountRole, signOut } = useAuth();
  const access = useAccess();
  const totalUnread = useTotalUnread();
  const unreadNotifications = useUnreadNotifications();

  const [collapsed, setCollapsed] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeRail, setActiveRail] = useState<RailKey>(() =>
    getRailKeyForPath(pathname)
  );
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Sync active rail icon whenever the route changes.
  useEffect(() => {
    setActiveRail(getRailKeyForPath(pathname));
  }, [pathname]);

  useEffect(() => {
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

  // Focus sidebar search on `/` keypress when not typing in an input.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (e.key === '/' && !isEditable && !e.metaKey && !e.ctrlKey) {
        if (!collapsed && searchInputRef.current) {
          e.preventDefault();
          searchInputRef.current.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [collapsed]);

  const showAccountStrip =
    !profileLoading && !!account?.name && account.name !== profile?.full_name;
  const workspaceName =
    showAccountStrip && account?.name ? account.name : t('title');

  // Close mobile drawer on route change.
  useEffect(() => {
    onClose?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll & Escape-to-close on mobile drawer.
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

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const activeRailMeta = RAIL_ITEMS.find((r) => r.key === activeRail);
  const panelSubtitle =
    activeRail === 'settings'
      ? 'Workspace Settings'
      : activeRailMeta?.subtitle ?? 'WhatsApp · AI · CRM';

  const visibleGroups = useMemo(() => {
    // When searching, search across ALL groups so nothing is hidden.
    if (normalizedQuery) {
      return NAV_GROUPS.map((group) => ({
        ...group,
        items: group.items.filter((item) =>
          t(item.labelKey).toLowerCase().includes(normalizedQuery)
        ),
      })).filter((group) => group.items.length > 0);
    }

    // Otherwise scope the inner menu to the selected rail category.
    if (activeRail === 'reports') {
      const reportItems = NAV_GROUPS.flatMap((g) => g.items).filter(
        (i) => i.href === '/reports'
      );
      return reportItems.length
        ? [{ labelKey: 'reports', items: reportItems }]
        : [];
    }

    if (activeRail === 'settings') {
      return [];
    }

    return NAV_GROUPS.filter((g) => g.labelKey === activeRail);
  }, [activeRail, normalizedQuery, t]);

  const showSettingsItem = normalizedQuery
    ? t(SETTINGS_ITEM.labelKey).toLowerCase().includes(normalizedQuery)
    : activeRail === 'settings';

  const handleSelectRail = (key: RailKey) => {
    setActiveRail(key);
    setSearchQuery('');
    if (collapsed) {
      setCollapsed(false);
      try {
        localStorage.setItem(COLLAPSED_STORAGE_KEY, 'false');
      } catch {
        // ignore
      }
    }
  };

  const renderItem = (item: NavItem) => {
    const isActive = isActivePath(pathname, item.href);
    const showUnreadDot =
      item.href === '/inbox' && totalUnread > 0 && !isActive;
    const showNotificationBadge =
      item.href === '/notifications' && unreadNotifications > 0;

    return (
      <li key={item.href}>
        <Link
          href={item.href}
          aria-current={isActive ? 'page' : undefined}
          className={cn(
            'focus-visible:ring-ring relative flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition-colors outline-none focus-visible:ring-2 lg:py-[7px]',
            isActive
              ? 'bg-[#FFF1DE] font-medium text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
              : 'text-foreground/75 hover:bg-muted/60 hover:text-foreground'
          )}
        >
          <item.icon
            className={cn(
              'size-[15px] shrink-0',
              isActive
                ? 'text-[#1F1A14] dark:text-amber-200'
                : 'text-muted-foreground'
            )}
          />
          <span className="flex-1 truncate">{t(item.labelKey)}</span>
          {item.beta && (
            <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[10px] font-medium">
              {t('beta')}
            </span>
          )}
          {showUnreadDot && (
            <span
              aria-label={t('unreadConversations', { count: totalUnread })}
              className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-orange-500 px-1.5 text-[10px] font-semibold text-white"
            >
              {totalUnread > 99 ? '99+' : totalUnread}
            </span>
          )}
          {showNotificationBadge && (
            <span
              aria-label={t('unreadNotifications', {
                count: unreadNotifications,
              })}
              className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-rose-500 px-1.5 text-[10px] font-semibold text-white"
            >
              {unreadNotifications > 9 ? '9+' : unreadNotifications}
            </span>
          )}
        </Link>
      </li>
    );
  };

  const employeeLinks = [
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
  ];

  const settingsActive = isActivePath(pathname, '/settings');
  const notificationsActive = isActivePath(pathname, '/notifications');

  return (
    <>
      {/* Mobile backdrop */}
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
        aria-label={t('primaryNav')}
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex h-full shrink-0',
          'bg-sidebar text-sidebar-foreground',
          'transition-transform duration-200 ease-out will-change-transform',
          open ? 'translate-x-0' : '-translate-x-full',
          'lg:static lg:z-0 lg:translate-x-0 lg:transition-none'
        )}
      >
        {/* Outer narrow icon rail */}
        <div className="border-sidebar-border flex h-full w-14 shrink-0 flex-col items-center border-r py-3">
          <Link
            href="/dashboard"
            title={workspaceName}
            className="mb-5 flex items-center justify-center"
          >
            <BrandMark className="border-border/60 size-8 rounded-xl border shadow-none" />
          </Link>

          <nav
            aria-label="Workspace categories"
            className="flex flex-1 flex-col items-center gap-1.5"
          >
            {!access.restrictedEmployeeView
              ? RAIL_ITEMS.map((rail) => {
                  const active = activeRail === rail.key;
                  const Icon = rail.icon;
                  return (
                    <button
                      key={rail.key}
                      type="button"
                      onClick={() => handleSelectRail(rail.key)}
                      title={rail.label}
                      aria-label={rail.label}
                      aria-pressed={active}
                      className={cn(
                        'flex size-9 items-center justify-center rounded-xl transition-colors',
                        active
                          ? 'bg-[#FFF1DE] text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
                          : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                      )}
                    >
                      <Icon className="size-[18px]" strokeWidth={1.75} />
                    </button>
                  );
                })
              : employeeLinks.map((item) => {
                  const active = isActivePath(
                    pathname,
                    item.href.split('?')[0]
                  );
                  const Icon = item.icon;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      title={item.label}
                      aria-label={item.label}
                      className={cn(
                        'flex size-9 items-center justify-center rounded-xl transition-colors',
                        active
                          ? 'bg-[#FFF1DE] text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
                          : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                      )}
                    >
                      <Icon className="size-[18px]" strokeWidth={1.75} />
                    </Link>
                  );
                })}
          </nav>

          {/* Bottom rail icons */}
          <div className="mt-auto flex flex-col items-center gap-1.5 pt-2">
            {!access.restrictedEmployeeView && (
              <Link
                href="/notifications"
                title={t('notifications')}
                aria-label={t('notifications')}
                className={cn(
                  'relative flex size-9 items-center justify-center rounded-xl transition-colors',
                  notificationsActive
                    ? 'bg-[#FFF1DE] text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                )}
              >
                <Bell className="size-[18px]" strokeWidth={1.75} />
                {unreadNotifications > 0 && (
                  <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-rose-500" />
                )}
              </Link>
            )}
            <Link
              href="/settings"
              onClick={() => handleSelectRail('settings')}
              title={t('settings')}
              aria-label={t('settings')}
              className={cn(
                'flex size-9 items-center justify-center rounded-xl transition-colors',
                activeRail === 'settings'
                  ? 'bg-[#FFF1DE] text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              )}
            >
              <Settings className="size-[18px]" strokeWidth={1.75} />
            </Link>
            <button
              type="button"
              onClick={toggleCollapsed}
              title={t(collapsed ? 'expandMenu' : 'collapseMenu')}
              aria-label={t(collapsed ? 'expandMenu' : 'collapseMenu')}
              className="text-muted-foreground hover:bg-muted/70 hover:text-foreground hidden size-9 items-center justify-center rounded-xl transition-colors lg:flex"
            >
              {collapsed ? (
                <PanelLeftOpen className="size-4" />
              ) : (
                <PanelLeftClose className="size-4" />
              )}
            </button>
          </div>
        </div>

        {/* Inner labeled navigation panel */}
        <div
          className={cn(
            'border-sidebar-border flex h-full w-[224px] flex-col border-r',
            collapsed && 'lg:hidden'
          )}
        >
          {/* Workspace header */}
          <div className="flex shrink-0 items-start justify-between gap-2 px-3.5 pt-3.5 pb-2.5">
            <Link href="/dashboard" className="min-w-0 flex-1">
              <p className="text-foreground truncate text-[13.5px] leading-tight font-semibold tracking-tight">
                {workspaceName}
              </p>
              <p className="text-muted-foreground mt-0.5 truncate text-[11px]">
                {panelSubtitle}
              </p>
            </Link>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('closeMenu')}
              className="text-muted-foreground hover:bg-muted flex size-8 shrink-0 items-center justify-center rounded-lg lg:hidden"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* Search box */}
          {!access.restrictedEmployeeView && (
            <div className="px-3 pb-3">
              <div className="border-border/80 bg-background focus-within:border-foreground/30 flex h-9 items-center gap-2 rounded-xl border px-2.5 transition-colors">
                <Search className="text-muted-foreground size-3.5 shrink-0" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setSearchQuery('');
                      searchInputRef.current?.blur();
                    }
                  }}
                  placeholder="Search"
                  aria-label="Search navigation"
                  className="text-foreground placeholder:text-muted-foreground/80 min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : (
                  <kbd className="border-border/80 bg-muted/40 text-muted-foreground rounded px-1.5 py-0.5 font-sans text-[10px] leading-none font-medium">
                    /
                  </kbd>
                )}
              </div>
            </div>
          )}

          {/* Navigation groups */}
          <nav className="flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 pb-3">
            {access.restrictedEmployeeView ? (
              <div>
                <p className="text-muted-foreground/75 px-2.5 pb-1.5 text-[10.5px] font-semibold tracking-[0.06em] uppercase">
                  Workspace
                </p>
                <ul className="flex flex-col gap-0.5">
                  {employeeLinks.map((item) => {
                    const active = isActivePath(
                      pathname,
                      item.href.split('?')[0]
                    );
                    const Icon = item.icon;
                    return (
                      <li key={item.href}>
                        <Link
                          href={item.href}
                          className={cn(
                            'flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] transition-colors',
                            active
                              ? 'bg-[#FFF1DE] font-medium text-[#1F1A14] dark:bg-amber-500/20 dark:text-amber-100'
                              : 'text-foreground/75 hover:bg-muted/60 hover:text-foreground'
                          )}
                        >
                          <Icon className="size-[15px] shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <>
                {visibleGroups.map((group) => (
                  <div key={group.labelKey}>
                    <p className="text-muted-foreground/75 px-2.5 pb-1.5 text-[10.5px] font-semibold tracking-[0.06em] uppercase">
                      {t(group.labelKey)}
                    </p>
                    <ul className="flex flex-col gap-0.5">
                      {group.items.map(renderItem)}
                    </ul>
                  </div>
                ))}
                {showSettingsItem && (
                  <div className={cn(normalizedQuery && 'pt-2')}>
                    <p className="text-muted-foreground/75 px-2.5 pb-1.5 text-[10.5px] font-semibold tracking-[0.06em] uppercase">
                      System
                    </p>
                    <ul className="flex flex-col gap-0.5">
                      {renderItem(SETTINGS_ITEM)}
                    </ul>
                  </div>
                )}
                {visibleGroups.length === 0 && !showSettingsItem && (
                  <p className="text-muted-foreground px-2.5 py-4 text-center text-xs">
                    No matching pages
                  </p>
                )}
              </>
            )}
          </nav>

          {/* Bottom workspace / account card */}
          <div className="shrink-0 p-2.5 pt-1">
            <CompanySwitcher
              currentName={account?.name ?? t('title')}
              collapsed={false}
            />
            <DropdownMenu>
              <DropdownMenuTrigger className="border-border/80 bg-muted/25 hover:bg-muted/50 focus-visible:ring-ring flex w-full items-center gap-2.5 rounded-xl border p-2 text-left transition-colors outline-none focus-visible:ring-2">
                <Avatar className="size-8 shrink-0 rounded-lg">
                  {profile?.avatar_url ? (
                    <AvatarImage
                      src={profile.avatar_url}
                      alt={profile.full_name ?? t('defaultAvatar')}
                      className="rounded-lg"
                    />
                  ) : null}
                  <AvatarFallback className="rounded-lg bg-emerald-700 text-xs font-semibold text-white">
                    {profile?.full_name?.charAt(0)?.toUpperCase() ??
                      profile?.email?.charAt(0)?.toUpperCase() ??
                      'U'}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="text-foreground truncate text-[12.5px] leading-tight font-semibold">
                      {profile?.full_name ?? t('defaultUser')}
                    </p>
                    {accountRole && (() => {
                      const meta = ROLE_CHIP[accountRole];
                      return (
                        <span className="bg-background border-border/70 text-muted-foreground hidden shrink-0 rounded border px-1 py-px text-[9px] font-medium uppercase sm:inline">
                          {t(meta.labelKey as string)}
                        </span>
                      );
                    })()}
                  </div>
                  <p className="text-muted-foreground mt-0.5 truncate text-[11px] leading-tight">
                    {profile?.email ?? ''}
                  </p>
                </div>
                <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" />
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
        </div>
      </aside>
    </>
  );
}
