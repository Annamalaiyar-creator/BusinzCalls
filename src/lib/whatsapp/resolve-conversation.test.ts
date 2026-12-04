import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

import { resolveConversationByPhone } from './resolve-conversation';
import { SendMessageError } from './send-message';

beforeEach(() => {
  h.query.mockReset();
});

function setupSqlMock(opts: {
  hasConfig?: boolean;
  ownerUserId?: string | null;
  contactRows?: Array<{ id: string; phone: string; name?: string | null }>[];
  insertContactId?: string;
  insertContactError?: { code?: string; message?: string };
  conversationRows?: Array<{ id: string }>[];
  insertConversationId?: string;
  insertConversationError?: { code?: string; message?: string };
  updatedTables?: string[];
}) {
  let contactCall = 0;
  let convCall = 0;
  h.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM public.whatsapp_config')) {
      return {
        rows:
          opts.hasConfig === false
            ? []
            : [{ id: 'cfg-1', user_id: opts.ownerUserId ?? 'owner-1' }],
      };
    }
    if (sql.includes('FROM public.accounts')) {
      return {
        rows:
          opts.ownerUserId === null
            ? []
            : [{ owner_user_id: opts.ownerUserId ?? 'owner-1' }],
      };
    }
    if (sql.includes('FROM public.profiles')) {
      return {
        rows:
          opts.ownerUserId === null
            ? []
            : [{ user_id: opts.ownerUserId ?? 'owner-1' }],
      };
    }
    if (sql.includes('FROM public.contacts')) {
      const list = opts.contactRows ?? [[]];
      const rows = list[Math.min(contactCall++, list.length - 1)] ?? [];
      return { rows };
    }
    if (sql.includes('INSERT INTO public.contacts')) {
      if (opts.insertContactError) {
        throw Object.assign(
          new Error(opts.insertContactError.message ?? 'insert contact error'),
          { code: opts.insertContactError.code }
        );
      }
      return { rows: [{ id: opts.insertContactId ?? 'c-new' }] };
    }
    if (sql.includes('UPDATE public.contacts')) {
      opts.updatedTables?.push('contacts');
      return { rows: [] };
    }
    if (sql.includes('FROM public.conversations')) {
      const list = opts.conversationRows ?? [[]];
      const rows = list[Math.min(convCall++, list.length - 1)] ?? [];
      return { rows };
    }
    if (sql.includes('INSERT INTO public.conversations')) {
      if (opts.insertConversationError) {
        throw Object.assign(
          new Error(
            opts.insertConversationError.message ?? 'insert conv error'
          ),
          { code: opts.insertConversationError.code }
        );
      }
      return { rows: [{ id: opts.insertConversationId ?? 'cv-new' }] };
    }
    return { rows: [] };
  });
}

describe('resolveConversationByPhone', () => {
  it('rejects an invalid phone before any DB call', async () => {
    await expect(
      resolveConversationByPhone('acct', 'not-a-phone')
    ).rejects.toBeInstanceOf(SendMessageError);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('rejects a national-format number (no leading +) before any DB call (#586)', async () => {
    await expect(
      resolveConversationByPhone('acct', '4155551212')
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    await expect(
      resolveConversationByPhone('acct', '14155550123')
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(h.query).not.toHaveBeenCalled();
  });

  it('fails with whatsapp_not_configured when no config exists', async () => {
    setupSqlMock({ hasConfig: false });
    await resolveConversationByPhone('acct', '+14155550123').catch(
      (e: SendMessageError) => {
        expect(e.code).toBe('whatsapp_not_configured');
        expect(e.status).toBe(400);
      }
    );
  });

  it('returns the existing contact + conversation without creating', async () => {
    setupSqlMock({
      contactRows: [[{ id: 'c1', phone: '14155550123' }]],
      conversationRows: [[{ id: 'cv1' }]],
    });
    const res = await resolveConversationByPhone('acct', '+1 (415) 555-0123');
    expect(res).toEqual({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });
  });

  it('creates contact + conversation when none exist', async () => {
    setupSqlMock({
      contactRows: [[]],
      insertContactId: 'c2',
      conversationRows: [[]],
      insertConversationId: 'cv2',
    });
    const res = await resolveConversationByPhone('acct', '+14155550199', 'Jane');
    expect(res).toEqual({
      conversationId: 'cv2',
      contactId: 'c2',
      contactCreated: true,
      conversationCreated: true,
    });
  });

  it('never renames an existing contact when a name is passed', async () => {
    const updatedTables: string[] = [];
    setupSqlMock({
      contactRows: [[{ id: 'c1', phone: '14155550123', name: 'Jane Doe' }]],
      conversationRows: [[{ id: 'cv1' }]],
      updatedTables,
    });
    const res = await resolveConversationByPhone(
      'acct',
      '+14155550123',
      'Somebody Else'
    );
    expect(res.contactId).toBe('c1');
    expect(updatedTables).toEqual([]);
  });

  it('reports a newly created conversation for an existing contact', async () => {
    setupSqlMock({
      contactRows: [[{ id: 'c1', phone: '14155550123' }]],
      conversationRows: [[]],
      insertConversationId: 'cv-new',
    });
    const res = await resolveConversationByPhone('acct', '+14155550123');
    expect(res).toEqual({
      conversationId: 'cv-new',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: true,
    });
  });

  it('re-resolves an existing contact when the insert loses a unique race', async () => {
    setupSqlMock({
      contactRows: [[], [{ id: 'c-raced', phone: '14155550123' }]],
      insertContactError: { code: '23505' },
      conversationRows: [[{ id: 'cv-raced' }]],
    });
    const res = await resolveConversationByPhone('acct', '+14155550123');
    expect(res).toEqual({
      conversationId: 'cv-raced',
      contactId: 'c-raced',
      contactCreated: false,
      conversationCreated: false,
    });
  });

  it('re-resolves the conversation when the insert loses a unique race', async () => {
    setupSqlMock({
      contactRows: [[{ id: 'c1', phone: '14155550123' }]],
      conversationRows: [[], [{ id: 'cv-raced' }]],
      insertConversationError: { code: '23505' },
    });
    const res = await resolveConversationByPhone('acct', '+14155550123');
    expect(res).toEqual({
      conversationId: 'cv-raced',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });
  });
});
