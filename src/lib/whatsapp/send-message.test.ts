import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid.1' })),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  applyPendingMessageStatuses: vi.fn(async () => []),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: h.sendTextMessage,
  sendTemplateMessage: h.sendTemplateMessage,
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: h.applyPendingMessageStatuses,
}));

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';

beforeEach(() => {
  h.query.mockReset();
  h.withTenantTransaction.mockReset();
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof h.query }) => Promise<unknown>) =>
      fn({ query: h.query })
  );
  h.sendTemplateMessage.mockClear();
  h.sendTextMessage.mockClear();
  h.applyPendingMessageStatuses.mockClear();
});

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation('acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation('acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
  expect(h.query).not.toHaveBeenCalled();
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1' };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio — so it reaches the DB', async () => {
    h.query.mockRejectedValueOnce(new Error('reached DB'));
    await expect(
      sendMessageToConversation('acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(h.query.mock.calls[0][0]).toContain('FROM public.conversations');
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('meta_error', 'boom', 502);
    expect(e.code).toBe('meta_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });
});

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en',
  body_text: 'Your order {{1}} ships on {{2}}',
  created_at: '2026-01-01T00:00:00Z',
};

function setupSendPathSql(
  templateRows: Record<string, unknown>[],
  contact: { id: string; phone: string; wa_user_id?: string | null } = {
    id: 'ct-1',
    phone: '+15551234567',
  }
) {
  const captured: {
    messageParams?: unknown[];
    conversationParams?: unknown[];
  } = {};

  h.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM public.conversations')) {
      return {
        rows: [
          {
            id: 'cv-1',
            whatsapp_config_id: null,
            contact_id: contact.id,
            contact_phone: contact.phone,
            contact_wa_user_id: contact.wa_user_id ?? null,
          },
        ],
      };
    }
    if (sql.includes('FROM public.whatsapp_config')) {
      return {
        rows: [
          {
            id: 'cfg-1',
            phone_number_id: 'pn-1',
            access_token: 'token',
          },
        ],
      };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: templateRows };
    }
    if (sql.includes('INSERT INTO public.messages')) {
      captured.messageParams = params;
      return { rows: [{ id: 'msg-1' }] };
    }
    if (sql.includes('UPDATE public.conversations')) {
      captured.conversationParams = params;
      return { rows: [] };
    }
    return { rows: [] };
  });

  return captured;
}

describe('sendMessageToConversation — template persistence (#483)', () => {
  it('stores the substituted body when the caller sends no text', async () => {
    const captured = setupSendPathSql([TEMPLATE_ROW]);
    const result = await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });

    expect(result.whatsappMessageId).toBe('wamid.1');
    expect(captured.messageParams).toContain('Your order A123 ships on Friday');
    expect(captured.messageParams).toContain('order_update');
    expect(captured.conversationParams).toContain(
      'Your order A123 ships on Friday'
    );
  });

  it('records which teammate sent the message', async () => {
    const captured = setupSendPathSql([TEMPLATE_ROW]);
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['A1', 'Friday'] },
      senderId: 'user-42',
    });
    expect(captured.messageParams).toContain('user-42');
  });

  it("sends the local row's language when the caller names none", async () => {
    setupSendPathSql([TEMPLATE_ROW]);
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    expect(
      (
        h.sendTemplateMessage.mock.calls[0] as unknown as [{ language: string }]
      )[0].language
    ).toBe('en');
  });

  it('leaves content_text null when the account has no local template row', async () => {
    const captured = setupSendPathSql([]);
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'never_synced',
      templateParams: ['A123'],
    });
    expect(captured.conversationParams).toContain('[template]');
  });

  it('stores the header image so the Inbox can render it (#655)', async () => {
    const captured = setupSendPathSql([
      {
        ...TEMPLATE_ROW,
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/banner.png',
      },
    ]);
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    expect(captured.messageParams).toContain(
      'https://cdn.example.com/banner.png'
    );
  });
});

const BSUID = 'US.13491208655302741918';

describe('sendMessageToConversation — BSUID recipients (#519)', () => {
  it('sends to the BSUID when the contact has no phone number', async () => {
    setupSendPathSql([], { id: 'ct-1', phone: '', wa_user_id: BSUID });
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
    });
    expect(h.sendTextMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('still prefers the phone number when the contact has both', async () => {
    setupSendPathSql([], {
      id: 'ct-1',
      phone: '+15551234567',
      wa_user_id: BSUID,
    });
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
    });
    expect(h.sendTextMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567' })
    );
  });

  it('400s when the contact has neither a usable phone nor a BSUID', async () => {
    setupSendPathSql([], { id: 'ct-1', phone: '' });
    await expect(
      sendMessageToConversation('acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'hi',
      })
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });
});

describe('sendMessageToConversation — statuses that beat the insert', () => {
  it('applies any status Meta delivered before the row existed', async () => {
    setupSendPathSql([]);
    await sendMessageToConversation('acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'hi',
    });
    expect(h.applyPendingMessageStatuses).toHaveBeenCalledTimes(1);
    expect(h.applyPendingMessageStatuses).toHaveBeenCalledWith(
      'acct-1',
      'wamid.text'
    );
  });
});
