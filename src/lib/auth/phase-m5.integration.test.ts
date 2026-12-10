import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { query } from '@/lib/db/pool';
import { hashPassword } from './password';
import {
  assertCanGrantRoleAndPermissions,
  resolveEffectivePermissions,
} from './permissions';
import { upsertWorkspaceEmployee } from './employees';
import { upsertWorkspaceTeam } from './teams';
import {
  assertUserCanAccessConversation,
  assertUserCanReplyOnConversation,
} from './resource-access';
import {
  QuotaExceededError,
  reserveMeteredUsage,
  reserveResourceQuota,
  withAiMeteredUsage,
} from '@/lib/entitlements/quotas';
import { createPlan, assignPlanToCompany } from '@/lib/admin/plans';
import { type PlatformAdminContext } from '@/lib/admin/auth';

const createdAccountIds: string[] = [];
const createdUserIds: string[] = [];
const createdPlanIds: string[] = [];
const createdAdminIds: string[] = [];

async function dbAvailable(): Promise<boolean> {
  try {
    await query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('No free port'));
      });
    });
  });
}

describe('Phase M5 — Employee, Manager, Team & WhatsApp Access Security', () => {
  let hasDb = false;
  let adminCtx: PlatformAdminContext;

  beforeAll(async () => {
    hasDb = await dbAvailable();
    if (!hasDb) return;

    const email = `m5-admin-${Date.now()}@businz.local`;
    const res = await query<{ id: string }>(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, 'M5 Admin', $2, 'super_admin', true)
       RETURNING id`,
      [email, await hashPassword('M5Admin!2026')]
    );
    createdAdminIds.push(res.rows[0].id);
    adminCtx = {
      adminId: res.rows[0].id,
      sessionId: crypto.randomUUID(),
      email,
      fullName: 'M5 Admin',
      role: 'super_admin',
      mfaEnabled: true,
      mfaVerified: true,
    };
  });

  afterAll(async () => {
    if (!hasDb) return;
    for (const id of createdAccountIds) {
      await query('DELETE FROM public.accounts WHERE id = $1', [id]).catch(() => {});
    }
    for (const id of createdUserIds) {
      await query('DELETE FROM public.users WHERE id = $1', [id]).catch(() => {});
    }
    for (const id of createdPlanIds) {
      await query('DELETE FROM public.subscription_plans WHERE id = $1', [id]).catch(() => {});
    }
    for (const id of createdAdminIds) {
      await query('DELETE FROM public.platform_admins WHERE id = $1', [id]).catch(() => {});
    }
  });

  it('prevents privilege escalation and enforces granular permission boundaries', () => {
    const adminPerms = resolveEffectivePermissions({ role: 'admin' });
    expect(adminPerms['billing.manage']).toBe(false);
    expect(adminPerms['members.manage']).toBe(true);

    // Admin cannot promote to owner
    expect(() =>
      assertCanGrantRoleAndPermissions({
        actorRole: 'admin',
        actorPermissions: adminPerms,
        targetRole: 'owner',
      })
    ).toThrow();

    // Admin cannot grant billing.manage
    expect(() =>
      assertCanGrantRoleAndPermissions({
        actorRole: 'admin',
        actorPermissions: adminPerms,
        targetRole: 'manager',
        targetPermissions: { 'billing.manage': true },
      })
    ).toThrow();

    // WhatsApp Only has zero dashboard permissions
    const waOnly = resolveEffectivePermissions({
      role: 'employee',
      accessMode: 'whatsapp_only',
      customPermissions: { 'inbox.view_all': true },
    });
    expect(waOnly['inbox.view_assigned']).toBe(false);
    expect(waOnly['inbox.view_all']).toBe(false);
    expect(waOnly['inbox.reply']).toBe(false);
  });

  it('enforces two-company isolation, team/manager scoping, read-only WA, cycle rejection, deactivation, and M4 quotas', async () => {
    if (!hasDb) return;

    const pwd = await hashPassword('M5User!2026');
    const mkUser = async (tag: string) => {
      const r = await query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash) VALUES ($1, $2) RETURNING id`,
        [`m5-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, pwd]
      );
      createdUserIds.push(r.rows[0].id);
      return r.rows[0].id;
    };

    const ownerA = await mkUser('ownerA');
    const mgr1A = await mkUser('mgr1A');
    const mgr2A = await mkUser('mgr2A');
    const emp1A = await mkUser('emp1A');
    const emp2A = await mkUser('emp2A');
    const ownerB = await mkUser('ownerB');

    const acctARes = await query<{ id: string }>(
      `INSERT INTO public.accounts (name, status, access_type, owner_user_id)
       VALUES ($1, 'active', 'paid', $2) RETURNING id`,
      [`M5 Company A ${Date.now()}`, ownerA]
    );
    const acctBRes = await query<{ id: string }>(
      `INSERT INTO public.accounts (name, status, access_type, owner_user_id)
       VALUES ($1, 'active', 'paid', $2) RETURNING id`,
      [`M5 Company B ${Date.now()}`, ownerB]
    );
    const acctA = acctARes.rows[0].id;
    const acctB = acctBRes.rows[0].id;
    createdAccountIds.push(acctA, acctB);

    const mkProfile = async (uid: string, accountId: string, role: string) => {
      await query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name, email)
         VALUES ($1, $2, $3, $3, $4)`,
        [uid, accountId, role, `${uid}@example.com`]
      );
    };
    await mkProfile(ownerA, acctA, 'owner');
    await mkProfile(mgr1A, acctA, 'manager');
    await mkProfile(mgr2A, acctA, 'manager');
    await mkProfile(emp1A, acctA, 'employee');
    await mkProfile(emp2A, acctA, 'employee');
    await mkProfile(ownerB, acctB, 'owner');

    // Create 2 WhatsApp configs in Company A and 1 in Company B
    const mkWa = async (accountId: string, uid: string, phoneId: string) => {
      const r = await query<{ id: string }>(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token, display_name, status)
         VALUES ($1, $2, $3, 'enc_tok', $3, 'connected') RETURNING id`,
        [accountId, uid, phoneId]
      );
      return r.rows[0].id;
    };
    const wa1A = await mkWa(acctA, ownerA, `wa1A-${Date.now()}`);
    const wa2A = await mkWa(acctA, ownerA, `wa2A-${Date.now()}`);
    const wa1B = await mkWa(acctB, ownerB, `wa1B-${Date.now()}`);

    // Upsert Owner, Managers, and Employees in Company A
    const ownerAEmp = await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      userId: ownerA,
      fullName: 'Owner A',
      role: 'admin',
      accessMode: 'full_access',
    });
    await query(
      `UPDATE public.workspace_employees SET role = 'owner' WHERE id = $1`,
      [ownerAEmp.id]
    );

    const mgr1Emp = await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      userId: mgr1A,
      fullName: 'Manager 1A',
      role: 'manager',
      accessMode: 'limited_access',
    });
    const mgr2Emp = await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      userId: mgr2A,
      fullName: 'Manager 2A',
      role: 'manager',
      accessMode: 'limited_access',
    });

    // Teams in Company A: Team 1 -> mgr1Emp + wa1A; Team 2 -> mgr2Emp + wa2A
    const team1Id = await upsertWorkspaceTeam({
      accountId: acctA,
      actorUserId: ownerA,
      name: 'Team Alpha',
      managerEmployeeId: mgr1Emp.id,
      whatsappAssignments: [{ whatsapp_config_id: wa1A, access_level: 'reply' }],
    });
    const team2Id = await upsertWorkspaceTeam({
      accountId: acctA,
      actorUserId: ownerA,
      name: 'Team Beta',
      managerEmployeeId: mgr2Emp.id,
      whatsappAssignments: [{ whatsapp_config_id: wa2A, access_level: 'reply' }],
    });

    // Employee 1 in Team 1 (read_only on wa1A), Employee 2 in Team 2 (reply on wa2A)
    const emp1Rec = await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      userId: emp1A,
      fullName: 'Emp 1A',
      role: 'employee',
      accessMode: 'limited_access',
      teamId: team1Id,
      reportingManagerId: mgr1Emp.id,
      assignedWhatsappConfigIds: [wa1A],
      whatsappAccessLevels: { [wa1A]: 'read_only' },
    });
    await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      userId: emp2A,
      fullName: 'Emp 2A',
      role: 'employee',
      accessMode: 'limited_access',
      teamId: team2Id,
      reportingManagerId: mgr2Emp.id,
      assignedWhatsappConfigIds: [wa2A],
    });

    // Reporting cycle detection (mgr1Emp -> emp1Rec -> mgr1Emp must fail)
    await expect(
      upsertWorkspaceEmployee({
        accountId: acctA,
        actorUserId: ownerA,
        employeeId: mgr1Emp.id,
        fullName: 'Manager 1A',
        role: 'manager',
        accessMode: 'limited_access',
        reportingManagerId: emp1Rec.id,
      })
    ).rejects.toThrow(/cycle/i);

    // Last-owner deactivation protection
    await expect(
      upsertWorkspaceEmployee({
        accountId: acctA,
        actorUserId: ownerA,
        employeeId: ownerAEmp.id,
        fullName: 'Owner A',
        role: 'admin',
        accessMode: 'full_access',
        isActive: false,
      })
    ).rejects.toThrow(/last active company owner/i);

    // Create conversations in Team 1 (wa1A), Team 2 (wa2A), and Company B (wa1B)
    const mkConv = async (accountId: string, uid: string, waId: string, phone: string) => {
      const cRes = await query<{ id: string }>(
        `INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES ($1, $2, $3, $3) RETURNING id`,
        [accountId, uid, phone]
      );
      const vRes = await query<{ id: string }>(
        `INSERT INTO public.conversations (account_id, user_id, contact_id, whatsapp_config_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [accountId, uid, cRes.rows[0].id, waId]
      );
      return vRes.rows[0].id;
    };
    const convTeam1 = await mkConv(acctA, ownerA, wa1A, '+919000000001');
    const convTeam2 = await mkConv(acctA, ownerA, wa2A, '+919000000002');
    const convB = await mkConv(acctB, ownerB, wa1B, '+919000000003');

    // Manager 1 can access Team 1 conversation, DENIED Team 2 & Company B
    await expect(
      assertUserCanAccessConversation({
        accountId: acctA,
        userId: mgr1A,
        role: 'manager',
        conversationId: convTeam1,
      })
    ).resolves.toBeTruthy();

    await expect(
      assertUserCanAccessConversation({
        accountId: acctA,
        userId: mgr1A,
        role: 'manager',
        conversationId: convTeam2,
      })
    ).rejects.toThrow();

    await expect(
      assertUserCanAccessConversation({
        accountId: acctA,
        userId: mgr1A,
        role: 'manager',
        conversationId: convB,
      })
    ).rejects.toThrow();

    // Emp 1A has read_only on wa1A -> can view, DENIED reply
    await expect(
      assertUserCanAccessConversation({
        accountId: acctA,
        userId: emp1A,
        role: 'employee',
        conversationId: convTeam1,
      })
    ).resolves.toBeTruthy();

    await expect(
      assertUserCanReplyOnConversation({
        accountId: acctA,
        userId: emp1A,
        role: 'employee',
        conversationId: convTeam1,
      })
    ).rejects.toThrow(/read-only/i);

    // Deactivating Emp 1A revokes ONLY Company A session while leaving Company B session active
    await query(
      `INSERT INTO public.account_memberships (account_id, user_id, role, is_active)
       VALUES ($1, $2, 'employee', true), ($3, $2, 'employee', true)
       ON CONFLICT (account_id, user_id) DO NOTHING`,
      [acctA, emp1A, acctB]
    );
    await query(
      `INSERT INTO public.user_sessions (user_id, account_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day'),
              ($1, $4, $5, now() + interval '1 day')`,
      [emp1A, acctA, `tokA-${Date.now()}`, acctB, `tokB-${Date.now()}`]
    );

    await upsertWorkspaceEmployee({
      accountId: acctA,
      actorUserId: ownerA,
      employeeId: emp1Rec.id,
      fullName: 'Emp 1A',
      role: 'employee',
      accessMode: 'limited_access',
      isActive: false,
    });

    const sessA = await query<{ revoked_at: string | null }>(
      `SELECT revoked_at::text FROM public.user_sessions WHERE user_id = $1 AND account_id = $2`,
      [emp1A, acctA]
    );
    const sessB = await query<{ revoked_at: string | null }>(
      `SELECT revoked_at::text FROM public.user_sessions WHERE user_id = $1 AND account_id = $2`,
      [emp1A, acctB]
    );
    expect(sessA.rows[0]?.revoked_at).not.toBeNull();
    expect(sessB.rows[0]?.revoked_at).toBeNull();

    // Verify M4 Broadcast & AI Token quota enforcement with Phase M5 resolvers
    const m5Plan = await createPlan({
      code: `m5_plan_${Date.now()}`,
      name: 'M5 Quota Plan',
      planType: 'commercial',
      limits: {
        employees: { mode: 'limited', limit: 10 },
        whatsapp_accounts: { mode: 'limited', limit: 2 },
        ai_requests: { mode: 'limited', limit: 5 },
        ai_tokens: { mode: 'limited', limit: 100 },
        broadcast_recipients: { mode: 'limited', limit: 3 },
      },
      features: {
        shared_inbox: true,
        broadcasts: true,
        ai_agents: true,
        ai_auto_replies: true,
      },
      admin: adminCtx,
    });
    createdPlanIds.push(m5Plan.planId);

    await assignPlanToCompany({
      companyId: acctA,
      planId: m5Plan.planId,
      mode: 'immediate',
      reason: 'M5 quota test',
      admin: adminCtx,
    });

    // Broadcast recipient limit (3) rejects 4 recipients
    await expect(
      reserveMeteredUsage({
        accountId: acctA,
        metricKey: 'broadcast_recipients',
        amount: 4,
        idempotencyKey: `bc-m5-${Date.now()}`,
      })
    ).rejects.toThrow(QuotaExceededError);

    // AI token limit (100) rejects bounded 200-token reservation before external provider call
    await expect(
      withAiMeteredUsage({
        accountId: acctA,
        idempotencyPrefix: `ai-m5-${Date.now()}`,
        boundedTokens: 200,
        fn: async () => ({ usage: { promptTokens: 50, completionTokens: 50 } }),
      })
    ).rejects.toThrow(QuotaExceededError);

    // WhatsApp onboarding quota (2): acctA already has 2 connected numbers -> 3rd fails
    await expect(
      reserveResourceQuota({
        accountId: acctA,
        resourceKey: 'whatsapp_accounts',
      })
    ).rejects.toThrow(QuotaExceededError);
  });

  it('rehearses populated Phase L6 (0001-0020) upgrade to Phase M5 (0021-0025) under NOSUPERUSER NOBYPASSRLS migrator', async () => {
    let hasPg = false;
    try {
      execFileSync('which', ['initdb'], { stdio: 'ignore' });
      execFileSync('which', ['pg_ctl'], { stdio: 'ignore' });
      hasPg = true;
    } catch {
      hasPg = false;
    }
    if (!hasPg) return;

    const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-l6-m5-'));
    const port = await getFreePort();
    execFileSync('initdb', ['-D', pgDir, '-U', 'postgres', '-A', 'trust'], {
      stdio: 'ignore',
    });
    execFileSync(
      'pg_ctl',
      ['-D', pgDir, '-l', path.join(pgDir, 'pg.log'), '-o', `-p ${port} -k ${pgDir}`, 'start'],
      { stdio: 'ignore' }
    );

    const suPool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
    let migPool: Pool | null = null;
    try {
      await suPool.query(`CREATE ROLE businzcalls_migrator LOGIN PASSWORD 'mig' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE ROLE businzcalls_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE ROLE businzcalls_admin LOGIN PASSWORD 'adm' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE ROLE businzcalls_auth LOGIN PASSWORD 'auth' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE ROLE businzcalls_worker LOGIN PASSWORD 'wrk' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE ROLE businzcalls_webhook LOGIN PASSWORD 'whk' NOSUPERUSER NOBYPASSRLS`);
      await suPool.query(`CREATE DATABASE l6_m5_rehearsal OWNER businzcalls_migrator`);
      await suPool.end();

      migPool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'businzcalls_migrator',
        password: 'mig',
        database: 'l6_m5_rehearsal',
      });

      const migDir = path.join(process.cwd(), 'db/migrations');
      const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();

      // 1. Apply Phase L6 (0001 - 0020)
      for (const f of files.filter((x) => x <= '0020_z')) {
        await migPool.query(fs.readFileSync(path.join(migDir, f), 'utf8'));
      }

      // 2. Populate realistic Phase L6 company + owner + WhatsApp config
      const uRes = await migPool.query<{ id: string }>(
        `INSERT INTO public.users (email, password_hash) VALUES ('vrm-l6@example.com', 'hash') RETURNING id`
      );
      const aRes = await migPool.query<{ id: string }>(
        `INSERT INTO public.accounts (name) VALUES ('VRM L6 Company') RETURNING id`
      );
      await migPool.query(
        `INSERT INTO public.profiles (user_id, account_id, account_role, full_name, email)
         VALUES ($1, $2, 'owner', 'VRM Owner', 'vrm-l6@example.com')`,
        [uRes.rows[0].id, aRes.rows[0].id]
      );
      await migPool.query(
        `SELECT set_config('app.account_id', $1, false), set_config('app.user_id', $2, false)`,
        [aRes.rows[0].id, uRes.rows[0].id]
      );
      await migPool.query(
        `INSERT INTO public.whatsapp_config (account_id, user_id, phone_number_id, access_token, status)
         VALUES ($1, $2, '999000111', 'tok', 'connected')`,
        [aRes.rows[0].id, uRes.rows[0].id]
      );

      // 3. Upgrade populated L6 DB through 0021 - 0025 under restricted migrator role!
      for (const f of files.filter((x) => x > '0020_z')) {
        await migPool.query(fs.readFileSync(path.join(migDir, f), 'utf8'));
      }

      // 4. Verify VRM L6 company retained active access & legacy_unrestricted assignment
      const acctCheck = await migPool.query<{ status: string; access_type: string }>(
        `SELECT status, access_type FROM public.accounts WHERE id = $1`,
        [aRes.rows[0].id]
      );
      expect(acctCheck.rows[0].status).toBe('active');
      expect(acctCheck.rows[0].access_type).toBe('paid');

      const cpaCheck = await migPool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM public.company_plan_assignments WHERE account_id = $1`,
        [aRes.rows[0].id]
      );
      expect(Number(cpaCheck.rows[0].count)).toBe(1);
    } finally {
      if (migPool) await migPool.end().catch(() => {});
      execFileSync('pg_ctl', ['-D', pgDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  });
});
