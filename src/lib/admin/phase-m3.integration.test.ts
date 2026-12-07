import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { query } from '@/lib/db/pool';
import { createCompanyWithOwnerInvitation } from './companies';
import {
  activateManualSubscription,
  listTrialsForAdmin,
  performTrialAction,
  processTrialExpiryNotifications,
  TrialLifecycleError,
} from './trials';
import { type PlatformAdminContext } from './auth';
import {
  assertCompanyOutboundAllowed,
  assertCompanyReadAllowed,
  checkCompanyOutboundEligibility,
  EntitlementError,
  evaluateCompanyAccess,
  formatInCompanyTimezone,
  getCompanyEntitlement,
} from '@/lib/entitlements/service';
import { redeemInvitationForNewUser } from '@/lib/auth/redeem-invitation';
import { hashInviteToken } from '@/lib/auth/invitations';
import { hashPassword } from '@/lib/auth/password';

const createdAccountIds: string[] = [];
const createdUserIds: string[] = [];
const createdAdminIds: string[] = [];

let testAdmin: PlatformAdminContext;

async function dbAvailable(): Promise<boolean> {
  try {
    await query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

describe('Phase M3 — Trial Management & Subscription Lifecycle', () => {
  let hasDb = false;

  beforeAll(async () => {
    hasDb = await dbAvailable();
    if (!hasDb) return;

    const email = `m3-admin-${Date.now()}@businz.local`;
    const pwdHash = await hashPassword('M3TestAdmin!2026');
    const res = await query<{ id: string }>(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, 'M3 Test Admin', $2, 'super_admin', true)
       RETURNING id`,
      [email, pwdHash]
    );
    const adminId = res.rows[0].id;
    createdAdminIds.push(adminId);
    testAdmin = {
      adminId,
      sessionId: crypto.randomUUID(),
      email,
      fullName: 'M3 Test Admin',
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
    for (const id of createdAdminIds) {
      await query('DELETE FROM public.platform_admins WHERE id = $1', [id]).catch(() => {});
    }
  });

  it('evaluates exact trial expiry and grace boundaries with controlled clocks', () => {
    const baseRow = {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Clock Boundary Co',
      timezone: 'Asia/Kolkata',
      status: 'trial',
      access_type: 'free_trial',
      trial_days: 14,
      trial_starts_at: '2026-01-01T00:00:00.000Z',
      trial_ends_at: '2026-01-15T00:00:00.000Z',
      trial_start_policy: 'on_owner_accept',
      trial_grace_days: 3,
      trial_grace_ends_at: '2026-01-18T00:00:00.000Z',
      expiry_behavior: 'read_only',
      subscription_ends_at: null,
      configured_limits: {},
      enabled_features: null,
      owner_user_id: '00000000-0000-0000-0000-000000000002',
      lifecycle_version: 1,
    };

    // 10 days before expiry -> trial_active
    const active = evaluateCompanyAccess(baseRow, new Date('2026-01-05T00:00:00.000Z'));
    expect(active.effectiveState).toBe('trial_active');
    expect(active.canExecuteOutbound).toBe(true);
    expect(active.daysRemaining).toBe(10);

    // 1 second before expiry -> trial_expiring_soon
    const beforeExpiry = evaluateCompanyAccess(baseRow, new Date('2026-01-14T23:59:59.000Z'));
    expect(beforeExpiry.effectiveState).toBe('trial_expiring_soon');
    expect(beforeExpiry.canExecuteOutbound).toBe(true);

    // Exact expiry timestamp -> enters grace period
    const atExpiry = evaluateCompanyAccess(baseRow, new Date('2026-01-15T00:00:00.000Z'));
    expect(atExpiry.effectiveState).toBe('trial_grace_period');
    expect(atExpiry.isGracePeriod).toBe(true);
    expect(atExpiry.canExecuteOutbound).toBe(true);

    // Exact grace expiry -> trial_expired (read_only)
    const afterGrace = evaluateCompanyAccess(baseRow, new Date('2026-01-18T00:00:00.000Z'));
    expect(afterGrace.effectiveState).toBe('trial_expired');
    expect(afterGrace.isExpired).toBe(true);
    expect(afterGrace.isReadOnly).toBe(true);
    expect(afterGrace.canReadHistorical).toBe(true);
    expect(afterGrace.canWriteOperational).toBe(false);
    expect(afterGrace.canExecuteOutbound).toBe(false);

    // Blocked expiry behavior
    const blocked = evaluateCompanyAccess(
      { ...baseRow, expiry_behavior: 'blocked' },
      new Date('2026-01-18T00:00:00.000Z')
    );
    expect(blocked.isBlocked).toBe(true);
    expect(blocked.canReadHistorical).toBe(false);
    expect(blocked.canAccessRenewalPage).toBe(true);

    // Suspension always overrides paid or trial access
    const suspendedPaid = evaluateCompanyAccess(
      { ...baseRow, status: 'suspended', access_type: 'paid' },
      new Date('2026-01-05T00:00:00.000Z')
    );
    expect(suspendedPaid.effectiveState).toBe('suspended');
    expect(suspendedPaid.isBlocked).toBe(true);
    expect(suspendedPaid.canExecuteOutbound).toBe(false);

    // Timezone formatting
    const formatted = formatInCompanyTimezone('2026-01-15T00:00:00.000Z', 'Asia/Kolkata');
    expect(formatted).toContain('15');
    expect(formatted).toContain('2026');
  });

  it('starts trial only on owner acceptance and prevents duplicate activation', async () => {
    if (!hasDb) return;

    const ownerEmail = `m3-owner-${Date.now()}@example.com`;
    const created = await createCompanyWithOwnerInvitation({
      name: `M3 Trial Co ${Date.now()}`,
      ownerFullName: 'M3 Owner',
      ownerEmail,
      accessType: 'free_trial',
      trialDays: 14,
      trialStartPolicy: 'on_owner_accept',
      trialGraceDays: 2,
      expiryBehavior: 'read_only',
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    createdAccountIds.push(created.company.id);

    // Pending invitation must NOT consume trial period
    const pendingEnt = await getCompanyEntitlement(created.company.id);
    expect(pendingEnt?.effectiveState).toBe('pending_activation');
    expect(pendingEnt?.trialStartsAt).toBeNull();
    expect(pendingEnt?.trialEndsAt).toBeNull();

    // Owner accepts invitation -> trial starts atomically
    const rawToken = created.invitationUrl.split('/join/')[1];
    const pwdHash = await hashPassword('OwnerPass!2026');
    const redeemed = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(rawToken),
      emailInput: ownerEmail,
      passwordHash: pwdHash,
      fullName: 'M3 Owner',
    });
    expect(redeemed.status).toBe(201);
    if (redeemed.userId) createdUserIds.push(redeemed.userId);

    const activeEnt = await getCompanyEntitlement(created.company.id);
    expect(activeEnt?.effectiveState).toBe('trial_active');
    expect(activeEnt?.trialStartsAt).not.toBeNull();
    expect(activeEnt?.trialEndsAt).not.toBeNull();
    expect(activeEnt?.trialGraceEndsAt).not.toBeNull();

    // Duplicate trial activation must fail with 409
    await expect(
      performTrialAction({
        companyId: created.company.id,
        action: 'start_trial',
        reason: 'Duplicate check',
        admin: testAdmin,
      })
    ).rejects.toThrow(TrialLifecycleError);
  });

  it('enforces extensions, early termination, optimistic locking, suspension override, and outbound blocking', async () => {
    if (!hasDb) return;

    const ownerEmail = `m3-enf-${Date.now()}@example.com`;
    const created = await createCompanyWithOwnerInvitation({
      name: `M3 Enforce Co ${Date.now()}`,
      ownerFullName: 'Enforce Owner',
      ownerEmail,
      accessType: 'free_trial',
      trialDays: 7,
      trialStartPolicy: 'on_creation',
      expiryBehavior: 'read_only',
      enabledFeatures: { mcp: false, voice_calling: true },
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    createdAccountIds.push(created.company.id);

    // Feature toggle enforcement (MCP disabled)
    await expect(assertCompanyOutboundAllowed(created.company.id, 'mcp')).rejects.toThrow(
      EntitlementError
    );
    await expect(assertCompanyOutboundAllowed(created.company.id, 'voice_calling')).resolves.toBeTruthy();

    // Extend trial + optimistic concurrency check
    const initial = await getCompanyEntitlement(created.company.id);
    const extended = await performTrialAction({
      companyId: created.company.id,
      action: 'extend_trial',
      extendDays: 7,
      reason: 'Customer requested extra evaluation week',
      expectedVersion: initial!.lifecycleVersion,
      admin: testAdmin,
    });
    expect(extended.trialDays).toBe(14);

    // Stale lifecycle version must reject with 409
    await expect(
      performTrialAction({
        companyId: created.company.id,
        action: 'grant_grace',
        graceDays: 3,
        reason: 'Stale version test',
        expectedVersion: initial!.lifecycleVersion,
        admin: testAdmin,
      })
    ).rejects.toThrow(TrialLifecycleError);

    // Early termination -> read-only expired
    const ended = await performTrialAction({
      companyId: created.company.id,
      action: 'end_trial_early',
      reason: 'Abuse prevention test',
      admin: testAdmin,
    });
    expect(ended.effectiveState).toBe('trial_expired');
    expect(ended.isReadOnly).toBe(true);

    // Outbound blocked, read-only historical allowed
    await expect(assertCompanyOutboundAllowed(created.company.id)).rejects.toThrow(EntitlementError);
    const elig = await checkCompanyOutboundEligibility(created.company.id, 'ai_automation');
    expect(elig.allowed).toBe(false);
    await expect(assertCompanyReadAllowed(created.company.id)).resolves.toBeTruthy();

    // Manual paid activation & renewal supersedes prior subscription without overlap
    const sub1 = await activateManualSubscription({
      companyId: created.company.id,
      accessType: 'paid',
      billingCycle: 'monthly',
      amountReceived: 4999,
      currency: 'INR',
      paymentReference: 'UTR-001',
      notes: 'First monthly payment',
      admin: testAdmin,
    });
    expect(sub1.status).toBe('active');

    const sub2 = await activateManualSubscription({
      companyId: created.company.id,
      accessType: 'paid',
      billingCycle: 'quarterly',
      amountReceived: 12999,
      currency: 'INR',
      paymentReference: 'UTR-002',
      notes: 'Quarterly renewal',
      admin: testAdmin,
    });
    expect(sub2.status).toBe('active');

    const activeSubs = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.company_subscriptions WHERE account_id = $1 AND status = 'active'`,
      [created.company.id]
    );
    expect(Number(activeSubs.rows[0].count)).toBe(1);

    // Explicit suspension overrides paid access and blocks subscription activation
    await performTrialAction({
      companyId: created.company.id,
      action: 'suspend',
      reason: 'Compliance hold',
      admin: testAdmin,
    });
    await expect(assertCompanyReadAllowed(created.company.id)).rejects.toThrow(EntitlementError);
    await expect(
      activateManualSubscription({
        companyId: created.company.id,
        accessType: 'paid',
        billingCycle: 'annual',
        notes: 'Should not override suspension',
        admin: testAdmin,
      })
    ).rejects.toThrow(TrialLifecycleError);

    // Reactivate restores active paid state
    const reactivated = await performTrialAction({
      companyId: created.company.id,
      action: 'reactivate',
      reason: 'Compliance cleared',
      admin: testAdmin,
    });
    expect(reactivated.effectiveState).toBe('paid_active');
  });

  it('dispatches trial expiry notifications idempotently without duplicates and isolates companies', async () => {
    if (!hasDb) return;

    const ownerEmail = `m3-notif-${Date.now()}@example.com`;
    const created = await createCompanyWithOwnerInvitation({
      name: `M3 Notify Co ${Date.now()}`,
      ownerFullName: 'Notify Owner',
      ownerEmail,
      accessType: 'free_trial',
      trialDays: 14,
      trialStartPolicy: 'on_owner_accept',
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    createdAccountIds.push(created.company.id);

    const rawToken = created.invitationUrl.split('/join/')[1];
    const redeemed = await redeemInvitationForNewUser({
      tokenHash: hashInviteToken(rawToken),
      emailInput: ownerEmail,
      passwordHash: await hashPassword('NotifyPass!2026'),
      fullName: 'Notify Owner',
    });
    if (redeemed.userId) createdUserIds.push(redeemed.userId);

    const ent = await getCompanyEntitlement(created.company.id);
    const expiryMs = new Date(ent!.trialEndsAt!).getTime();
    const emailMock = vi.fn(async (_payload: { accountId: string }) => {});

    // 2.5 days before expiry -> triggers 3-day warning once
    const at3d = new Date(expiryMs - 2.5 * 24 * 60 * 60 * 1000);
    const run1 = await processTrialExpiryNotifications(at3d, emailMock);
    const forThis1 = run1.milestones.filter((m) => m.accountId === created.company.id);
    expect(forThis1).toHaveLength(1);
    expect(forThis1[0].type).toBe('trial_expiry_warning');
    const callsAfterRun1 = (emailMock.mock.calls as Array<[{ accountId: string }]>).filter(
      (c) => c[0]?.accountId === created.company.id
    ).length;
    expect(callsAfterRun1).toBe(1);

    // Re-running at the same window must NOT duplicate notification
    const run2 = await processTrialExpiryNotifications(at3d, emailMock);
    const forThis2 = run2.milestones.filter((m) => m.accountId === created.company.id);
    expect(forThis2).toHaveLength(0);
    const callsAfterRun2 = (emailMock.mock.calls as Array<[{ accountId: string }]>).filter(
      (c) => c[0]?.accountId === created.company.id
    ).length;
    expect(callsAfterRun2).toBe(1);

    // Verify listTrialsForAdmin returns company
    const listed = await listTrialsForAdmin({ search: created.company.name });
    expect(listed.some((r) => r.id === created.company.id)).toBe(true);
  });
});
