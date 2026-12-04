import { query } from '@/lib/db/pool';
import { groupInboundMessages } from './activity-grouping';
import type { ActivityItem } from './types';
import { getT } from '@/lib/i18n/translate';

const BROADCAST_STATUS_KEYS = new Set([
  'draft',
  'scheduled',
  'sending',
  'sent',
  'failed',
]);

export async function loadActivity(
  accountId: string,
  limit = 20
): Promise<ActivityItem[]> {
  const [msgs, contacts, deals, broadcasts, autoLogs] = await Promise.all([
    query<{
      id: string;
      created_at: string;
      conversation_id: string;
      contact_name: string | null;
      contact_phone: string | null;
    }>(
      `SELECT m.id, m.created_at::text AS created_at, m.conversation_id,
              ct.name AS contact_name, ct.phone AS contact_phone
       FROM public.messages m
       INNER JOIN public.conversations c ON c.id = m.conversation_id
       LEFT JOIN public.contacts ct ON ct.id = c.contact_id
       WHERE c.account_id = $1 AND m.sender_type = 'customer'
       ORDER BY m.created_at DESC
       LIMIT 40`,
      [accountId]
    ),
    query<{
      id: string;
      name: string | null;
      phone: string;
      created_at: string;
    }>(
      `SELECT id, name, phone, created_at::text AS created_at
       FROM public.contacts
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [accountId]
    ),
    query<{
      id: string;
      title: string;
      updated_at: string;
      stage_name: string | null;
    }>(
      `SELECT d.id, d.title, d.updated_at::text AS updated_at, ps.name AS stage_name
       FROM public.deals d
       LEFT JOIN public.pipeline_stages ps ON ps.id = d.stage_id
       WHERE d.account_id = $1
       ORDER BY d.updated_at DESC
       LIMIT 10`,
      [accountId]
    ),
    query<{
      id: string;
      name: string;
      status: string;
      total_recipients: number;
      created_at: string;
    }>(
      `SELECT id, name, status, total_recipients, created_at::text AS created_at
       FROM public.broadcasts
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 5`,
      [accountId]
    ),
    query<{
      id: string;
      trigger_event: string;
      status: string;
      created_at: string;
      automation_name: string | null;
      contact_name: string | null;
      contact_phone: string | null;
    }>(
      `SELECT al.id, al.trigger_event, al.status, al.created_at::text AS created_at,
              a.name AS automation_name, ct.name AS contact_name, ct.phone AS contact_phone
       FROM public.automation_logs al
       LEFT JOIN public.automations a ON a.id = al.automation_id
       LEFT JOIN public.contacts ct ON ct.id = al.contact_id
       WHERE al.account_id = $1
       ORDER BY al.created_at DESC
       LIMIT 10`,
      [accountId]
    ),
  ]);

  const items: ActivityItem[] = [];
  const t = getT('Dashboard.activityFeed.items');

  const grouped = groupInboundMessages(
    msgs.rows.map((m) => ({
      id: m.id,
      conversationId: m.conversation_id,
      who: m.contact_name || m.contact_phone || t('unknown'),
      at: m.created_at,
    }))
  );

  for (const g of grouped) {
    items.push({
      id: `msg-${g.id}`,
      kind: 'message',
      text:
        g.count > 1
          ? t('newMessages', { who: g.who, count: g.count })
          : t('newMessage', { who: g.who }),
      at: g.at,
      href: `/inbox?c=${g.conversationId}`,
    });
  }

  for (const c of contacts.rows) {
    items.push({
      id: `contact-${c.id}`,
      kind: 'contact',
      text: t('newContact', { name: c.name || c.phone }),
      at: c.created_at,
      href: '/contacts',
    });
  }

  for (const d of deals.rows) {
    items.push({
      id: `deal-${d.id}`,
      kind: 'deal',
      text: d.stage_name
        ? t('dealInStage', { title: d.title, stage: d.stage_name })
        : t('dealUpdated', { title: d.title }),
      at: d.updated_at,
      href: '/pipelines',
    });
  }

  for (const b of broadcasts.rows) {
    const count = String(b.total_recipients);
    const status = BROADCAST_STATUS_KEYS.has(b.status)
      ? t(`broadcastStatusNames.${b.status}`)
      : b.status;
    items.push({
      id: `broadcast-${b.id}`,
      kind: 'broadcast',
      text:
        b.status === 'sent'
          ? t('broadcastSent', { name: b.name, count })
          : t('broadcastStatus', { name: b.name, status, count }),
      at: b.created_at,
      href: '/broadcasts',
    });
  }

  for (const l of autoLogs.rows) {
    const who = l.contact_name || l.contact_phone || t('aContact');
    const autoName = l.automation_name || t('automationFallback');
    items.push({
      id: `auto-${l.id}`,
      kind: 'automation',
      text: t(
        l.status === 'failed' ? 'automationFailed' : 'automationTriggered',
        { name: autoName, who }
      ),
      at: l.created_at,
    });
  }

  return items
    .sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : 0))
    .slice(0, limit);
}
