import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

const {
  computeAiResumeAt,
  deriveConversationAiState,
  isHistoricalOrStaleEcho,
  activateHumanTakeover,
  evaluateAndApplyAutoResume,
  resumeAiForConversation,
} = await import('./takeover');

const { processBusinessEcho } = await import('@/lib/whatsapp/business-echo');

describe('Intelligent Human Takeover & Auto-Resume', () => {
  beforeEach(() => {
    h.query.mockReset();
    h.withTenantTransaction.mockReset();
  });

  it('distinguishes all 4 AI control states accurately', () => {
    expect(deriveConversationAiState({ globalReplyMode: 'disabled' })).toBe('ai_disabled');
    expect(deriveConversationAiState({ numberControlMode: 'ai_disabled' })).toBe('ai_disabled');
    expect(deriveConversationAiState({ humanTakeoverActive: true })).toBe('human_active');
    expect(deriveConversationAiState({ manualPause: true })).toBe('human_active');
    expect(deriveConversationAiState({ numberControlMode: 'draft_only' })).toBe('draft_only');
    expect(deriveConversationAiState({ conversationControlMode: 'draft_only' })).toBe('draft_only');
    expect(deriveConversationAiState({ globalReplyMode: 'live' })).toBe('ai_active');
  });

  it('distinguishes historical sync and out-of-order echoes from valid delayed live human replies', () => {
    // 1. Historical sync (predates WhatsApp connection's connected_at) -> rejected
    expect(
      isHistoricalOrStaleEcho({
        sentAtIso: '2026-12-07T10:00:00.000Z',
        connectedAtIso: '2026-12-07T11:00:00.000Z',
      })
    ).toBe(true);

    // 2. Out-of-order echo from before an explicit AI resume -> rejected (never re-pauses AI)
    expect(
      isHistoricalOrStaleEcho({
        sentAtIso: '2026-12-07T11:55:00.000Z',
        connectedAtIso: '2026-12-07T10:00:00.000Z',
        lastAiResumedAtIso: '2026-12-07T11:58:00.000Z',
      })
    ).toBe(true);

    // 3. Out-of-order echo older than lastHumanReplyAt -> rejected
    expect(
      isHistoricalOrStaleEcho({
        sentAtIso: '2026-12-07T11:58:00.000Z',
        lastHumanReplyAt: '2026-12-07T11:59:00.000Z',
      })
    ).toBe(true);

    // 4. Genuine delayed live human reply (e.g. webhook delayed by 20 minutes) -> accepted!
    expect(
      isHistoricalOrStaleEcho({
        sentAtIso: '2026-12-07T11:40:00.000Z',
        connectedAtIso: '2026-12-07T10:00:00.000Z',
        now: new Date('2026-12-07T12:00:00.000Z'),
      })
    ).toBe(false);
  });

  it('activates human takeover, cancels queued AI replies, and does not guess employee identity on smb_message_echoes', async () => {
    const clientQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        clientQueries.push({ sql, params });
        if (sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: 'conv-1',
                whatsapp_config_id: 'wa-1',
                human_takeover_active: false,
                ai_autoreply_disabled: false,
                manual_pause: false,
                escalation_locked: false,
              },
            ],
          };
        }
        if (sql.includes('FROM public.ai_configs')) {
          return { rows: [{ auto_resume_minutes: 30 }] };
        }
        if (sql.includes('UPDATE public.ai_request_queue')) {
          return { rowCount: 2, rows: [] };
        }
        return { rows: [], rowCount: 1 };
      }),
    };

    h.withTenantTransaction.mockImplementation(async (_ctx, fn) => fn(mockClient));

    h.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.contacts')) return { rows: [{ id: 'contact-1' }] };
      if (sql.includes('FROM public.conversations')) {
        return { rows: [{ id: 'conv-1', last_human_reply_at: null }] };
      }
      if (sql.includes('INSERT INTO public.messages')) {
        return { rows: [{ id: 'msg-1' }] };
      }
      return { rows: [] };
    });

    const now = new Date('2026-12-07T12:00:00.000Z');
    const result = await processBusinessEcho(
      {
        id: 'wamid.echo-1',
        to: '919876543210',
        timestamp: String(Math.floor(now.getTime() / 1000)),
        type: 'text',
        text: { body: 'Hi, I am handling your order personally.' },
      },
      'acct-1',
      'owner-1',
      'wa-1',
      { now }
    );

    expect(result.status).toBe('takeover_activated');
    expect(result.conversationId).toBe('conv-1');
    expect(result.cancelledQueued).toBe(2);
    expect(result.aiResumeAt).toBe('2026-12-07T12:30:00.000Z');

    // Verify actorUserId is null (echoes only identify business number, not employee)
    const convUpdate = clientQueries.find((q) =>
      q.sql.includes('SET human_takeover_active = true')
    );
    expect(convUpdate).toBeDefined();
    expect(convUpdate?.params[3]).toBeNull();
  });

  it('ignores duplicate or Cloud-API-already-stored message echoes without triggering takeover', async () => {
    h.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.contacts')) return { rows: [{ id: 'contact-1' }] };
      if (sql.includes('FROM public.conversations')) {
        return { rows: [{ id: 'conv-1', last_human_reply_at: null }] };
      }
      if (sql.includes('INSERT INTO public.messages')) {
        // ON CONFLICT DO NOTHING returns 0 rows
        return { rows: [] };
      }
      return { rows: [] };
    });

    const result = await processBusinessEcho(
      {
        id: 'wamid.already-sent-by-ai',
        to: '919876543210',
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: 'Hello!' },
      },
      'acct-1',
      'owner-1',
      'wa-1'
    );

    expect(result.status).toBe('ignored_duplicate_or_api_message');
    expect(h.withTenantTransaction).not.toHaveBeenCalled();
  });

  it('extends inactivity timer on repeated human replies', async () => {
    const t1 = new Date('2026-12-07T12:00:00.000Z');
    const t2 = new Date('2026-12-07T12:10:00.000Z');
    expect(computeAiResumeAt(30, t1)).toBe('2026-12-07T12:30:00.000Z');

    const mockClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FOR UPDATE')) {
          return {
            rows: [
              {
                id: 'conv-1',
                whatsapp_config_id: 'wa-1',
                human_takeover_active: true,
                ai_autoreply_disabled: true,
                manual_pause: false,
                escalation_locked: false,
              },
            ],
          };
        }
        if (sql.includes('FROM public.ai_configs')) {
          return { rows: [{ auto_resume_minutes: 30 }] };
        }
        return { rows: [], rowCount: 1 };
      }),
    };
    h.withTenantTransaction.mockImplementation(async (_ctx, fn) => fn(mockClient));

    const res = await activateHumanTakeover({
      accountId: 'acct-1',
      conversationId: 'conv-1',
      source: 'whatsapp_business_app',
      sentAtIso: t2.toISOString(),
    });

    expect(res.extended).toBe(true);
    expect(res.aiResumeAt).toBe('2026-12-07T12:40:00.000Z');
  });

  it('auto-resumes after inactivity expires, but NEVER overrides manual pause, escalation, opt-out, or owner-disabled AI', async () => {
    const setupEvalRow = (overrides: Record<string, unknown>) => {
      const mockClient = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('FOR UPDATE OF c')) {
            return {
              rows: [
                {
                  human_takeover_active: true,
                  ai_autoreply_disabled: true,
                  manual_pause: false,
                  escalation_locked: false,
                  ai_handover_reason: null,
                  ai_resume_at: '2026-12-07T12:00:00.000Z',
                  whatsapp_config_id: 'wa-1',
                  contact_opted_out: false,
                  global_reply_mode: 'live',
                  global_control_mode: 'ai_active',
                  number_control_mode: 'ai_active',
                  ...overrides,
                },
              ],
            };
          }
          if (sql.includes('UPDATE public.conversations')) {
            return { rows: [{ whatsapp_config_id: 'wa-1' }] };
          }
          return { rows: [] };
        }),
      };
      h.withTenantTransaction.mockImplementation(async (_ctx, fn) => fn(mockClient));
    };

    const afterExpiry = new Date('2026-12-07T12:05:00.000Z');

    setupEvalRow({ manual_pause: true });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'manual_pause_locked' });

    setupEvalRow({ escalation_locked: true });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'escalation_locked' });

    setupEvalRow({ contact_opted_out: true });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'customer_opted_out' });

    setupEvalRow({ global_reply_mode: 'disabled' });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'owner_disabled_ai' });

    setupEvalRow({ number_control_mode: 'ai_disabled' });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'owner_disabled_ai' });

    setupEvalRow({ agent_is_active: false });
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: false, reason: 'disabled_agent' });

    setupEvalRow({});
    expect(
      await evaluateAndApplyAutoResume({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        now: afterExpiry,
      })
    ).toEqual({ resumed: true, reason: 'inactivity_timer_elapsed' });
  });

  it('supports manual resume and clears manual_pause and escalation_locked', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('UPDATE public.conversations')) {
          return { rows: [{ whatsapp_config_id: 'wa-1' }] };
        }
        return { rows: [] };
      }),
    };
    h.withTenantTransaction.mockImplementation(async (_ctx, fn) => fn(mockClient));

    const ok = await resumeAiForConversation({
      accountId: 'acct-1',
      conversationId: 'conv-1',
      actorUserId: 'emp-1',
    });
    expect(ok).toBe(true);
    expect(queries.some((q) => q.sql.includes('manual_pause = false'))).toBe(true);
    expect(queries.some((q) => q.params.includes('manual_resume'))).toBe(true);
  });
});
