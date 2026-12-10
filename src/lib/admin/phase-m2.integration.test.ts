import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runNativeMigrations } from '@/lib/db/migrate';
import { hashInviteToken } from '@/lib/auth/invitations';
import { hashPassword } from '@/lib/auth/password';

const h = vi.hoisted(() => ({
  pool: null as Pool | null,
}));

vi.mock('@/lib/db/pool', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db/pool')>('@/lib/db/pool');
  return {
    ...actual,
    getPool: () => h.pool!,
    query: (text: string, params?: unknown[]) => h.pool!.query(text, params),
  };
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('Phase M2 — Super Admin Company Management, Owner Onboarding & Multi-Company Isolation', () => {
  let pgDir = '';
  let port = 0;
  let adminPool: Pool;
  const dbName = 'businzcalls_m2_test';

  beforeAll(async () => {
    process.env.AUTH_SESSION_SECRET =
      'test-secret-at-least-32-characters-long-1234';
    pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-m2-'));
    port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      [
        '-D',
        pgDir,
        '-o',
        `-p ${port} -k ${pgDir}`,
        '-l',
        path.join(pgDir, 'pg.log'),
        'start',
      ],
      { stdio: 'ignore' }
    );

    const basePool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    });
    await basePool.query(`CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk' NOSUPERUSER NOBYPASSRLS`);
    await basePool.query(`CREATE DATABASE ${dbName} OWNER businzcalls_migrator`);
    await basePool.end();

    adminPool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/${dbName}`,
    });
    await adminPool.query(`GRANT ALL ON SCHEMA public TO businzcalls_migrator`);
    await adminPool.query(`GRANT USAGE ON SCHEMA public TO businzcalls_app`);

    const migratorUrl = `postgresql://businzcalls_migrator:mig@127.0.0.1:${port}/${dbName}`;
    await runNativeMigrations({
      connectionString: migratorUrl,
      migrationsDir: path.join(process.cwd(), 'db', 'migrations'),
      expectedDatabase: dbName,
    });

    const appUrl = `postgresql://businzcalls_app:app@127.0.0.1:${port}/${dbName}`;
    h.pool = new Pool({
      connectionString: appUrl,
    });
    process.env.DATABASE_URL = appUrl;
    process.env.ADMIN_DATABASE_URL = `postgresql://businzcalls_admin:adm@127.0.0.1:${port}/${dbName}`;
    process.env.AUTH_DATABASE_URL = `postgresql://businzcalls_auth:auth@127.0.0.1:${port}/${dbName}`;
  }, 30000);

  afterAll(async () => {
    delete process.env.ADMIN_DATABASE_URL;
    delete process.env.AUTH_DATABASE_URL;
    await h.pool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (pgDir) {
      try {
        execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], {
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });

  it('creates two independent companies, handles owner invitations (new & existing user, expiry, revocation, replay), suspension, and ownership transfer', async () => {
    const {
      createCompanyWithOwnerInvitation,
      regenerateOwnerInvitation,
      revokeCompanyInvitation,
      updateCompanyLifecycle,
      transferCompanyOwnershipByAdmin,
    } = await import('@/lib/admin/companies');
    const {
      redeemInvitationForNewUser,
      redeemInvitationForExistingUser,
    } = await import('@/lib/auth/redeem-invitation');
    const { createNativeSession, getActiveNativeSession } = await import(
      '@/lib/auth/session'
    );

    // Seed a Platform Super Admin
    const adminRes = await adminPool.query<{ id: string }>(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, mfa_enabled)
       VALUES ('super@businz.local', 'Super Admin', 'hash', 'super_admin', true)
       RETURNING id`
    );
    const superAdminCtx = {
      sessionId: 'sess-admin',
      adminId: adminRes.rows[0].id,
      email: 'super@businz.local',
      fullName: 'Super Admin',
      role: 'super_admin' as const,
      mfaEnabled: true,
      mfaVerified: true,
    };

    // 1. Create two independent companies
    const alpha = await createCompanyWithOwnerInvitation({
      name: 'Company Alpha',
      legalName: 'Alpha Solar Pvt Ltd',
      ownerFullName: 'Alice Alpha',
      ownerEmail: 'alice@alpha.test',
      accessType: 'free_trial',
      trialDays: 14,
      configuredLimits: { employee_limit: 10, whatsapp_account_limit: 2 },
      baseUrl: 'https://calls.businz.com',
      admin: superAdminCtx,
    });

    const beta = await createCompanyWithOwnerInvitation({
      name: 'Company Beta',
      ownerFullName: 'Bob Beta',
      ownerEmail: 'bob@beta.test',
      accessType: 'paid',
      baseUrl: 'https://calls.businz.com',
      admin: superAdminCtx,
    });

    const alphaToken = alpha.invitationUrl.split('/join/')[1];
    const betaToken = beta.invitationUrl.split('/join/')[1];
    expect(alphaToken).toBeTruthy();
    expect(betaToken).toBeTruthy();

    // Verify plaintext token is NOT stored in DB
    const rawInvCheck = await adminPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM public.account_invitations WHERE id = $1`,
      [alpha.invitationId]
    );
    expect(rawInvCheck.rows[0].token_hash).toBe(hashInviteToken(alphaToken));
    expect(rawInvCheck.rows[0].token_hash).not.toBe(alphaToken);

    // 2. New user accepts Company Alpha owner invitation
    const pwHash = await hashPassword('AlphaOwnerPass123!');
    const acceptAlpha = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(alphaToken),
      emailInput: 'alice@alpha.test',
      passwordHash: pwHash,
      fullName: 'Alice Alpha',
    });
    expect(acceptAlpha.status).toBe(201);
    expect(acceptAlpha.role).toBe('owner');
    expect(acceptAlpha.accountId).toBe(alpha.company.id);

    // 3. Replay prevention -> reusing alphaToken fails with 410
    const replayAlpha = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(alphaToken),
      emailInput: 'alice@alpha.test',
      passwordHash: pwHash,
      fullName: 'Alice Alpha',
    });
    expect(replayAlpha.status).toBe(410);

    // 4. Revocation & Expiry rejection on Company Beta
    await revokeCompanyInvitation({
      companyId: beta.company.id,
      invitationId: beta.invitationId,
      admin: superAdminCtx,
      reason: 'Testing revocation',
    });
    const revokedRedeem = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(betaToken),
      emailInput: 'bob@beta.test',
      passwordHash: pwHash,
      fullName: 'Bob Beta',
    });
    expect(revokedRedeem.status).toBe(410);

    // Regenerate Beta invite and test expired invite rejection
    const beta2 = await regenerateOwnerInvitation({
      companyId: beta.company.id,
      baseUrl: 'https://calls.businz.com',
      admin: superAdminCtx,
      reason: 'Regenerating for Bob',
    });
    const beta2Token = beta2.invitationUrl.split('/join/')[1];

    // Force-expire beta2 and verify 410
    await adminPool.query(
      `UPDATE public.account_invitations SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [beta2.invitationId]
    );
    const expiredRedeem = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(beta2Token),
      emailInput: 'bob@beta.test',
      passwordHash: pwHash,
      fullName: 'Bob Beta',
    });
    expect(expiredRedeem.status).toBe(410);

    // Regenerate again for Alice (existing user!) to test existing-user multi-company invitation
    const alpha2BetaInvite = await adminPool.query<{ id: string }>(
      `INSERT INTO public.account_invitations (account_id, email, role, token_hash, expires_at)
       VALUES ($1, 'alice@alpha.test', 'admin', $2, now() + interval '72 hours')
       RETURNING id`,
      [beta.company.id, hashInviteToken('existing-user-invite-token')]
    );
    expect(alpha2BetaInvite.rows[0].id).toBeTruthy();

    // Wrong email cannot redeem Alice's invite
    const wrongUserRedeem = await redeemInvitationForExistingUser({
      tokenHash: hashInviteToken('existing-user-invite-token'),
      userId: acceptAlpha.userId!,
      userEmail: 'attacker@evil.test',
    });
    expect(wrongUserRedeem.status).toBe(403);

    // Alice redeems her invite to Company Beta (password untouched)
    const aliceBetaRedeem = await redeemInvitationForExistingUser({
      tokenHash: hashInviteToken('existing-user-invite-token'),
      userId: acceptAlpha.userId!,
      userEmail: 'alice@alpha.test',
    });
    expect(aliceBetaRedeem.status).toBe(200);
    expect(aliceBetaRedeem.accountId).toBe(beta.company.id);

    // 5. Session & Suspension Enforcement
    const aliceSession = await createNativeSession({
      userId: acceptAlpha.userId!,
      accountId: alpha.company.id,
    });
    const activeBeforeSuspend = await getActiveNativeSession(
      aliceSession.cookieValue
    );
    expect(activeBeforeSuspend?.accountId).toBe(alpha.company.id);

    await updateCompanyLifecycle({
      companyId: alpha.company.id,
      action: 'suspend',
      reason: 'Non-payment suspension test',
      admin: superAdminCtx,
    });
    const activeDuringSuspend = await getActiveNativeSession(
      aliceSession.cookieValue
    );
    expect(activeDuringSuspend).toBeNull();

    await updateCompanyLifecycle({
      companyId: alpha.company.id,
      action: 'reactivate',
      reason: 'Payment cleared',
      admin: superAdminCtx,
    });

    // 6. Ownership transfer (rejects non-member, succeeds for active member)
    const fakeUser = await adminPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash) VALUES ('outsider@other.test', 'h') RETURNING id`
    );
    await expect(
      transferCompanyOwnershipByAdmin({
        companyId: alpha.company.id,
        newOwnerUserId: fakeUser.rows[0].id,
        reason: 'Invalid transfer test',
        admin: superAdminCtx,
      })
    ).rejects.toThrow(/not an active member/i);

    const alphaStaff = await adminPool.query<{ id: string }>(
      `INSERT INTO public.users (email, password_hash) VALUES ('manager@alpha.test', 'h') RETURNING id`
    );
    await adminPool.query(
      `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
       VALUES ($1, $2, 'manager', true)`,
      [alpha.company.id, alphaStaff.rows[0].id]
    );
    await transferCompanyOwnershipByAdmin({
      companyId: alpha.company.id,
      newOwnerUserId: alphaStaff.rows[0].id,
      reason: 'Owner handover',
      admin: superAdminCtx,
    });

    const acctAfter = await adminPool.query<{ owner_user_id: string }>(
      `SELECT owner_user_id FROM public.accounts WHERE id = $1`,
      [alpha.company.id]
    );
    expect(acctAfter.rows[0].owner_user_id).toBe(alphaStaff.rows[0].id);

    // 7. Verify Platform Audit Logs captured all privileged operations
    const audits = await adminPool.query<{ action: string }>(
      `SELECT action FROM public.platform_audit_logs ORDER BY created_at ASC`
    );
    const actions = audits.rows.map((r) => r.action);
    expect(actions).toContain('admin.company_created');
    expect(actions).toContain('admin.owner_invitation_revoked');
    expect(actions).toContain('admin.owner_invitation_regenerated');
    expect(actions).toContain('admin.company_suspended');
    expect(actions).toContain('admin.company_reactivated');
    expect(actions).toContain('admin.company_ownership_transferred');
  }, 30000);
});
