'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  matchesContactFilters,
  normalizeConversations,
} from '@/lib/inbox/conversations';
import { applyInboxFilter, type InboxFilter } from '@/lib/inbox/inbox-filters';
import { formatWhatsAppCompactLabel } from '@/lib/whatsapp/connection-label';
import { cn } from '@/lib/utils';
import type { Conversation, ConversationStatus, Tag } from '@/types';
import {
  Search,
  ChevronDown,
  Mail,
  Pin,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { format, isToday, isYesterday } from 'date-fns';
import { useLocale, useTranslations } from 'next-intl';
import { getDateLocale } from '@/i18n/date-locale';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  initialFilter?: InboxFilter;
  filter?: InboxFilter;
  onFilterChange?: (filter: InboxFilter) => void;
  whatsappAccounts?: Array<{
    id: string;
    display_name: string | null;
    display_phone_number: string | null;
    phone_number_id: string;
    is_default: boolean;
  }>;
  selectedWaAccountId?: string;
  onWaAccountChange?: (id: string) => void;
}

const STATUS_DOT_COLORS: Record<ConversationStatus, string> = {
  open: 'bg-emerald-500',
  pending: 'bg-amber-400',
  closed: 'bg-rose-500',
};

const AVATAR_TONES = [
  'bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-200',
  'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-200',
  'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-200',
  'bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-200',
  'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-200',
  'bg-cyan-100 text-cyan-700 dark:bg-cyan-500/20 dark:text-cyan-200',
];

