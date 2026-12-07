import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiConfig } from './types';

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  query: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    latestInbound: [] as { message_id: string }[],
    sqlCalls: [] as { sql: string; params: unknown[] }[],
  },
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./usage', () => ({ logAiUsage: vi.fn(async () => undefined) }));
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}));
vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: vi.fn(
    async (
      _ctx: { accountId: string; userId?: string | null },
      fn: (client: { query: typeof h.query }) => Promise<unknown>
    ) => fn({ query: h.query })
  ),
}));

import { dispatchInboundToAiReply } from './auto-reply';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
};

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  };
  h.state.autoResponders = [];
  h.state.claim = true;
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }];
  h.state.sqlCalls = [];
  h.query.mockReset();
  h.query.mockImplementation(async (sql: string, params: unknown[]) => {
    h.state.sqlCalls.push({ sql, params });
    if (sql.includes('FROM public.automations')) {
      return { rows: h.state.autoResponders };
    }
    if (sql.includes('SELECT assigned_agent_id')) {
      return { rows: h.state.conv ? [h.state.conv] : [] };
    }
    if (sql.includes('FROM public.messages')) {
      return { rows: h.state.latestInbound };
    }
    if (sql.includes('SET ai_reply_count = ai_reply_count + 1')) {
      return { rows: h.state.claim ? [{ id: 'conv-1' }] : [] };
    }
    if (sql.includes('INSERT INTO public.ai_reply_logs')) {
      return { rows: [{ id: 'log-claim-1' }] };
    }
    return { rows: [] };
  });
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hi' },
  ]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' });
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  });
  h.sendTypingIndicator.mockResolvedValue(undefined);
});

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS);
    const claim = h.state.sqlCalls.find((c) =>
      c.sql.includes('SET ai_reply_count = ai_reply_count + 1')
    );
    expect(claim?.params).toEqual(['conv-1', 'acct-1', 3, 0]);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
  });

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.']);
    await dispatchInboundToAiReply(ARGS);
    expect(h.retrieveKnowledge).toHaveBeenCalled();
    const systemPrompt = h.generateReply.mock.calls[0][0]
      .systemPrompt as string;
    expect(systemPrompt).toContain('Returns accepted within 30 days.');
  });

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }];
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    const claim = h.state.sqlCalls.filter((c) =>
      c.sql.includes('SET ai_reply_count = ai_reply_count + 1')
    );
    expect(claim).toHaveLength(1);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false;
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    const claim = h.state.sqlCalls.filter((c) =>
      c.sql.includes('SET ai_reply_count = ai_reply_count + 1')
    );
    expect(claim).toHaveLength(1);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }];
    await dispatchInboundToAiReply(ARGS);
    const claim = h.state.sqlCalls.filter((c) =>
      c.sql.includes('SET ai_reply_count = ai_reply_count + 1')
    );
    expect(claim).toHaveLength(0);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }];
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    };
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
  });

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([]);
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).not.toHaveBeenCalled();
    expect(h.engineSendText).not.toHaveBeenCalled();
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS);
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith('acct-1');
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1);
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    });
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0];
    const llmOrder = h.generateReply.mock.invocationCallOrder[0];
    expect(typingOrder).toBeLessThan(llmOrder);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'));
    await dispatchInboundToAiReply(ARGS);
    expect(h.generateReply).toHaveBeenCalledTimes(1);
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' })
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error)
    );
    warn.mockRestore();
  });

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account')
    );
    await dispatchInboundToAiReply(ARGS);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS;
    void _omit;
    await dispatchInboundToAiReply(legacyArgs);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled();
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
  });

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }));
    await dispatchInboundToAiReply(ARGS);
    expect(h.sendTypingIndicator).not.toHaveBeenCalled();
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled();
  });
});

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).not.toHaveBeenCalled();
    const handoffUpdate = h.state.sqlCalls.find((c) =>
      c.sql.includes('ai_autoreply_disabled = true')
    );
    expect(handoffUpdate?.params[1]).toContain('AI agent handed off');
    const assignUpdate = h.state.sqlCalls.find((c) =>
      c.sql.includes('SET assigned_agent_id')
    );
    expect(assignUpdate).toBeUndefined();
  });

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }));
    h.generateReply.mockResolvedValue({ text: '', handoff: true });
    await dispatchInboundToAiReply(ARGS);
    const handoffUpdate = h.state.sqlCalls.find((c) =>
      c.sql.includes('ai_autoreply_disabled = true')
    );
    const assignUpdate = h.state.sqlCalls.find((c) =>
      c.sql.includes('SET assigned_agent_id')
    );
    expect(handoffUpdate).toBeDefined();
    expect(assignUpdate?.params).toEqual(['conv-1', 'agent-7', 'acct-1']);
    expect(assignUpdate?.sql).toContain('assigned_agent_id IS NULL');
  });
});
