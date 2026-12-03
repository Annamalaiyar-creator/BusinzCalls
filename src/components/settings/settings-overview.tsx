'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { CURRENCIES } from '@/lib/currency';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';

import {
  RAIL_GROUPS,
  SECTION_META,
  SETTINGS_SECTIONS,
  type SettingsSection,
} from './settings-sections';
import { StatusDot } from './settings-chip';
import { ROLE_META } from './role-meta';

interface OverviewCounts {
  members: number | null;
  pendingInvites: number | null;
  templates: number | null;
  templatesPending: number | null;
  tags: number | null;
  customFields: number | null;
}

interface WhatsAppStatus {
  configured: boolean;
  connected: boolean;
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function SettingsOverview({
  onSelect,
}: {
  onSelect: (section: SettingsSection) => void;
}) {
  const {
    user,
    profile,
    account,
    accountId,
    accountRole,
    defaultCurrency,
    canManageMembers,
  } = useAuth();
  const { mode, theme } = useTheme();
  const t = useTranslations('Settings.overview');
  const tRoles = useTranslations('Settings.roles');
  const tSections = useTranslations('Settings.sections');
  const tGroups = useTranslations('Settings.groups');
  const tAppearance = useTranslations('Settings.appearance');

  const [counts, setCounts] = useState<OverviewCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);
  // WhatsApp status is tracked separately: its health check decrypts the
  // token and pings Meta, which is far slower than the cheap count
  // queries. Gating it independently keeps a slow/flaky Meta round-trip
  // from blanking the rest of the landing.
  const [whatsapp, setWhatsapp] = useState<WhatsAppStatus | null>(null);
  const [whatsappLoading, setWhatsappLoading] = useState(true);

  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;
    const supabase = createClient();
    const acctId = accountId;

    // Cheap counts — resolve fast, render immediately.
    (async () => {
      setCountsLoading(true);
      const [
        membersRes,
        invitesRes,
        templatesTotal,
        templatesPending,
        tagsRes,
        fieldsRes,
      ] = await Promise.allSettled([
        fetch('/api/account/members', { cache: 'no-store' }).then((r) =>
          r.json()
        ),
        canManageMembers
          ? fetch('/api/account/invitations', { cache: 'no-store' }).then((r) =>
              r.json()
            )
          : Promise.resolve(null),
        supabase
          .from('message_templates')
          .select('id', { count: 'exact', head: true })
          .eq('account_id', acctId),
        supabase
          .from('message_templates')
          .select('id', { count: 'exact', head: true })
          .eq('account_id', acctId)
          .eq('status', 'PENDING'),
        supabase
          .from('tags')
          .select('id', { count: 'exact', head: true })
          .eq('account_id', acctId),
        supabase
          .from('custom_fields')
          .select('id', { count: 'exact', head: true }),
      ]);

      if (cancelled) return;

      const members =
        membersRes.status === 'fulfilled' &&
        Array.isArray(membersRes.value?.members)
          ? membersRes.value.members.length
          : null;
      const pendingInvites =
        invitesRes.status === 'fulfilled' &&
        invitesRes.value &&
        Array.isArray(invitesRes.value.invitations)
          ? invitesRes.value.invitations.length
          : null;

      setCounts({
        members,
        pendingInvites,
        templates:
          templatesTotal.status === 'fulfilled'
            ? (templatesTotal.value.count ?? null)
            : null,
        templatesPending:
          templatesPending.status === 'fulfilled'
            ? (templatesPending.value.count ?? null)
            : null,
        tags:
          tagsRes.status === 'fulfilled' ? (tagsRes.value.count ?? null) : null,
        customFields:
          fieldsRes.status === 'fulfilled'
            ? (fieldsRes.value.count ?? null)
            : null,
      });
      setCountsLoading(false);
    })();

    // WhatsApp connection status — slower, independent.
    (async () => {
      setWhatsappLoading(true);
      const [row, health] = await Promise.allSettled([
        supabase
          .from('whatsapp_config')
          .select('phone_number_id')
          .eq('account_id', acctId)
          .maybeSingle(),
        fetch('/api/whatsapp/config', { cache: 'no-store' }).then((r) =>
          r.json()
        ),
      ]);
      if (cancelled) return;
      setWhatsapp({
        configured:
          row.status === 'fulfilled' && !!row.value.data?.phone_number_id,
        connected: health.status === 'fulfilled' && !!health.value?.connected,
      });
      setWhatsappLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id, accountId, canManageMembers]);

  const displayName = profile?.full_name || profile?.email || t('yourAccount');
  const initial = (profile?.full_name || profile?.email || 'U')
    .charAt(0)
    .toUpperCase();
  const roleMeta = accountRole ? ROLE_META[accountRole] : null;
  const RoleIcon = roleMeta?.icon;

  const currencyLabel =
    CURRENCIES.find((c) => c.code === defaultCurrency)?.label ??
    defaultCurrency;
  const themeName = tAppearance(`themes.${theme}.name`);

