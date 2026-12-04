import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  logAiUsage: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  checkRateLimit: vi.fn(),
  claimIncomingAiReplyLog: vi.fn(),
  finalizeAiReplyLog: vi.fn(),
  recordAiReplyLog: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({ query: h.query }));
vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./usage', () => ({ logAiUsage: h.logAiUsage }));
vi.mock('./reply-logs', () => ({
  claimIncomingAiReplyLog: h.claimIncomingAiReplyLog,
  finalizeAiReplyLog: h.finalizeAiReplyLog,
  recordAiReplyLog: h.recordAiReplyLog,
}));
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  RATE_LIMITS: { aiAutoReplyAccount: { max: 30, windowMs: 60_000 } },
}));

import { dispatchInboundToAiReply } from './auto-reply';
import { buildSystemPrompt } from './defaults';
import { DEFAULT_APPROVED_TEST_NUMBERS } from './test-numbers';
import type { AiConfig } from './types';

function makeConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'openai/gpt-oss-20b',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'gsk_secret_test_key',
    systemPrompt: 'Help customers politely.',
    isActive: true,
    autoReplyEnabled: true,
    replyMode: 'test',
    approvedTestNumbers: ['+917092996057'],
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

const BASE_ARGS = {
  accountId: 'acc-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.in.1',
  contentType: 'text',
};

describe('Phase F — Controlled WhatsApp AI Automatic Replies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.checkRateLimit.mockReturnValue({ success: true });
    h.retrieveKnowledge.mockResolvedValue([]);
    h.loadAccountMetaCredentials.mockResolvedValue({
      phoneNumberId: 'pn-1',
      accessToken: 'meta-token',
    });
    h.sendTypingIndicator.mockResolvedValue(undefined);
    h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'wamid.out.1' });
    h.claimIncomingAiReplyLog.mockResolvedValue({
      claimed: true,
      claimId: 'claim-1',
    });
  });

  it('defaults approved test numbers to an empty list', () => {
    expect(DEFAULT_APPROVED_TEST_NUMBERS).toEqual([]);
  });

  it('sends exactly one AI reply to an approved test number and logs usage/status', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'test' }));
    h.query
      .mockResolvedValueOnce({ rows: [{ phone: '+91 70929 96057' }] }) // contact phone
      .mockResolvedValueOnce({ rows: [] }) // automations check
      .mockResolvedValueOnce({
        rows: [
          {
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            status: 'open',
            last_inbound_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ message_id: 'wamid.in.1' }] }) // hasNewerInbound
      .mockResolvedValueOnce({ rows: [{ id: 'conv-1' }] }); // claim ai_reply_count

    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Vanakkam, price enna?' },
    ]);
    h.generateReply.mockResolvedValue({
      text: 'Vanakkam! Our team will share the exact pricing shortly.',
      handoff: false,
      usage: { promptTokens: 120, completionTokens: 25, totalTokens: 145 },
    });

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.claimIncomingAiReplyLog).toHaveBeenCalledTimes(1);
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        aiGenerated: true,
      })
    );
    expect(h.finalizeAiReplyLog).toHaveBeenCalledWith(
      'claim-1',
      expect.objectContaining({
        replyStatus: 'sent',
        outgoingMessageId: 'wamid.out.1',
        provider: 'openai_compatible',
        model: 'openai/gpt-oss-20b',
        totalTokens: 145,
      })
    );
  });

  it('skips non-approved numbers in Test Mode without calling AI or sending', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'test' }));
    h.query.mockResolvedValueOnce({ rows: [{ phone: '+919876543210' }] });

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.claimIncomingAiReplyLog).not.toHaveBeenCalled();
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.recordAiReplyLog).toHaveBeenCalledWith(
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'not_in_test_numbers',
      })
    );
  });

  it('prevents concurrent duplicate replies when atomic incoming claim fails', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'live' }));
    h.query
      .mockResolvedValueOnce({ rows: [] }) // automations
      .mockResolvedValueOnce({
        rows: [
          {
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            status: 'open',
            last_inbound_at: new Date().toISOString(),
          },
        ],
      });
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Hi' },
    ]);
    h.claimIncomingAiReplyLog.mockResolvedValueOnce({
      claimed: false,
      claimId: null,
    });

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.recordAiReplyLog).toHaveBeenCalledWith(
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'duplicate_inbound',
      })
    );
  });

  it('aborts send if replyMode or takeover changes mid-flight before sending', async () => {
    h.loadAiConfig
      .mockResolvedValueOnce(makeConfig({ replyMode: 'test' }))
      .mockResolvedValueOnce(makeConfig({ replyMode: 'disabled', autoReplyEnabled: false }));
    h.query
      .mockResolvedValueOnce({ rows: [{ phone: '+917092996057' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            status: 'open',
            last_inbound_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ message_id: 'wamid.in.1' }] });
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Hi' },
    ]);
    h.generateReply.mockResolvedValue({ text: 'Reply', handoff: false });

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.finalizeAiReplyLog).toHaveBeenCalledWith(
      'claim-1',
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'pre_send_mode_disabled',
      })
    );
  });

  it('stops AI replies when human takeover is active', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'live' }));
    h.query
      .mockResolvedValueOnce({ rows: [] }) // automations
      .mockResolvedValueOnce({
        rows: [
          {
            assigned_agent_id: 'agent-1',
            ai_autoreply_disabled: true,
            ai_reply_count: 1,
            status: 'open',
          },
        ],
      });

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.recordAiReplyLog).toHaveBeenCalledWith(
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'human_takeover',
        humanTakeover: true,
      })
    );
  });

  it('sends no automatic replies when replyMode is disabled', async () => {
    h.loadAiConfig.mockResolvedValue(
      makeConfig({ replyMode: 'disabled', autoReplyEnabled: false })
    );

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.recordAiReplyLog).toHaveBeenCalledWith(
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'mode_disabled',
      })
    );
  });

  it('skips unsupported message types', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'live' }));

    await dispatchInboundToAiReply({ ...BASE_ARGS, contentType: 'image' });

    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.recordAiReplyLog).toHaveBeenCalledWith(
      expect.objectContaining({
        replyStatus: 'skipped',
        skippedReason: 'unsupported_message_type',
      })
    );
  });

  it('records failed status without sending on Groq provider error', async () => {
    h.loadAiConfig.mockResolvedValue(makeConfig({ replyMode: 'live' }));
    h.query
      .mockResolvedValueOnce({ rows: [] }) // automations
      .mockResolvedValueOnce({
        rows: [
          {
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            status: 'open',
            last_inbound_at: new Date().toISOString(),
          },
        ],
      });
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Hello' },
    ]);
    h.generateReply.mockRejectedValue(new Error('429 rate limit exceeded'));

    await dispatchInboundToAiReply(BASE_ARGS);

    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.finalizeAiReplyLog).toHaveBeenCalledWith(
      'claim-1',
      expect.objectContaining({
        replyStatus: 'failed',
        failureReason: '429 rate limit exceeded',
      })
    );
  });

  it('includes English, Tamil, Tanglish and anti-hallucination rules in system prompt', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' });
    expect(prompt).toContain('English, Tamil, and Tanglish');
    expect(prompt).toContain('never invent facts, prices, stock, quotations');
  });
});
