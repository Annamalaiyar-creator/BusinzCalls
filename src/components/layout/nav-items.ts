import {
  Bell,
  Bot,
  Compass,
  FileText,
  GitBranch,
  LayoutDashboard,
  MessageSquare,
  PhoneCall,
  Plug,
  Radio,
  Settings,
  Users,
  Workflow,
  Zap,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  /** Key in the `Sidebar` message namespace. */
  labelKey: string;
  icon: LucideIcon;
  /** Renders a small, purely informational "Beta" chip. */
  beta?: boolean;
}

export const NAV_GROUPS: { labelKey: string; items: NavItem[] }[] = [
  {
    labelKey: 'groupWorkspace',
    items: [
      { href: '/dashboard', labelKey: 'dashboard', icon: LayoutDashboard },
      { href: '/inbox', labelKey: 'inbox', icon: MessageSquare },
      { href: '/calls', labelKey: 'calls', icon: PhoneCall },
      { href: '/notifications', labelKey: 'notifications', icon: Bell },
      { href: '/reports', labelKey: 'reports', icon: FileText },
    ],
  },
  {
    labelKey: 'groupGrow',
    items: [
      { href: '/contacts', labelKey: 'contacts', icon: Users },
      { href: '/pipelines', labelKey: 'pipelines', icon: GitBranch },
      { href: '/outreach', labelKey: 'outreach', icon: Compass },
      { href: '/broadcasts', labelKey: 'broadcasts', icon: Radio },
    ],
  },
  {
    labelKey: 'groupAutomate',
    items: [
      { href: '/automations', labelKey: 'automations', icon: Zap },
      { href: '/flows', labelKey: 'flows', icon: Workflow, beta: true },
      { href: '/agents', labelKey: 'aiAgents', icon: Bot },
    ],
  },
];

export const SETTINGS_ITEM: NavItem = {
  href: '/settings',
  labelKey: 'settings',
  icon: Settings,
};

export const ALL_NAV_ITEMS = [
  ...NAV_GROUPS.flatMap((group) => group.items),
  SETTINGS_ITEM,
];

export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
