import { beforeEach, describe, expect, it, vi } from 'vitest';

let callerRole = 'admin';
let signedIn = true;

const configInserts: Record<string, unknown>[] = [];
const configUpdates: Record<string, unknown>[] = [];
let configDeletes = 0;

const STORED_CONFIG = {
  id: 'cfg-1',
  phone_number_id: '111222333',
  waba_id: '444555666',
  access_token: 'enc-token',
  status: 'connected',
  registered_at: null,
  verify_token: null,
};

let storedConfig:
  | (Omit<typeof STORED_CONFIG, 'registered_at' | 'verify_token'> & {
      registered_at: string | null;
      verify_token: string | null;
    })
  | null = null;

const h = vi.hoisted(() => ({
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
  lookups: 0,
}));

vi.mock('@/lib/auth/session', () => ({
  getActiveNativeSession: vi.fn(async () =>
    signedIn ? { userId: 'user-1' } : null
  ),
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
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
      else if (valExpr === 'true' || valExpr === 'false') obj[col] = valExpr === 'true';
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
  h.withTenantTransaction.mockReset();
  const execSql = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM public.profiles')) {
      return { rows: [{ account_id: 'acct-1', account_role: callerRole }] };
    }
    if (sql.includes('FROM public.accounts')) {
      return { rows: [{ id: 'acct-1', name: 'Acme' }] };
    }
    if (sql.includes('DELETE FROM public.whatsapp_config')) {
      configDeletes += 1;
      return { rows: [{ id: 'cfg-1' }], rowCount: 1 };
    }
    if (sql.includes('FROM public.whatsapp_config')) {
      if (sql.includes('phone_number_id = $1') && sql.includes('account_id <> $2')) {
        h.lookups += 1;
        return { rows: [] };
      }
      return { rows: storedConfig ? [storedConfig] : [] };
    }
    if (sql.includes('INSERT INTO public.whatsapp_config')) {
      const row = parseSqlColumns(sql, params);
      configInserts.push(row);
      return { rows: [row] };
    }
    if (sql.includes('UPDATE public.whatsapp_config')) {
      const patch = parseSqlColumns(sql, params);
      configUpdates.push(patch);
      return { rows: [{ ...(storedConfig ?? STORED_CONFIG), ...patch }] };
    }
    return { rows: [] };
  };
  h.query.mockImplementation(execSql);
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: { query: typeof execSql }) => Promise<unknown>) =>
      fn({ query: execSql })
  );
}

const serviceRole = h;

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
}));

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({
    id: '111222333',
    display_phone_number: '+1 555 0100',
  })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}));
vi.mock('@/lib/whatsapp/meta-api', () => meta);

import { DELETE, GET, PATCH, POST } from './route';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

function saveConfig(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '111222333',
        waba_id: '444555666',
        access_token: 'caller-supplied-token',
        pin: '123456',
        ...overrides,
      }),
    })
  );
}

function metaCallCount() {
  return (
    meta.verifyPhoneNumber.mock.calls.length +
    meta.listWabaPhoneNumbers.mock.calls.length +
    meta.registerPhoneNumber.mock.calls.length +
    meta.subscribeWabaToApp.mock.calls.length +
    meta.getSubscribedApps.mock.calls.length
  );
}

beforeEach(() => {
  __resetRateLimitForTests();
  callerRole = 'admin';
  signedIn = true;
  storedConfig = null;
  configInserts.length = 0;
  configUpdates.length = 0;
  configDeletes = 0;
  serviceRole.lookups = 0;
  setupSqlMock();
  for (const fn of Object.values(meta)) fn.mockClear();
});

describe('POST /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])(
    'refuses the %s role before any Meta call',
    async (role) => {
      callerRole = role;

      const res = await saveConfig();

      expect(res.status).toBe(403);
      expect(metaCallCount()).toBe(0);
      expect(serviceRole.lookups).toBe(0);
      expect(configInserts).toHaveLength(0);
      expect(configUpdates).toHaveLength(0);
    }
  );

  it('answers 401 without a session and calls nothing', async () => {
    signedIn = false;

    const res = await saveConfig();

    expect(res.status).toBe(401);
    expect(metaCallCount()).toBe(0);
    expect(serviceRole.lookups).toBe(0);
  });

  it.each(['admin', 'owner'])(
    'lets the %s role verify, register, subscribe and save',
    async (role) => {
      callerRole = role;

      const res = await saveConfig();
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        success: true,
        saved: true,
        registered: true,
      });
      expect(meta.verifyPhoneNumber).toHaveBeenCalledTimes(1);
      expect(meta.listWabaPhoneNumbers).toHaveBeenCalledTimes(1);
      expect(meta.registerPhoneNumber).toHaveBeenCalledTimes(1);
      expect(meta.subscribeWabaToApp).toHaveBeenCalledTimes(1);
      expect(configInserts).toHaveLength(1);
      expect(configInserts[0]).toMatchObject({
        account_id: 'acct-1',
        user_id: 'user-1',
      });
    }
  );
});