  // Live status per row. A failed count falls back to neutral text so one
  // bad query never blanks the list.
  const status: Partial<
    Record<SettingsSection, { loading: boolean; value: ReactNode }>
  > = {
    whatsapp: {
      loading: whatsappLoading,
      value: !whatsapp?.configured ? (
        <>
          <StatusDot tone="warn" /> {t('notSetup')}
        </>
      ) : whatsapp.connected ? (
        <>
          <StatusDot tone="ok" /> {t('connected')}
        </>
      ) : (
        <>
          <StatusDot tone="warn" /> {t('needsReconnecting')}
        </>
      ),
    },
    members: {
      loading: countsLoading,
      value:
        counts?.members == null
          ? t('viewTeamMembers')
          : `${t('membersCount', { count: counts.members })}${
              counts.pendingInvites
                ? ` · ${t('pendingInvites', { count: counts.pendingInvites })}`
                : ''
            }`,
    },
    templates: {
      loading: countsLoading,
      value:
        counts?.templates == null
          ? t('manageTemplates')
          : `${t('templatesCount', { count: counts.templates })}${
              counts.templatesPending
                ? ` · ${t('pendingReview', { count: counts.templatesPending })}`
                : ''
            }`,
    },
    deals: { loading: false, value: `${defaultCurrency} — ${currencyLabel}` },
    fields: {
      loading: countsLoading,
      value:
        counts?.tags == null && counts?.customFields == null
          ? t('tagsAndFields')
          : `${t('tagsCount', { count: counts?.tags ?? 0 })} · ${t(
              'fieldsCount',
              {
                count: counts?.customFields ?? 0,
              }
            )}`,
    },
    appearance: {
      loading: false,
      value: capitalize(
        t('appearance', {
          mode: tAppearance(`modes.${mode}`),
          theme: themeName,
        })
      ),
    },
  };

  return (
    <section className="space-y-6">
      {/* Identity */}
      <div className="bg-sidebar text-sidebar-foreground dark:border-sidebar-border flex flex-wrap items-center gap-x-5 gap-y-4 rounded-xl border border-transparent p-6 shadow-xs">
        <Avatar size="lg" className="size-16 ring-2 ring-white/20">
          {profile?.avatar_url ? (
            <AvatarImage src={profile.avatar_url} alt={displayName} />
          ) : null}
          <AvatarFallback className="bg-sidebar-primary text-sidebar-primary-foreground text-2xl font-semibold">
            {initial}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1 basis-48">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="truncate text-xl font-semibold tracking-tight">
              {displayName}
            </h2>
            {roleMeta && RoleIcon ? (
              <span className="bg-sidebar-accent inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium [&_svg]:size-3.5">
                <RoleIcon />
                {tRoles(accountRole!)}
              </span>
            ) : null}
          </div>
          <p className="text-sidebar-foreground/75 mt-1 truncate text-sm">
            {[profile?.email, account?.name].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onSelect('profile')}
          className="h-9 rounded-lg bg-white px-4 text-sm font-medium text-[oklch(0.225_0.06_264)] shadow-xs transition-colors outline-none hover:bg-white/90 focus-visible:ring-2 focus-visible:ring-white/60"
        >
          {t('editProfile')}
        </button>
      </div>

      {/* Every section, with what it's for and where it stands. */}
      {RAIL_GROUPS.filter(({ group }) => group !== 'top').map(({ group }) => (
        <div key={group}>
          <h3 className="text-foreground mb-3 text-sm font-semibold">
            {tGroups(group)}
          </h3>
          <ul className="bg-card ring-foreground/8 divide-border divide-y overflow-hidden rounded-xl shadow-xs ring-1">
            {SETTINGS_SECTIONS.filter(
              (section) => SECTION_META[section].group === group
            ).map((section) => {
              const Icon = SECTION_META[section].icon;
              const row = status[section];
              return (
                <li key={section}>
                  <button
                    type="button"
                    onClick={() => onSelect(section)}
                    className="group hover:bg-muted/60 focus-visible:bg-muted flex w-full items-center gap-4 px-5 py-4 text-left transition-colors outline-none"
                  >
                    <span className="bg-primary-soft text-primary group-hover:bg-primary group-hover:text-primary-foreground flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors">
                      <Icon className="size-[18px]" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-1 sm:flex-row sm:items-center sm:justify-between">
                      <span className="min-w-0">
                        <span className="text-foreground block text-sm font-medium">
                          {tSections(section)}
                        </span>
                        <span className="text-muted-foreground block text-sm">
                          {t(`summaries.${section}`)}
                        </span>
                      </span>
                      {row ? (
                        <span className="text-foreground/80 flex shrink-0 items-center gap-1.5 text-xs font-medium">
                          {row.loading ? (
                            <Loader2
                              className="size-3.5 animate-spin"
                              aria-label={t('loading')}
                            />
                          ) : (
                            row.value
                          )}
                        </span>
                      ) : null}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="text-muted-foreground size-4 shrink-0 transition-transform group-hover:translate-x-0.5"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}
