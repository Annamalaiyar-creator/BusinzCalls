import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOtpAuthUri,
  computeTotpAt,
  generateTotpSecret,
  verifyTotpCode,
} from './totp';

const h = vi.hoisted(() => ({
  cookies: vi.fn(),
  connect: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: h.cookies,
}));

vi.mock('@/lib/db/pool', () => ({
  getPool: () => ({ connect: h.connect }),
  query: vi.fn(),
  checkDbHealth: vi.fn(async () => ({ ok: true, latencyMs: 2 })),
}));

process.env.AUTH_SESSION_SECRET = 'test-secret-at-least-32-characters-long-1234';

const {
  AdminForbiddenError,
  AdminUnauthorizedError,
  requireSuperAdmin,
  signAdminCookie,
  verifySignedAdminCookie,
} = await import('./auth');
const { signSessionCookie } = await import('@/lib/auth/session');
const { middleware } = await import('@/middleware');

describe('Phase M1 — Super Admin Security & MFA', () => {
  beforeEach(() => {
    h.cookies.mockReset();
    h.connect.mockReset();
  });

  it('generates and verifies RFC 6238 TOTP codes', () => {
    const secret = generateTotpSecret();
    const nowMs = 1_765_100_000_000;
    const counter = Math.floor(nowMs / 1000 / 30);
    const code = computeTotpAt(secret, counter);
    expect(verifyTotpCode(secret, code, 1, nowMs)).toBe(true);
    expect(verifyTotpCode(secret, '000000', 0, nowMs)).toBe(
      code === '000000'
    );
    expect(buildOtpAuthUri({ email: 'admin@businz.com', secret })).toContain(
      'otpauth://totp/'
    );
  });

  it('rejects workspace bc_session cookies on Super Admin cookie verification & middleware', async () => {
    const workspaceCookie = signSessionCookie('raw-workspace-token');
    expect(verifySignedAdminCookie(workspaceCookie)).toBeNull();

    const adminCookie = signAdminCookie('raw-admin-token');
    expect(verifySignedAdminCookie(adminCookie)).toBe('raw-admin-token');

    // Workspace Owner / Employee with only bc_session cannot access /admin or /api/admin/overview
    const reqAdmin = new NextRequest('https://app.test/admin', {
      headers: { cookie: `bc_session=${workspaceCookie}` },
    });
    const resAdmin = await middleware(reqAdmin);
    expect(resAdmin.status).toBe(307);
    expect(resAdmin.headers.get('location')).toContain('/admin/login');

    const reqApi = new NextRequest('https://app.test/api/admin/overview', {
      headers: { cookie: `bc_session=${workspaceCookie}` },
    });
    const resApi = await middleware(reqApi);
    expect(resApi.status).toBe(401);
  });

  it('enforces MFA verification and role checks in requireSuperAdmin', async () => {
    // 1. Unauthenticated -> 401
    h.cookies.mockResolvedValue({ get: () => undefined });
    await expect(requireSuperAdmin()).rejects.toBeInstanceOf(
      AdminUnauthorizedError
    );

    // 2. MFA enabled but session mfa_verified = false -> 403 MFA_REQUIRED
    const cookieVal = signAdminCookie('tok-1');
    h.cookies.mockResolvedValue({ get: () => ({ value: cookieVal }) });
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM public.platform_admin_sessions')) {
          return {
            rows: [
              {
                session_id: 'sess-1',
                admin_id: 'adm-1',
                email: 'admin@businz.com',
                full_name: 'Super Admin',
                role: 'super_admin',
                mfa_enabled: true,
                mfa_verified: false,
              },
            ],
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    h.connect.mockResolvedValue(mockClient);

    const mfaErr = await requireSuperAdmin().catch((e) => e);
    expect(mfaErr).toBeInstanceOf(AdminForbiddenError);
    expect(mfaErr.code).toBe('MFA_REQUIRED');

    // 3. support_admin trying super_admin-only endpoint -> 403 INSUFFICIENT_ROLE
    mockClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.platform_admin_sessions')) {
        return {
          rows: [
            {
              session_id: 'sess-2',
              admin_id: 'adm-2',
              email: 'support@businz.com',
              full_name: 'Support Admin',
              role: 'support_admin',
              mfa_enabled: true,
              mfa_verified: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const roleErr = await requireSuperAdmin({
      allowedRoles: ['super_admin'],
    }).catch((e) => e);
    expect(roleErr).toBeInstanceOf(AdminForbiddenError);
    expect(roleErr.code).toBe('INSUFFICIENT_ROLE');

    // 4. Authorized super_admin with MFA verified -> succeeds
    mockClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.platform_admin_sessions')) {
        return {
          rows: [
            {
              session_id: 'sess-3',
              admin_id: 'adm-1',
              email: 'admin@businz.com',
              full_name: 'Super Admin',
              role: 'super_admin',
              mfa_enabled: true,
              mfa_verified: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const ok = await requireSuperAdmin();
    expect(ok.adminId).toBe('adm-1');
    expect(ok.role).toBe('super_admin');
  });
});
