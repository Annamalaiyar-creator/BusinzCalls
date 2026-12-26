import { withTenantTransaction } from '@/lib/db/pool';
import { isAdminRole } from '@/lib/whatsapp/connections';
import type { DashboardOverview, OverviewRange } from './overview-utils';

export {
  DEFAULT_OVERVIEW_RANGE,
  OVERVIEW_RANGES,
  browserTimeZone,
  bucketDate,
  busiestBucket,
  busiestHours,
  compare,
  isOverviewRange,
  minutesBetween,
  needsSetup,
  parseOverviewRange,
  ratio,
  seriesValues,
  setupSteps,
  splitDuration,
  waitTone,
  type Change,
  type DashboardOverview,
  type DurationParts,
  type FailedMessage,
  type LatestBroadcast,
  type OverviewAttention,
  type OverviewCampaigns,
  type OverviewKpis,
  type OverviewPipeline,
  type OverviewRange,
  type OverviewReplies,
  type OverviewSetup,
  type OverviewVolume,
  type PipelineStageStat,
  type PipelineStats,
  type QueueItem,
  type SeriesPoint,
  type SetupStep,
  type TeamMemberStat,
  type Trend,
  type TrendTone,
  type WaitTone,
} from './overview-utils';

export async function loadOverview(
  accountId: string,
  days: OverviewRange,
  timeZone: string,
  whatsappConfigId: string | null = null,
  caller?: { userId: string; role: string }
): Promise<DashboardOverview> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const prevCutoff = new Date(
    now.getTime() - days * 2 * 86_400_000
  ).toISOString();

  const restrictToAssigned =
    !whatsappConfigId && !!caller && !isAdminRole(caller.role);

  const {
    acctRes,
    convRes,
    kpiRes,
    setupRes,
    aiRes,
    failedRes,
    queueRes,
    winRes,
    volRes,
    hourlyRes,
    pipelinesRes,
    stagesRes,
    wonRes,
    teamRes,
    tplCountsRes,
  } = await withTenantTransaction(
    { accountId, userId: caller?.userId ?? null },
    async (client) => {
      const acctR = await client.query<{ reply_target_minutes: number }>(
        `SELECT reply_target_minutes FROM public.accounts WHERE id = $1 LIMIT 1`,
        [accountId]
      );

      const convQuery = whatsappConfigId
        ? {
            sql: `SELECT
                    COUNT(*) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS waiting,
                    COUNT(*) FILTER (WHERE status = 'open' AND assigned_agent_id IS NULL)::text AS unassigned,
                    MIN(last_inbound_at) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS oldest_waiting_since
                  FROM public.conversations
                  WHERE account_id = $1 AND whatsapp_config_id = $2`,
            params: [accountId, whatsappConfigId],
          }
        : restrictToAssigned
          ? {
              sql: `SELECT
                      COUNT(*) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS waiting,
                      COUNT(*) FILTER (WHERE status = 'open' AND assigned_agent_id IS NULL)::text AS unassigned,
                      MIN(last_inbound_at) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS oldest_waiting_since
                    FROM public.conversations
                    WHERE account_id = $1
                      AND whatsapp_config_id IN (
                        SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
                        WHERE account_id = $1 AND user_id = $2
                      )`,
              params: [accountId, caller!.userId],
            }
          : {
              sql: `SELECT
                      COUNT(*) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS waiting,
                      COUNT(*) FILTER (WHERE status = 'open' AND assigned_agent_id IS NULL)::text AS unassigned,
                      MIN(last_inbound_at) FILTER (WHERE status = 'open' AND unread_count > 0)::text AS oldest_waiting_since
                    FROM public.conversations
                    WHERE account_id = $1`,
              params: [accountId],
            };
      const convR = await client.query<{
        waiting: string;
        unassigned: string;
        oldest_waiting_since: string | null;
      }>(convQuery.sql, convQuery.params);

      const kpiQuery = whatsappConfigId
        ? {
            sql: `SELECT
                    COUNT(*) FILTER (WHERE created_at >= $2)::text AS new_curr,
                    COUNT(*) FILTER (WHERE created_at >= $3 AND created_at < $2)::text AS new_prev,
                    COUNT(*) FILTER (WHERE closed_at >= $2)::text AS res_curr,
                    COUNT(*) FILTER (WHERE closed_at >= $3 AND closed_at < $2)::text AS res_prev
                  FROM public.conversations
                  WHERE account_id = $1 AND whatsapp_config_id = $4`,
            params: [accountId, cutoff, prevCutoff, whatsappConfigId],
          }
        : restrictToAssigned
          ? {
              sql: `SELECT
                      COUNT(*) FILTER (WHERE created_at >= $2)::text AS new_curr,
                      COUNT(*) FILTER (WHERE created_at >= $3 AND created_at < $2)::text AS new_prev,
                      COUNT(*) FILTER (WHERE closed_at >= $2)::text AS res_curr,
                      COUNT(*) FILTER (WHERE closed_at >= $3 AND closed_at < $2)::text AS res_prev
                    FROM public.conversations
                    WHERE account_id = $1
                      AND whatsapp_config_id IN (
                        SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
                        WHERE account_id = $1 AND user_id = $4
                      )`,
              params: [accountId, cutoff, prevCutoff, caller!.userId],
            }
          : {
              sql: `SELECT
                      COUNT(*) FILTER (WHERE created_at >= $2)::text AS new_curr,
                      COUNT(*) FILTER (WHERE created_at >= $3 AND created_at < $2)::text AS new_prev,
                      COUNT(*) FILTER (WHERE closed_at >= $2)::text AS res_curr,
                      COUNT(*) FILTER (WHERE closed_at >= $3 AND closed_at < $2)::text AS res_prev
                    FROM public.conversations
                    WHERE account_id = $1`,
              params: [accountId, cutoff, prevCutoff],
            };
      const kpiR = await client.query<{
        new_curr: string;
        new_prev: string;
        res_curr: string;
        res_prev: string;
      }>(kpiQuery.sql, kpiQuery.params);

      const setupR = await client.query<{
        has_wa: boolean;
        has_contacts: boolean;
        has_templates: boolean;
        has_convs: boolean;
        member_count: string;
      }>(
        `SELECT
           EXISTS(SELECT 1 FROM public.whatsapp_config WHERE account_id = $1 AND status = 'connected') AS has_wa,
           EXISTS(SELECT 1 FROM public.contacts WHERE account_id = $1) AS has_contacts,
           EXISTS(SELECT 1 FROM public.message_templates WHERE account_id = $1 AND upper(status) = 'APPROVED') AS has_templates,
           EXISTS(SELECT 1 FROM public.conversations WHERE account_id = $1) AS has_convs,
           (SELECT COUNT(*)::text FROM public.profiles WHERE account_id = $1) AS member_count`,
        [accountId]
      );

      const aiQuery = whatsappConfigId
        ? {
            sql: `SELECT COUNT(*)::text AS ai_replies
                  FROM public.ai_reply_logs
                  WHERE account_id = $1 AND whatsapp_config_id = $2
                    AND reply_status = 'sent' AND created_at >= $3`,
            params: [accountId, whatsappConfigId, cutoff],
          }
        : restrictToAssigned
          ? {
              sql: `SELECT COUNT(*)::text AS ai_replies
                    FROM public.ai_reply_logs
                    WHERE account_id = $1
                      AND whatsapp_config_id IN (
                        SELECT whatsapp_config_id FROM public.whatsapp_account_assignments
                        WHERE account_id = $1 AND user_id = $3
                      )
                      AND reply_status = 'sent' AND created_at >= $2`,
              params: [accountId, cutoff, caller!.userId],
            }
          : {
              sql: `SELECT COUNT(*)::text AS ai_replies
                    FROM public.ai_reply_logs
                    WHERE account_id = $1
                      AND reply_status = 'sent' AND created_at >= $2`,
              params: [accountId, cutoff],
            };
      const aiR = await client
        .query<{ ai_replies: string }>(aiQuery.sql, aiQuery.params)
        .catch(() => ({ rows: [{ ai_replies: '0' }] }));

      const waFilterSql = whatsappConfigId ? ' AND c.whatsapp_config_id = $2' : '';
      const waFilterParams = whatsappConfigId ? [accountId, whatsappConfigId] : [accountId];

      // Real failed messages (last 24h)
      const failedR = await client
        .query<{
          id: string;
          conversation_id: string;
          contact_name: string | null;
          contact_phone: string | null;
          preview: string | null;
          error_code: number | null;
          error_title: string | null;
          at: string;
        }>(
          `SELECT m.id, m.conversation_id,
                  ct.name AS contact_name, ct.phone AS contact_phone,
                  m.content_text AS preview,
                  m.error_code::int AS error_code, m.error_title,
                  m.created_at::text AS at
           FROM public.messages m
           INNER JOIN public.conversations c ON c.id = m.conversation_id
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           WHERE c.account_id = $1
             AND m.status = 'failed'
             AND m.created_at >= now() - interval '24 hours'
             ${waFilterSql}
           ORDER BY m.created_at DESC
           LIMIT 20`,
          waFilterParams
        )
        .catch(() => ({ rows: [] }));

      // Real reply queue (open + unread, longest wait first)
      const queueR = await client
        .query<{
          conversation_id: string;
          contact_name: string | null;
          contact_phone: string | null;
          preview: string | null;
          waiting_since: string;
          assigned_agent_id: string | null;
          handed_off: boolean;
        }>(
          `SELECT c.id AS conversation_id,
                  ct.name AS contact_name, ct.phone AS contact_phone,
                  c.last_message_text AS preview,
                  COALESCE(c.last_inbound_at, c.created_at)::text AS waiting_since,
                  c.assigned_agent_id,
                  COALESCE(c.human_takeover_active, false) AS handed_off
           FROM public.conversations c
           LEFT JOIN public.contacts ct ON ct.id = c.contact_id
           WHERE c.account_id = $1
             AND c.status = 'open'
             AND c.unread_count > 0
             ${waFilterSql}
           ORDER BY COALESCE(c.last_inbound_at, c.created_at) ASC
           LIMIT 10`,
          waFilterParams
        )
        .catch(() => ({ rows: [] }));

      // Real 24h reply windows closing (22h–24h since last inbound)
      const winR = await client
        .query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.conversations c
           WHERE c.account_id = $1
             AND c.last_inbound_at >= now() - interval '24 hours'
             AND c.last_inbound_at <= now() - interval '22 hours'
             ${waFilterSql}`,
          waFilterParams
        )
        .catch(() => ({ rows: [{ cnt: '0' }] }));

      // Real message volume by day/hour
      const volParams = whatsappConfigId
        ? [accountId, cutoff, whatsappConfigId]
        : [accountId, cutoff];
      const volWaClause = whatsappConfigId ? ' AND c.whatsapp_config_id = $3' : '';
      const truncUnit = days === 1 ? 'hour' : 'day';
      const volR = await client
        .query<{ bucket: string; incoming: string; outgoing: string }>(
          `SELECT date_trunc('${truncUnit}', m.created_at)::text AS bucket,
                  COUNT(*) FILTER (WHERE m.sender_type = 'customer')::text AS incoming,
                  COUNT(*) FILTER (WHERE m.sender_type <> 'customer')::text AS outgoing
           FROM public.messages m
           INNER JOIN public.conversations c ON c.id = m.conversation_id
           WHERE c.account_id = $1
             AND m.created_at >= $2::timestamptz
             ${volWaClause}
           GROUP BY 1
           ORDER BY 1 ASC`,
          volParams
        )
        .catch(() => ({ rows: [] }));

      const hourlyR = await client
        .query<{ hr: number; cnt: string }>(
          `SELECT EXTRACT(HOUR FROM m.created_at)::int AS hr,
                  COUNT(*)::text AS cnt
           FROM public.messages m
           INNER JOIN public.conversations c ON c.id = m.conversation_id
           WHERE c.account_id = $1
             AND m.created_at >= $2::timestamptz
             ${volWaClause}
           GROUP BY 1`,
          volParams
        )
        .catch(() => ({ rows: [] }));

      // Real pipelines, stages & open deal totals.
      // Scope stages to the single primary pipeline (the one with the most
      // deals, tie-broken by oldest created_at) so duplicate empty pipelines
      // never flood the dashboard with repeated "New Lead" rows.
      const pipelinesR = await client
        .query<{ id: string; name: string; deal_count: string }>(
          `SELECT p.id, p.name, COUNT(d.id)::text AS deal_count
           FROM public.pipelines p
           LEFT JOIN public.pipeline_stages ps ON ps.pipeline_id = p.id
           LEFT JOIN public.deals d ON d.stage_id = ps.id AND d.account_id = $1
           WHERE p.account_id = $1
           GROUP BY p.id, p.name, p.created_at
           ORDER BY COUNT(d.id) DESC, p.created_at ASC`,
          [accountId]
        )
        .catch(() => ({ rows: [] }));

      const primaryPipelineId = pipelinesR.rows[0]?.id ?? null;

      const stagesR = primaryPipelineId
        ? await client
            .query<{
              id: string;
              pipeline_id: string;
              name: string;
              color: string | null;
              deal_count: string;
              total_value: string;
            }>(
              `SELECT ps.id, ps.pipeline_id, ps.name, ps.color,
                      COUNT(d.id)::text AS deal_count,
                      COALESCE(SUM(d.value), 0)::text AS total_value
               FROM public.pipeline_stages ps
               LEFT JOIN public.deals d ON d.stage_id = ps.id AND d.account_id = $1
               WHERE ps.pipeline_id = $2
               GROUP BY ps.id, ps.pipeline_id, ps.name, ps.color, ps.position
               ORDER BY ps.position ASC`,
              [accountId, primaryPipelineId]
            )
            .catch(() => ({ rows: [] }))
        : { rows: [] };

      const wonR = await client
        .query<{ won_cnt: string; won_val: string }>(
          `SELECT COUNT(*)::text AS won_cnt,
                  COALESCE(SUM(d.value), 0)::text AS won_val
           FROM public.deals d
           LEFT JOIN public.pipeline_stages ps ON ps.id = d.stage_id
           WHERE d.account_id = $1
             AND d.created_at >= $2::timestamptz
             AND LOWER(COALESCE(ps.name, '')) LIKE '%won%'`,
          [accountId, cutoff]
        )
        .catch(() => ({ rows: [{ won_cnt: '0', won_val: '0' }] }));

      // Real team members + open conversations + replies in period
      const teamR = await client
        .query<{
          user_id: string;
          name: string | null;
          role: string | null;
          open_cnt: string;
          reply_cnt: string;
        }>(
          `SELECT we.user_id,
                  we.full_name AS name,
                  we.role,
                  (SELECT COUNT(*)::text FROM public.conversations c
                   WHERE c.account_id = $1 AND c.assigned_agent_id = we.user_id AND c.status = 'open') AS open_cnt,
                  (SELECT COUNT(*)::text FROM public.messages m
                   INNER JOIN public.conversations c ON c.id = m.conversation_id
                   WHERE c.account_id = $1 AND m.sender_type = 'agent'
                     AND m.created_at >= $2::timestamptz
                     AND c.assigned_agent_id = we.user_id) AS reply_cnt
           FROM public.workspace_employees we
           WHERE we.account_id = $1 AND we.is_active = true AND we.user_id IS NOT NULL
           ORDER BY we.full_name ASC
           LIMIT 10`,
          [accountId, cutoff]
        )
        .catch(() => ({ rows: [] }));

      // Real template approval counts
      const tplCountsR = await client
        .query<{ approved: string; rejected: string }>(
          `SELECT
             COUNT(*) FILTER (WHERE UPPER(status) = 'APPROVED')::text AS approved,
             COUNT(*) FILTER (WHERE UPPER(status) = 'REJECTED')::text AS rejected
           FROM public.message_templates
           WHERE account_id = $1`,
          [accountId]
        )
        .catch(() => ({ rows: [{ approved: '0', rejected: '0' }] }));

      return {
        acctRes: acctR,
        convRes: convR,
        kpiRes: kpiR,
        setupRes: setupR,
        aiRes: aiR,
        failedRes: failedR,
        queueRes: queueR,
        winRes: winR,
        volRes: volR,
        hourlyRes: hourlyR,
        pipelinesRes: pipelinesR,
        stagesRes: stagesR,
        wonRes: wonR,
        teamRes: teamR,
        tplCountsRes: tplCountsR,
      };
    }
  );

  const acct = acctRes.rows[0];
  const conv = convRes.rows[0];
  const kpi = kpiRes.rows[0];
  const setup = setupRes.rows[0];
  const aiReplies = Number(aiRes.rows[0]?.ai_replies ?? 0);
  const hourly = new Array(24).fill(0);
  for (const h of hourlyRes.rows) {
    if (h.hr >= 0 && h.hr < 24) hourly[h.hr] = Number(h.cnt ?? 0);
  }
  const tplCounts = tplCountsRes.rows[0];
  const wonRow = wonRes.rows[0];
  const replyTarget = acct?.reply_target_minutes ?? 5;

  const failedMessages = failedRes.rows.map((f) => ({
    id: f.id,
    conversationId: f.conversation_id,
    contactName: f.contact_name,
    contactPhone: f.contact_phone,
    preview: f.preview,
    errorCode: f.error_code,
    errorTitle: f.error_title,
    at: f.at,
  }));

  const queue = queueRes.rows.map((q) => {
    const ws = new Date(q.waiting_since);
    const closes = new Date(ws.getTime() + 24 * 3_600_000).toISOString();
    return {
      conversationId: q.conversation_id,
      contactName: q.contact_name,
      contactPhone: q.contact_phone,
      avatarUrl: null,
      preview: q.preview,
      waitingSince: q.waiting_since,
      windowClosesAt: closes,
      assignedAgentId: q.assigned_agent_id,
      handedOff: q.handed_off,
    };
  });

  const waitingOverTarget = queue.filter(
    (q) => (now.getTime() - new Date(q.waitingSince).getTime()) / 60_000 > replyTarget
  ).length;

  return {
    generatedAt: now.toISOString(),
    timeZone: timeZone || 'UTC',
    days,
    unit: days === 1 ? 'hour' : 'day',
    periodStart: cutoff,
    previousStart: prevCutoff,
    previousEnd: cutoff,
    replyTargetMinutes: replyTarget,
    attention: {
      waiting: Number(conv?.waiting ?? 0),
      oldestWaitingSince: conv?.oldest_waiting_since ?? null,
      waitingOverTarget,
      unassigned: Number(conv?.unassigned ?? 0),
      windowsClosing: Number(winRes.rows[0]?.cnt ?? 0),
      failed: failedMessages.length,
      failedMessages,
      queue,
    },
    replies: {
      medianHuman: null,
      medianHumanPrevious: null,
      team: teamRes.rows.map((tm) => ({
        userId: tm.user_id,
        name: tm.name,
        avatarUrl: null,
        role: tm.role,
        presence: null,
        lastSeenAt: null,
        open: Number(tm.open_cnt ?? 0),
        replies: Number(tm.reply_cnt ?? 0),
        medianMinutes: null,
      })),
      ai: { replies: aiReplies, medianMinutes: null },
    },
    volume: {
      series: volRes.rows.map((v) => ({
        t: v.bucket,
        incoming: Number(v.incoming ?? 0),
        outgoing: Number(v.outgoing ?? 0),
        newConversations: 0,
        resolved: 0,
        dealsWon: 0,
      })),
      hourly,
    },
    kpis: {
      newConversations: Number(kpi?.new_curr ?? 0),
      newConversationsPrevious: Number(kpi?.new_prev ?? 0),
      resolved: Number(kpi?.res_curr ?? 0),
      resolvedPrevious: Number(kpi?.res_prev ?? 0),
      dealsWon: Number(wonRow?.won_cnt ?? 0),
      dealsWonPrevious: 0,
      dealsWonValue: Number(wonRow?.won_val ?? 0),
      broadcastDelivered: 0,
      broadcastRead: 0,
      broadcastDeliveredPrevious: 0,
      broadcastReadPrevious: 0,
    },
    pipeline: {
      pipelines: pipelinesRes.rows,
      stages: stagesRes.rows.map((s) => ({
        id: s.id,
        pipelineId: s.pipeline_id,
        name: s.name,
        color: s.color || '#2563EB',
        dealCount: Number(s.deal_count ?? 0),
        totalValue: Number(s.total_value ?? 0),
      })),
      stats: pipelinesRes.rows.map((p) => ({
        pipelineId: p.id,
        won: Number(wonRow?.won_cnt ?? 0),
        lost: 0,
        avgDaysToWin: null,
        idleDeals: 0,
      })),
    },
    campaigns: {
      latestBroadcast: null,
      automationRuns: 0,
      automationFailed: 0,
      flowFailed: 0,
      topFailingFlow: null,
      templatesApproved: Number(tplCounts?.approved ?? 0),
      templatesRejected: Number(tplCounts?.rejected ?? 0),
    },
    setup: {
      whatsappConnected: Boolean(setup?.has_wa),
      hasContacts: Boolean(setup?.has_contacts),
      hasApprovedTemplate: Boolean(setup?.has_templates),
      hasConversations: Boolean(setup?.has_convs),
      memberCount: Number(setup?.member_count ?? 1),
    },
  };
}