describe('POST /api/whatsapp/config registration state', () => {
  const REGISTERED_AT = '2026-01-01T00:00:00.000Z';

  it('clears registered_at when the phone number changes and no PIN is given', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT };
    meta.verifyPhoneNumber.mockResolvedValueOnce({
      id: '999888777',
      display_phone_number: '+1 555 0199',
    });
    meta.listWabaPhoneNumbers.mockResolvedValueOnce([{ id: '999888777' }]);

    const res = await saveConfig({
      phone_number_id: '999888777',
      pin: undefined,
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      saved: true,
      registered: false,
      registration_skipped: true,
    });
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled();
    expect(configUpdates).toHaveLength(1);
    expect(configUpdates[0]).toMatchObject({
      phone_number_id: '999888777',
      registered_at: null,
    });
  });

  it('keeps registered_at when the same registered number is saved without a PIN', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT };

    const res = await saveConfig({ pin: undefined });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      registered: true,
      registration_skipped: false,
    });
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled();
    expect(configUpdates[0]).toMatchObject({ registered_at: REGISTERED_AT });
  });
});

describe('DELETE /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])(
    'refuses the %s role and deletes nothing',
    async (role) => {
      callerRole = role;
      storedConfig = STORED_CONFIG;

      const res = await DELETE();

      expect(res.status).toBe(403);
      expect(configDeletes).toBe(0);
    }
  );

  it('lets an admin reset the configuration', async () => {
    storedConfig = STORED_CONFIG;

    const res = await DELETE();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(configDeletes).toBe(1);
  });
});

describe('GET /api/whatsapp/config', () => {
  it('stays readable for a viewer, returns safe metadata, and never returns secrets', async () => {
    callerRole = 'viewer';
    storedConfig = { ...STORED_CONFIG, verify_token: 'enc-verify-token' };

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.connected).toBe(true);
    expect(body.config).toMatchObject({
      phone_number_id: '111222333',
      waba_id: '444555666',
      has_access_token: true,
      has_verify_token: true,
    });
    expect(body.config).not.toHaveProperty('access_token');
    expect(body.config).not.toHaveProperty('verify_token');
    expect(body.status_breakdown).toMatchObject({
      api_credentials: 'valid',
      phone_number_access: 'ok',
      phone_registration_status: 'unverified',
      webhook_verification: 'configured',
      calling_readiness: 'disabled',
    });
    expect(JSON.stringify(body)).not.toContain('plaintext-token');
    expect(JSON.stringify(body)).not.toContain('enc-token');
    expect(JSON.stringify(body)).not.toContain('enc-verify-token');
  });
});

describe('PATCH /api/whatsapp/config', () => {
  it('updates independent operational flags without touching tokens or Meta', async () => {
    callerRole = 'admin';
    const res = await PATCH(
      new Request('http://localhost/api/whatsapp/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_automation_enabled: false,
          voice_calling_enabled: false,
          dry_run_mode: true,
        }),
      })
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(metaCallCount()).toBe(0);
    expect(configUpdates).toHaveLength(1);
    expect(configUpdates[0]).toMatchObject({
      messaging_automation_enabled: false,
      voice_calling_enabled: false,
      dry_run_mode: true,
    });
  });

  it('rejects non-admin roles', async () => {
    callerRole = 'agent';
    const res = await PATCH(
      new Request('http://localhost/api/whatsapp/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run_mode: true }),
      })
    );
    expect(res.status).toBe(403);
  });
});

describe('POST /api/whatsapp/config credential preservation & replacement', () => {
  it('preserves existing access_token and verify_token when omitted on update', async () => {
    storedConfig = {
      ...STORED_CONFIG,
      access_token: 'enc-existing-access',
      verify_token: 'enc-existing-verify',
      registered_at: '2026-01-01T00:00:00.000Z',
    };

    const res = await saveConfig({
      access_token: '',
      verify_token: '',
      pin: undefined,
    });

    expect(res.status).toBe(200);
    expect(meta.verifyPhoneNumber).toHaveBeenCalledWith({
      phoneNumberId: '111222333',
      accessToken: 'plaintext-token',
    });
    expect(configUpdates).toHaveLength(1);
    expect(configUpdates[0]).toMatchObject({
      access_token: 'enc-existing-access',
      verify_token: 'enc-existing-verify',
    });
  });

  it('replaces access_token and verify_token when new values are provided', async () => {
    storedConfig = {
      ...STORED_CONFIG,
      access_token: 'enc-old-access',
      verify_token: 'enc-old-verify',
      registered_at: '2026-01-01T00:00:00.000Z',
    };

    const res = await saveConfig({
      access_token: 'new-access-token',
      verify_token: 'new-verify-token',
      pin: undefined,
    });

    expect(res.status).toBe(200);
    expect(meta.verifyPhoneNumber).toHaveBeenCalledWith({
      phoneNumberId: '111222333',
      accessToken: 'new-access-token',
    });
    expect(configUpdates).toHaveLength(1);
    expect(configUpdates[0]).toMatchObject({
      access_token: 'enc-token',
      verify_token: 'enc-token',
    });
  });
});
