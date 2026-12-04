import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Write = {
  kind: 'insert' | 'update';
  row: Record<string, unknown>;
  filters: [string, string, unknown][];
};

const writes: Write[] = [];
let existingTemplate: Record<string, unknown> | null = null;

const h = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: vi.fn(async () => ({ userId: 'user-1' })),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
}));

function parseSqlColumns(sql: string, params: unknown[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  if (sql.includes('SET ')) {
    const setPart = sql.split('SET ')[1]?.split(' WHERE ')[0] ?? '';
    for (const expr of setPart.split(',').map((s) => s.trim())) {
      const [col, valExpr] = expr.split('=').map((s) => s.trim());
      const m = valExpr?.match(/^\$(\d+)/);
      if (m) obj[col] = params[Number(m[1]) - 1];
      else if (valExpr === 'NULL' || valExpr === 'null') obj[col] = null;
      else if (valExpr?.startsWith("'") && valExpr.endsWith("'")) obj[col] = valExpr.slice(1, -1);
    }
  } else if (sql.includes('INSERT INTO')) {
    const colMatch = sql.match(/\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)/i);
    if (colMatch) {
      const cols = colMatch[1].split(',').map((s) => s.trim());
      const vals = colMatch[2].split(',').map((s) => s.trim());
      cols.forEach((col, i) => {
        const v = vals[i] ?? '';
        const m = v.match(/^\$(\d+)/);
        if (m) obj[col] = params[Number(m[1]) - 1];
        else if (v === 'NULL' || v === 'null') obj[col] = null;
        else if (v.startsWith("'") && v.endsWith("'")) obj[col] = v.slice(1, -1);
      });
    }
  }
  return obj;
}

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
      return { rows: [{ waba_id: 'waba-1', access_token: 'enc' }] };
    }
    if (sql.includes('FROM public.message_templates')) {
      return { rows: existingTemplate ? [existingTemplate] : [] };
    }
    if (sql.includes('UPDATE public.message_templates')) {
      const row = parseSqlColumns(sql, params);
      writes.push({
        kind: 'update',
        row,
        filters: [
          ['eq', 'id', String(params[params.length - 2])],
          ['eq', 'account_id', String(params[params.length - 1])],
          ['is', 'meta_template_id', null],
        ],
      });
      return { rows: [{ id: 'tpl-1', ...row }] };
    }
    if (sql.includes('INSERT INTO public.message_templates')) {
      const row = parseSqlColumns(sql, params);
      writes.push({ kind: 'insert', row, filters: [] });
      return { rows: [{ id: 'tpl-1', ...row }] };
    }
    return { rows: [] };
  });
}

const submitMessageTemplate = vi.fn();

vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: (...args: unknown[]) => submitMessageTemplate(...args),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'token'),
}));

import { POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

function submit() {
  return POST(
    new Request('http://localhost/api/whatsapp/templates/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update',
        category: 'Utility',
        language: 'en_US',
        body_text: 'Your order shipped.',
      }),
    })
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  writes.length = 0;
  existingTemplate = null;
  submitMessageTemplate.mockReset();
  setupSqlMock();
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/whatsapp/templates/submit', () => {
  it('inserts a new template with the caller as author', async () => {
    const res = await submit();

    expect(res.status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('insert');
    expect(writes[0].row).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'order_update',
      language: 'en_US',
    });
  });

  it('refuses to create a template whose name and language already exist linked to Meta', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    existingTemplate = {
      id: 'tpl-teammate',
      status: 'APPROVED',
      meta_template_id: 'meta-9',
    };

    const res = await submit();

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('order_update');
    expect(submitMessageTemplate).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it('refuses a create over a non-draft row even without a Meta id', async () => {
    existingTemplate = {
      id: 'tpl-2',
      status: 'PENDING',
      meta_template_id: null,
    };

    const res = await submit();

    expect(res.status).toBe(409);
    expect(writes).toHaveLength(0);
  });

  it('re-submits an unsubmitted draft in place without rewriting its author', async () => {
    existingTemplate = {
      id: 'tpl-draft',
      status: 'DRAFT',
      meta_template_id: null,
    };

    const res = await submit();

    expect(res.status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('update');
    expect(writes[0].row).not.toHaveProperty('user_id');
    expect(writes[0].row).toMatchObject({ status: 'PENDING' });
    expect(writes[0].filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'tpl-draft'],
        ['eq', 'account_id', 'acct-1'],
        ['is', 'meta_template_id', null],
      ])
    );
  });

  it('records a Meta rejection on the existing draft only while it is still unlinked', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    existingTemplate = {
      id: 'tpl-draft',
      status: 'DRAFT',
      meta_template_id: null,
    };
    submitMessageTemplate.mockRejectedValue(new Error('Meta said no'));

    const res = await submit();

    expect(res.status).toBe(502);
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('update');
    expect(writes[0].row).toMatchObject({
      status: 'DRAFT',
      meta_template_id: null,
      submission_error: 'Meta said no',
    });
    expect(writes[0].row).not.toHaveProperty('user_id');
    expect(writes[0].filters).toContainEqual(['is', 'meta_template_id', null]);
  });

  it('records a Meta rejection of a brand-new template as an inserted draft', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false');
    submitMessageTemplate.mockRejectedValue(new Error('Meta said no'));

    const res = await submit();

    expect(res.status).toBe(502);
    expect(writes).toHaveLength(1);
    expect(writes[0].kind).toBe('insert');
    expect(writes[0].row).toMatchObject({ status: 'DRAFT', user_id: 'user-1' });
  });
});
