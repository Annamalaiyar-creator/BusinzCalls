'use client';

import Link from 'next/link';
import { cn } from '@/lib/utils';
import type { Conversation } from '@/types';
import type { InboxFilter } from '@/lib/inbox/inbox-filters';
import { formatWhatsAppCompactLabel } from '@/lib/whatsapp/connection-label';
import {
  CheckCheck,
  Clock,
  Inbox as InboxIcon,
  Mail,
  MessageCircle,
  Plus,
  UserX,
  Archive,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

interface WhatsAppAccountSummary {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
  phone_number_id: string;
  is_default: boolean;
}

interface InboxSubSidebarProps {
  conversations: Conversation[];
  activeFilter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
  whatsappAccounts: WhatsAppAccountSummary[];
  selectedWaAccountId: string;
  onWaAccountChange: (id: string) => void;
}

export function InboxSubSidebar({
  conversations,
  activeFilter,
  onFilterChange,
  whatsappAccounts,
  selectedWaAccountId,
  onWaAccountChange,
}: InboxSubSidebarProps) {
  const t = useTranslations('Inbox.conversationList');

  const unreadCount = conversations.filter((c) => c.unread_count > 0).length;
  const openCount = conversations.filter((c) => c.status === 'open').length;
  const unassignedCount = conversations.filter(
    (c) => !c.assigned_agent_id && c.status !== 'closed'
  ).length;

  const viewItems: {
    value: InboxFilter;
    label: string;
    icon: typeof InboxIcon;
    count?: number;
  }[] = [
    {
      value: 'all',
      label: t('filterAll'),
      icon: InboxIcon,
      count: conversations.length || undefined,
    },
    {
      value: 'unread',
      label: t('filterUnread'),
      icon: Mail,
      count: unreadCount || undefined,
    },
    {
      value: 'unassigned',
      label: t('filterUnassigned'),
      icon: UserX,
      count: unassignedCount || undefined,
    },
    {
      value: 'waiting',
      label: t('filterWaiting'),
      icon: Clock,
    },
    {
      value: 'open',
      label: t('filterOpen'),
      icon: CheckCheck,
      count: openCount || undefined,
    },
    {
      value: 'closed',
      label: t('filterClosed'),
      icon: Archive,
    },
  ];

  const unreadByAccount = new Map<string, number>();
  for (const conv of conversations) {
    if (conv.whatsapp_config_id && conv.unread_count > 0) {
      unreadByAccount.set(
        conv.whatsapp_config_id,
        (unreadByAccount.get(conv.whatsapp_config_id) ?? 0) + 1
      );
    }
  }

  return (
    <aside className="border-border bg-card-2/60 hidden h-full w-52 shrink-0 flex-col justify-between border-r p-2.5 xl:flex">
      <div className="space-y-5 overflow-y-auto">
        {/* Views */}
        <ul className="space-y-0.5">
          {viewItems.map((item) => {
            const active = activeFilter === item.value;
            return (
              <li key={item.value}>
                <button
                  type="button"
                  onClick={() => onFilterChange(item.value)}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] transition-colors',
                    active
                      ? 'bg-accent text-foreground font-medium'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                  )}
                >
                  <item.icon className="size-3.5 shrink-0" />
                  <span className="flex-1 truncate text-left">{item.label}</span>
                  {item.count !== undefined && item.count > 0 && (
                    <span className="text-muted-foreground text-[11px] font-medium">
                      {item.count}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>

        {/* Connected WhatsApp Accounts */}
        {whatsappAccounts.length > 0 && (
          <div>
            <p className="text-muted-foreground px-2.5 pb-1.5 text-[10px] font-semibold tracking-wider uppercase">
              Accounts
            </p>
            <ul className="space-y-0.5">
              <li>
                <button
                  type="button"
                  onClick={() => onWaAccountChange('all')}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] transition-colors',
                    selectedWaAccountId === 'all'
                      ? 'bg-accent text-foreground font-medium'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                  )}
                >
                  <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600">
                    <MessageCircle className="size-2.5" />
                  </span>
                  <span className="flex-1 truncate text-left">All Numbers</span>
                </button>
              </li>
              {whatsappAccounts.map((acc) => {
                const active = selectedWaAccountId === acc.id;
                const count = unreadByAccount.get(acc.id);
                return (
                  <li key={acc.id}>
                    <button
                      type="button"
                      onClick={() => onWaAccountChange(acc.id)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] transition-colors',
                        active
                          ? 'bg-accent text-foreground font-medium'
                          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                      )}
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white">
                        <MessageCircle className="size-2.5" />
                      </span>
                      <span className="flex-1 truncate text-left">
                        {formatWhatsAppCompactLabel(acc)}
                      </span>
                      {count !== undefined && count > 0 && (
                        <span className="text-muted-foreground text-[11px] font-medium">
                          {count}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      {/* Bottom Connect Account CTA */}
      <div className="border-border border-t pt-2.5">
        <Link
          href="/settings?tab=whatsapp"
          className="border-border bg-background text-foreground hover:bg-muted flex w-full items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors"
        >
          <Plus className="size-3.5" />
          Connect account
        </Link>
      </div>
    </aside>
  );
}
