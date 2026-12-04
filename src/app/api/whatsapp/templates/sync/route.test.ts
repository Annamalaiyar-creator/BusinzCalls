import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const templateUpdates: { patch: Record<string, unknown>; id: unknown }[] = [];
const templateInserts: Record<string, unknown>[] = [];
let localTemplates: { id: string }[] = [];

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: vi.fn(async () => ({ userId: 'syncing-admin' })),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

function setupSqlMock() {
  h.query.mockReset();
  h.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM public.profiles')) {
      return { rows: [{ account_id: 'acct-1', account_role: 'admin' }] };
    }
    if (sql.includes('FROM public.accounts')) {
      return { rows: [{ id: 'acct-1', name: 'Acme' }] };
    }
    if (sql.includes('FROM public.whatsapp_config')) {
      return {
        rows: [
          {
            id: 'cfg-1',
            account_id: 'acct-1',
            waba_id: 'WABA-1',
            access_token: 'enc',
          },
        ],
      };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: localTemplates };
    }
    if (sql.includes('UPDATE public.message_templates')) {
      templateUpdates.push({
        id: params[12],
        patch: {
          account_id: params[13],
          meta_template_id: params[9],
          status: params[8],
        },
      });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO public.message_templates')) {
      templateInserts.push({
        account_id: params[0],
        user_id: params[1],
        name: params[2],
      });
      return { rows: [] };
    }
    return { rows: [] };
  });
}

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc'),
  isLegacyFormat: vi.fn(() => false),
}));

import { POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const META_TEMPLATE = {
  id: 'meta-1',
  name: 'order_update',
  language: 'en_US',
  status: 'APPROVED',
  category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Hello {{1}}' }],
};

beforeEach(() => {
  __resetRateLimitForTests();
  templateUpdates.length = 0;
  templateInserts.length = 0;
  localTemplates = [];
  setupSqlMock();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [META_TEMPLATE] }), { status: 200 })
    )
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/whatsapp/templates/sync', () => {
  it('updates an existing row without taking over its author', async () => {
    localTemplates = [{ id: 'local-1' }];

    const res = await POST();
    const body = await res.json();

    expect(body).toMatchObject({ success: true, updated: 1, inserted: 0 });
    expect(templateUpdates).toHaveLength(1);
    expect(templateUpdates[0].id).toBe('local-1');
    expect(templateUpdates[0].patch).not.toHaveProperty('user_id');
    expect(templateUpdates[0].patch).toMatchObject({
      account_id: 'acct-1',
      meta_template_id: 'meta-1',
      status: 'APPROVED',
    });
  });

  it('records the syncing admin as the author of a newly imported row', async () => {
    const res = await POST();
    const body = await res.json();

    expect(body).toMatchObject({ success: true, inserted: 1, updated: 0 });
    expect(templateInserts[0]).toMatchObject({
      account_id: 'acct-1',
      user_id: 'syncing-admin',
      name: 'order_update',
    });
  });

  it('still syncs when the account holds duplicate rows for the same name and language', async () => {
    localTemplates = [{ id: 'newest' }, { id: 'older' }];

    const res = await POST();
    const body = await res.json();

    expect(body).toMatchObject({ success: true, updated: 1, errors: [] });
    expect(templateUpdates[0].id).toBe('newest');
  });
});
