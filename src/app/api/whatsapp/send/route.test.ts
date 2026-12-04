import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Tests for the `contact_id` send path (issue #296): sending an approved
// template to a single contact from the Contact detail view. The route must
// find-or-create the contact's conversation server-side, then run the normal
// send + persistence path — no inbound message required to bootstrap a thread.
// ---------------------------------------------------------------------------

// Records of what the route wrote, so we can assert the right rows landed.
const conversationInserts: Array<Record<string, unknown>> = [];
const messageInserts: Array<Record<string, unknown>> = [];

// Toggles for the per-test scenario.
let existingConversation: Record<string, unknown> | null = null;
let contactRow: Record<string, unknown> | null = null;
// The caller's role, as `requireRole` reads it off the profile. Sending
// requires 'agent'; 'viewer' must be refused before anything reaches Meta.
let callerRole: string = 'admin';
// A conversation created during the request becomes retrievable by id —
// the shared send core re-loads the conversation (with its contact) from
// just the id, so the mock must model insert-then-select-by-id.
let createdConversation: Record<string, unknown> | null = null;
let conversationCreatedConcurrently: Record<string, unknown> | null = null;

const CONTACT: Record<string, unknown> = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
};

// Chainable Supabase mock. A fresh builder per `.from()` call tracks whether
// `.insert()` ran so the terminal resolves to the inserted row for creates
// and the canned select row otherwise.
const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: vi.fn(async () => ({ userId: 'user-1' })),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

function setupSqlMock() {
  h.query.mockReset();
  h.withTenantTransaction.mockReset();
  const execSql = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM public.profiles')) {
      return { rows: [{ account_id: 'acct-1', account_role: callerRole }] };
    }
    if (sql.includes('FROM public.accounts')) {
      return { rows: [{ id: 'acct-1', name: 'Acme' }] };
    }
    if (sql.includes('FROM public.contacts')) {
      return { rows: contactRow ? [contactRow] : [] };
    }
    if (sql.includes('FROM public.conversations')) {
      const row = createdConversation ?? existingConversation;
      if (!row) return { rows: [] };
      const c = (row.contact as Record<string, unknown> | undefined) ?? CONTACT;
      return {
        rows: [
          {
            ...row,
            contact_id: c.id ?? 'contact-1',
            contact_phone: c.phone ?? CONTACT.phone,
            contact_wa_user_id: c.wa_user_id ?? null,
          },
        ],
      };
    }
    if (sql.includes('INSERT INTO public.conversations')) {
      conversationInserts.push({ account_id: params[0], contact_id: params[2] });
      if (conversationCreatedConcurrently) {
        existingConversation = conversationCreatedConcurrently;
        throw Object.assign(new Error('duplicate key value'), { code: '23505' });
      }
      createdConversation = {
        id: 'conv-new',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        contact: CONTACT,
      };
      return { rows: [createdConversation] };
    }
    if (sql.includes('FROM public.whatsapp_account_assignments')) {
      return { rows: [{ ok: 1 }] };
    }
    if (sql.includes('FROM public.whatsapp_config')) {
      return {
        rows: [
          {
            id: 'cfg-1',
            account_id: 'acct-1',
            phone_number_id: 'PNID-1',
            access_token: 'enc-token',
          },
        ],
      };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO public.messages')) {
      messageInserts.push({
        conversation_id: params[0],
        whatsapp_config_id: params[1],
        sender_type: 'agent',
        content_type: params[3],
        template_name: params[6],
      });
      return { rows: [{ id: 'msg-1' }] };
    }
    return { rows: [] };
  };
  h.query.mockImplementation(execSql);
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof execSql }) => Promise<unknown>) =>
      fn({ query: execSql })
  );
}

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}));

const { sendTemplateMessage } = vi.hoisted(() => ({
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid-1' })),
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage,
  sendTextMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
}));

import { POST } from './route';

function postContactTemplate(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: 'contact-1',
        message_type: 'template',
        template_name: 'order_update',
        template_language: 'en_US',
        template_message_params: { body: ['Acme', '#1234'] },
        template_params: ['Acme', '#1234'],
        ...overrides,
      }),
    })
  );
}

describe('POST /api/whatsapp/send — contact_id template path', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = null;
    createdConversation = null;
    conversationCreatedConcurrently = null;
    contactRow = CONTACT;
    callerRole = 'admin';
    setupSqlMock();
    sendTemplateMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a conversation for a contact with none, then sends the template', async () => {
    const res = await postContactTemplate();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.whatsapp_message_id).toBe('wamid-1');

    // A conversation was created for this contact.
    expect(conversationInserts).toHaveLength(1);
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
    });

    // The template was sent to the contact's number.
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    const args = (sendTemplateMessage.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    // Meta wants the bare E.164 digits — sanitizePhoneForMeta strips the '+'.
    expect(args.to).toBe('15551234567');
    expect(args.templateName).toBe('order_update');

    // The outbound message was persisted under the new conversation.
    expect(messageInserts).toHaveLength(1);
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-new',
      content_type: 'template',
      template_name: 'order_update',
      sender_type: 'agent',
    });
  });

  it('reuses an existing conversation instead of creating a duplicate', async () => {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };

    const res = await postContactTemplate();
    expect(res.status).toBe(200);

    expect(conversationInserts).toHaveLength(0);
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-existing',
    });
  });

  it('reuses the conversation a concurrent request created when the insert hits the unique index', async () => {
    conversationCreatedConcurrently = {
      id: 'conv-raced',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };

    const res = await postContactTemplate();
    expect(res.status).toBe(200);

    expect(conversationInserts).toHaveLength(1);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-raced' });
  });

  it('404s when the contact is not in the caller account', async () => {
    contactRow = null;

    const res = await postContactTemplate();
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error).toMatch(/contact not found/i);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('400s when neither conversation_id nor contact_id is provided', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_type: 'template', template_name: 'x' }),
      })
    );
    expect(res.status).toBe(400);
  });
});

describe('POST /api/whatsapp/send — role enforcement', () => {
  beforeEach(() => {
    conversationInserts.length = 0;
    messageInserts.length = 0;
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    };
    createdConversation = null;
    contactRow = CONTACT;
    callerRole = 'admin';
    setupSqlMock();
    sendTemplateMessage.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a viewer with 403 and never reaches Meta', async () => {
    // A viewer is read-only (`canSendMessages`). The route used to resolve
    // account_id straight off the profile with no role check: RLS blocked
    // the message INSERT, but the send core calls Meta first, so the
    // customer still received a real WhatsApp message that RLS could not
    // un-send. The gate has to come before any outbound call.
    callerRole = 'viewer';

    const res = await postContactTemplate();

    expect(res.status).toBe(403);
    expect(sendTemplateMessage).not.toHaveBeenCalled();
    expect(messageInserts).toHaveLength(0);
  });

  it('allows an agent through', async () => {
    callerRole = 'agent';

    const res = await postContactTemplate();

    expect(res.status).toBe(200);
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
  });
});