function getAvatarTone(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

const PINNED_STORAGE_KEY = 'callz:inbox:pinned-conversations';

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
  initialFilter = 'all',
  filter: controlledFilter,
  onFilterChange,
  whatsappAccounts = [],
  selectedWaAccountId = 'all',
  onWaAccountChange,
}: ConversationListProps) {
  const t = useTranslations('Inbox.conversationList');

  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(
    () => [
      { label: t('filterAll'), value: 'all' },
      { label: t('filterUnread'), value: 'unread' },
      { label: t('filterWaiting'), value: 'waiting' },
      { label: t('filterUnassigned'), value: 'unassigned' },
      { label: t('filterExpiring'), value: 'expiring' },
      { label: t('filterOpen'), value: 'open' },
      { label: t('filterPending'), value: 'pending' },
      { label: t('filterClosed'), value: 'closed' },
    ],
    [t]
  );

  const [search, setSearch] = useState('');
  const [internalFilter, setInternalFilter] =
    useState<InboxFilter>(initialFilter);
  const filter = controlledFilter ?? internalFilter;
  const setFilter = useCallback(
    (next: InboxFilter) => {
      setInternalFilter(next);
      onFilterChange?.(next);
    },
    [onFilterChange]
  );
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const [loading, setLoading] = useState(true);
  const [showFilters, setShowFilters] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(PINNED_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setPinnedIds(parsed);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const togglePin = useCallback((id: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(id)
        ? prev.filter((item) => item !== id)
        : [id, ...prev];
      try {
        localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const qs =
        selectedWaAccountId && selectedWaAccountId !== 'all'
          ? `?whatsapp_config_id=${encodeURIComponent(selectedWaAccountId)}`
          : '';
      const res = await fetch(`/api/inbox/conversations${qs}`, {
        cache: 'no-store',
      });
      if (cancelled) return;

      if (!res.ok) {
        setLoading(false);
        return;
      }

      const body = (await res.json()) as {
        conversations?: Parameters<typeof normalizeConversations>[0];
      };
      onConversationsLoadedRef.current(
        normalizeConversations(body.conversations ?? [])
      );
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [resyncToken, selectedWaAccountId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch('/api/account/tags', { cache: 'no-store' });
      if (cancelled || !res.ok) return;
      const body = (await res.json()) as { tags?: Tag[] };
      if (!cancelled && body.tags) setTags(body.tags);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const filtered = useMemo(() => {
    let result = applyInboxFilter(conversations, filter, now);

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? '';
        const phone = c.contact?.phone?.toLowerCase() ?? '';
        const lastMsg = c.last_message_text?.toLowerCase() ?? '';
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    return result;
  }, [conversations, filter, now, search, selectedTagIds, selectedCompany]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = () => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  };

  const hasContactFilters =
    selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);
  const unreadTotal = useMemo(
    () => conversations.filter((c) => c.unread_count > 0).length,
    [conversations]
  );

  const pinnedConversations = useMemo(
    () => filtered.filter((c) => pinnedIds.includes(c.id)),
    [filtered, pinnedIds]
  );

  const unpinnedConversations = useMemo(
    () => filtered.filter((c) => !pinnedIds.includes(c.id)),
    [filtered, pinnedIds]
  );

  const activeFilterCount =
    (filter !== 'all' ? 1 : 0) +
    (selectedWaAccountId !== 'all' ? 1 : 0) +
    selectedTagIds.length +
    (selectedCompany ? 1 : 0);

  return (
    <div className="bg-card flex h-full w-full flex-col lg:w-[320px]">
      {/* Header matching reference Messages design */}
      <div className="shrink-0 space-y-2.5 px-4 pt-4 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-foreground text-[18px] leading-none font-semibold tracking-tight">
            Messages
          </h2>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setFilter(filter === 'unread' ? 'all' : 'unread')}
              title={filter === 'unread' ? 'Show all messages' : 'Show unread messages'}
              aria-label="Toggle unread filter"
              className={cn(
                'relative flex size-8 items-center justify-center rounded-lg transition-colors',
                filter === 'unread'
                  ? 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              )}
            >
              <Mail className="size-[17px]" strokeWidth={1.75} />
              {unreadTotal > 0 && (
                <span className="ring-card absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] font-semibold text-white ring-2">
                  {unreadTotal > 9 ? '9+' : unreadTotal}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              title="Filters"
              aria-label="Toggle filters"
              className={cn(
                'relative flex size-8 items-center justify-center rounded-lg transition-colors',
                showFilters || activeFilterCount > 0
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
              )}
            >
              <SlidersHorizontal className="size-[16px]" strokeWidth={1.75} />
              {activeFilterCount > 0 && !showFilters && (
                <span className="bg-primary ring-card absolute top-1 right-1 size-2 rounded-full ring-2" />
              )}
            </button>
          </div>
        </div>

        <div className="relative">
          <Search className="text-muted-foreground absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t('searchPlaceholder')}
            className="border-border/60 bg-muted/45 text-foreground placeholder:text-muted-foreground/80 focus-visible:border-border h-9 rounded-xl pl-9 text-[13px]"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear search"
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 -translate-y-1/2"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        {/* Collapsible filter bar */}
        {showFilters && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <DropdownMenu>
              <DropdownMenuTrigger className="border-border/60 bg-muted/40 text-foreground hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-lg border px-2 text-xs">
                {activeFilter?.label ?? t('filterAll')}
                <ChevronDown className="h-3 w-3 opacity-60" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="border-border bg-popover"
              >
                {FILTER_OPTIONS.map((opt) => (
                  <DropdownMenuItem
                    key={opt.value}
                    onClick={() => setFilter(opt.value)}
                    className={cn(
                      'text-sm',
                      filter === opt.value
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    )}
                  >
                    {opt.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {whatsappAccounts.length > 0 && onWaAccountChange && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={cn(
                    'border-border/60 bg-muted/40 hover:bg-muted inline-flex h-7 max-w-[140px] items-center justify-center gap-1 rounded-lg border px-2 text-xs',
                    selectedWaAccountId !== 'all'
                      ? 'text-primary'
                      : 'text-foreground'
                  )}
                >
                  <span className="truncate">
                    {selectedWaAccountId === 'all'
                      ? 'All Numbers'
                      : formatWhatsAppCompactLabel(
                          whatsappAccounts.find(
                            (a) => a.id === selectedWaAccountId
                          ) ?? {}
                        )}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="border-border bg-popover max-h-64 w-56"
                >
                  <DropdownMenuItem
                    onClick={() => onWaAccountChange('all')}
                    className={cn(
                      'text-sm',
                      selectedWaAccountId === 'all'
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    )}
                  >
                    All WhatsApp Numbers
                  </DropdownMenuItem>
                  {whatsappAccounts.map((acc) => (
                    <DropdownMenuItem
                      key={acc.id}
                      onClick={() => onWaAccountChange(acc.id)}
                      className={cn(
                        'text-sm',
                        selectedWaAccountId === acc.id
                          ? 'text-primary'
                          : 'text-popover-foreground'
                      )}
                    >
                      <span className="truncate">
                        {formatWhatsAppCompactLabel(acc)}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {tags.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={cn(
                    'border-border/60 bg-muted/40 hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-lg border px-2 text-xs',
                    selectedTagIds.length > 0
                      ? 'text-primary'
                      : 'text-foreground'
                  )}
                >
                  {t('tags')}
                  {selectedTagIds.length > 0 && (
                    <span className="bg-primary text-primary-foreground flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold">
                      {selectedTagIds.length}
                    </span>
                  )}
                  <ChevronDown className="h-3 w-3 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="border-border bg-popover max-h-64 w-56"
                >
                  {tags.map((t) => (
                    <DropdownMenuCheckboxItem
                      key={t.id}
                      checked={selectedTagIds.includes(t.id)}
                      onCheckedChange={() => toggleTag(t.id)}
                      className="text-popover-foreground text-sm"
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: t.color }}
                        />
                        <span className="truncate">{t.name}</span>
                      </span>
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {companies.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={cn(
                    'border-border/60 bg-muted/40 hover:bg-muted inline-flex h-7 max-w-40 items-center justify-center gap-1 rounded-lg border px-2 text-xs',
                    selectedCompany ? 'text-primary' : 'text-foreground'
                  )}
                >
                  <span className="truncate">
                    {selectedCompany ?? t('company')}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="border-border bg-popover max-h-64 w-56"
                >
                  <DropdownMenuItem
                    onClick={() => setSelectedCompany(null)}
                    className={cn(
                      'text-sm',
                      selectedCompany === null
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    )}
                  >
                    {t('allCompanies')}
                  </DropdownMenuItem>
                  {companies.map((co) => (
                    <DropdownMenuItem
                      key={co}
                      onClick={() => setSelectedCompany(co)}
                      className={cn(
                        'text-sm',
                        selectedCompany === co
                          ? 'text-primary'
                          : 'text-popover-foreground'
                      )}
                    >
                      <span className="truncate">{co}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="bg-muted text-foreground hover:bg-muted/70 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{
                      backgroundColor: tag?.color ?? 'var(--muted-foreground)',
                    }}
                  />
                  <span className="max-w-24 truncate">
                    {tag?.name ?? t('tags')}
                  </span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="bg-muted text-foreground hover:bg-muted/70 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="text-muted-foreground hover:text-foreground px-1 text-[11px]"
            >
              {t('clearAll')}
            </button>
          </div>
        )}
      </div>

      {/* Sectioned floating conversation rows */}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="border-primary h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="text-muted-foreground text-sm">
              {t('noConversations')}
            </p>
          </div>
        ) : (
          <div className="space-y-3 px-2.5 pb-4">
            {pinnedConversations.length > 0 && (
              <div>
                <p className="text-muted-foreground/75 px-2.5 pt-1 pb-1.5 text-[11px] font-medium">
                  Pinned Messages
                </p>
                <div className="flex flex-col gap-0.5">
                  {pinnedConversations.map((conv) => (
                    <ConversationItem
                      key={conv.id}
                      conversation={conv}
                      isActive={conv.id === activeConversationId}
                      isPinned
                      onTogglePin={togglePin}
                      onSelect={handleSelect}
                      t={t}
                    />
                  ))}
                </div>
              </div>
            )}

            <div>
              <p className="text-muted-foreground/75 px-2.5 pt-1 pb-1.5 text-[11px] font-medium">
                {filter === 'all'
                  ? 'All Messages'
                  : activeFilter?.label ?? 'Messages'}
              </p>
              <div className="flex flex-col gap-0.5">
                {unpinnedConversations.map((conv) => (
                  <ConversationItem
                    key={conv.id}
                    conversation={conv}
                    isActive={conv.id === activeConversationId}
                    isPinned={false}
                    onTogglePin={togglePin}
                    onSelect={handleSelect}
                    t={t}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  isPinned: boolean;
  onTogglePin: (id: string) => void;
  onSelect: (conversation: Conversation) => void;
  t: ReturnType<typeof useTranslations>;
}

function ConversationItem({
  conversation,
  isActive,
  isPinned,
  onTogglePin,
  onSelect,
  t,
}: ConversationItemProps) {
  const dateLocale = getDateLocale(useLocale());
  const contact = conversation.contact;
  const displayName = contact?.name || contact?.phone || t('unknown');
  const initials = displayName.charAt(0).toUpperCase();

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeLabel = useMemo(() => {
    if (!conversation.last_message_at) return '';
    const d = new Date(conversation.last_message_at);
    if (Number.isNaN(d.getTime())) return '';
    if (isToday(d)) return format(d, 'HH:mm a', { locale: dateLocale });
    if (isYesterday(d)) return 'Yesterday';
    return format(d, 'dd MMM', { locale: dateLocale });
  }, [conversation.last_message_at, dateLocale]);

  const isUnread = conversation.unread_count > 0;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick();
        }
      }}
      className={cn(
        'group relative flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors outline-none',
        isActive
          ? 'bg-muted/80 dark:bg-muted/60'
          : 'hover:bg-muted/45'
      )}
    >
      {/* Avatar with top-right status dot */}
      <div className="relative shrink-0">
        <div
          className={cn(
            'flex size-10 items-center justify-center rounded-full text-sm font-semibold',
            getAvatarTone(contact?.id || displayName)
          )}
        >
          {contact?.avatar_url ? (
            <img
              src={contact.avatar_url}
              alt={displayName}
              className="size-10 rounded-full object-cover"
            />
          ) : (
            initials
          )}
        </div>
        <span
          title={conversation.status}
          className={cn(
            'ring-card absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2',
            STATUS_DOT_COLORS[conversation.status]
          )}
        />
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span
            className={cn(
              'text-foreground truncate text-[13.5px] leading-snug',
              isActive || isUnread ? 'font-semibold' : 'font-medium'
            )}
          >
            {displayName}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(conversation.id);
              }}
              title={isPinned ? 'Unpin conversation' : 'Pin conversation'}
              aria-label={isPinned ? 'Unpin conversation' : 'Pin conversation'}
              className={cn(
                'text-muted-foreground hover:text-foreground transition-opacity',
                isPinned
                  ? 'opacity-80'
                  : 'opacity-0 group-hover:opacity-60 hover:!opacity-100'
              )}
            >
              <Pin className="size-3" strokeWidth={1.75} />
            </button>
            <span className="text-muted-foreground/85 text-[11px] tabular-nums">
              {timeLabel}
            </span>
          </div>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p
            className={cn(
              'truncate text-[12.5px] leading-snug',
              isUnread ? 'text-foreground/85 font-medium' : 'text-muted-foreground'
            )}
          >
            {conversation.last_message_text || t('noMessagesYet')}
          </p>
          {isUnread && (
            <span
              aria-label={`${conversation.unread_count} unread`}
              className="size-2 shrink-0 rounded-full bg-blue-600"
            />
          )}
        </div>
      </div>
    </div>
  );
}
