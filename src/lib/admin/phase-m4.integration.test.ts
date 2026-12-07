import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '@/lib/db/pool';
import { hashPassword } from '@/lib/auth/password';
import { type PlatformAdminContext } from './auth';
import { createCompanyWithOwnerInvitation } from './companies';
import {
  assignPlanToCompany,
  createPlan,
  duplicatePlan,
  getCompanyEntitlementDetailsForAdmin,
  PlanAdminError,
  previewPlanVersionImpact,
  updateCompanyOverrides,
  updatePlanVersion,
} from './plans';
import {
  normalizeLimitSpec,
  normalizePlanLimits,
} from '@/lib/entitlements/plans';
import {
  assertFeatureEnabled,
  commitResourceReservation,
  getOrCreateBillingPeriod,
  QuotaExceededError,
  reconcileMeteredUsage,
  releaseResourceReservation,
  reserveMeteredUsage,
  reserveResourceQuota,
  resolveCompanyPlanTerms,
} from '@/lib/entitlements/quotas';
import { EntitlementError } from '@/lib/entitlements/service';

const createdAccountIds: string[] = [];
const createdPlanIds: string[] = [];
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

describe('Phase M4 — Dynamic Subscription Plans & Quota Enforcement', () => {
  let hasDb = false;

  beforeAll(async () => {
    hasDb = await dbAvailable();
    if (!hasDb) return;

    const email = `m4-admin-${Date.now()}@businz.local`;
    const pwdHash = await hashPassword('M4TestAdmin!2026');
    const res = await query<{ id: string }>(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, 'M4 Test Admin', $2, 'super_admin', true)
       RETURNING id`,
      [email, pwdHash]
    );
    const adminId = res.rows[0].id;
    createdAdminIds.push(adminId);
    testAdmin = {
      adminId,
      sessionId: crypto.randomUUID(),
      email,
      fullName: 'M4 Test Admin',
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
    for (const id of createdPlanIds) {
      await query('DELETE FROM public.subscription_plans WHERE id = $1', [id]).catch(() => {});
    }
    for (const id of createdAdminIds) {
      await query('DELETE FROM public.platform_admins WHERE id = $1', [id]).catch(() => {});
    }
  });

  it('strictly validates limits and never treats missing or invalid values as unlimited', () => {
    expect(normalizeLimitSpec(undefined)).toEqual({ mode: 'disabled', limit: 0 });
    expect(normalizeLimitSpec(null)).toEqual({ mode: 'disabled', limit: 0 });
    expect(normalizeLimitSpec({ mode: 'limited', limit: -5 })).toEqual({
      mode: 'disabled',
      limit: 0,
    });
    expect(normalizeLimitSpec({ mode: 'unlimited' })).toEqual({
      mode: 'unlimited',
      limit: null,
    });
    const map = normalizePlanLimits({
      employees: { mode: 'limited', limit: 5 },
    });
    expect(map.employees).toEqual({ mode: 'limited', limit: 5 });
    expect(map.whatsapp_accounts).toEqual({ mode: 'disabled', limit: 0 });
  });

  it('supports plan creation, duplication, versioning, impact preview, assignment, and overrides', async () => {
    if (!hasDb) return;

    const code = `m4_pro_${Date.now()}`;
    const createdPlan = await createPlan({
      code,
      name: 'M4 Pro',
      planType: 'commercial',
      priceMonthly: 2999,
      limits: {
        employees: { mode: 'limited', limit: 3 },
        admins: { mode: 'limited', limit: 1 },
        managers: { mode: 'disabled', limit: 0 },
        whatsapp_accounts: { mode: 'limited', limit: 2 },
        ai_agents: { mode: 'limited', limit: 2 },
        ai_requests: { mode: 'limited', limit: 10 },
        ai_tokens: { mode: 'unlimited', limit: null },
        crm_integrations: { mode: 'limited', limit: 1 },
        api_keys: { mode: 'limited', limit: 2 },
        mcp_connections: { mode: 'disabled', limit: 0 },
        broadcast_recipients: { mode: 'limited', limit: 50 },
        storage_mb: { mode: 'limited', limit: 100 },
      },
      features: {
        shared_inbox: true,
        ai_agents: true,
        mcp_integrations: false,
      },
      admin: testAdmin,
    });
    createdPlanIds.push(createdPlan.planId);

    const dup = await duplicatePlan({
      sourcePlanId: createdPlan.planId,
      admin: testAdmin,
    });
    createdPlanIds.push(dup.planId);
    expect(dup.versionNumber).toBe(1);

    // Create two isolated companies
    const c1 = await createCompanyWithOwnerInvitation({
      name: `M4 Co 1 ${Date.now()}`,
      ownerFullName: 'Owner 1',
      ownerEmail: `m4-o1-${Date.now()}@example.com`,
      accessType: 'paid',
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    const c2 = await createCompanyWithOwnerInvitation({
      name: `M4 Co 2 ${Date.now()}`,
      ownerFullName: 'Owner 2',
      ownerEmail: `m4-o2-${Date.now()}@example.com`,
      accessType: 'paid',
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    createdAccountIds.push(c1.company.id, c2.company.id);

    // Existing unassigned company falls back to legacy_unrestricted without surprise restriction
    const legacyTerms = await resolveCompanyPlanTerms(c1.company.id);
    expect(legacyTerms.planCode).toBe('legacy_unrestricted');
    expect(legacyTerms.effectiveLimits.employees.mode).toBe('unlimited');

    // Assign M4 Pro to Company 1
    await assignPlanToCompany({
      companyId: c1.company.id,
      planId: createdPlan.planId,
      mode: 'immediate',
      reason: 'Commercial onboarding',
      admin: testAdmin,
    });

    // Impact preview reflects 1 assigned company
    const impact = await previewPlanVersionImpact(createdPlan.planId);
    expect(impact.affectedCount).toBe(1);

    // Update plan to v2 for new_only -> Company 1 preserves v1 snapshot!
    const v2 = await updatePlanVersion({
      planId: createdPlan.planId,
      limits: {
        employees: { mode: 'limited', limit: 10 },
      },
      features: { shared_inbox: true, mcp_integrations: true },
      changeNotes: 'Bumped default limits in v2',
      applyScope: 'new_only',
      admin: testAdmin,
    });
    expect(v2.versionNumber).toBe(2);

    const c1TermsAfterV2 = await resolveCompanyPlanTerms(c1.company.id);
    expect(c1TermsAfterV2.versionNumber).toBe(1);
    expect(c1TermsAfterV2.effectiveLimits.employees.limit).toBe(3);

    // Feature enforcement: mcp_integrations is disabled on v1
    await expect(assertFeatureEnabled(c1.company.id, 'mcp_integrations')).rejects.toThrow(
      EntitlementError
    );

    // Company-specific override & reset
    await updateCompanyOverrides({
      companyId: c1.company.id,
      limitOverrides: { employees: { mode: 'limited', limit: 5 } },
      reason: 'Custom negotiated employee count',
      admin: testAdmin,
    });
    const withOv = await resolveCompanyPlanTerms(c1.company.id);
    expect(withOv.effectiveLimits.employees.limit).toBe(5);
    expect(withOv.overriddenLimitKeys).toContain('employees');

    await updateCompanyOverrides({
      companyId: c1.company.id,
      resetLimitKeys: ['employees'],
      reason: 'Reset to plan default',
      admin: testAdmin,
    });
    const afterReset = await resolveCompanyPlanTerms(c1.company.id);
    expect(afterReset.effectiveLimits.employees.limit).toBe(3);

    // Reason is required
    await expect(
      updateCompanyOverrides({
        companyId: c1.company.id,
        limitOverrides: {},
        reason: '   ',
        admin: testAdmin,
      })
    ).rejects.toThrow(PlanAdminError);

    // Company 2 remains unaffected
    const c2Terms = await resolveCompanyPlanTerms(c2.company.id);
    expect(c2Terms.planCode).toBe('legacy_unrestricted');
  });

  it('enforces concurrent quota reservations, failed reservation release, and metered usage idempotency + rollover', async () => {
    if (!hasDb) return;

    const code = `m4_conc_${Date.now()}`;
    const plan = await createPlan({
      code,
      name: 'M4 Concurrency Plan',
      planType: 'commercial',
      limits: {
        employees: { mode: 'limited', limit: 3 },
        whatsapp_accounts: { mode: 'limited', limit: 1 },
        ai_agents: { mode: 'limited', limit: 1 },
        ai_requests: { mode: 'limited', limit: 2 },
        ai_tokens: { mode: 'unlimited', limit: null },
        crm_integrations: { mode: 'limited', limit: 1 },
        api_keys: { mode: 'limited', limit: 1 },
        mcp_connections: { mode: 'disabled', limit: 0 },
        broadcast_recipients: { mode: 'limited', limit: 10 },
        storage_mb: { mode: 'limited', limit: 5 },
      },
      features: {
        shared_inbox: true,
        ai_auto_replies: true,
      },
      admin: testAdmin,
    });
    createdPlanIds.push(plan.planId);

    const co = await createCompanyWithOwnerInvitation({
      name: `M4 Conc Co ${Date.now()}`,
      ownerFullName: 'Conc Owner',
      ownerEmail: `m4-conc-${Date.now()}@example.com`,
      accessType: 'paid',
      baseUrl: 'http://localhost:3005',
      admin: testAdmin,
    });
    createdAccountIds.push(co.company.id);

    await assignPlanToCompany({
      companyId: co.company.id,
      planId: plan.planId,
      mode: 'immediate',
      reason: 'Concurrency test',
      admin: testAdmin,
    });

    // 1 pending owner invitation already exists (1/3), so 5 concurrent employee reservations -> 2 succeed, 3 fail
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        reserveResourceQuota({
          accountId: co.company.id,
          resourceKey: 'employees',
        })
      )
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(QuotaExceededError);
    }

    // WhatsApp reservation -> release frees slot immediately
    const wa1 = await reserveResourceQuota({
      accountId: co.company.id,
      resourceKey: 'whatsapp_accounts',
    });
    await expect(
      reserveResourceQuota({
        accountId: co.company.id,
        resourceKey: 'whatsapp_accounts',
      })
    ).rejects.toThrow(QuotaExceededError);

    await releaseResourceReservation(wa1.reservationId);
    const wa2 = await reserveResourceQuota({
      accountId: co.company.id,
      resourceKey: 'whatsapp_accounts',
    });
    await commitResourceReservation(wa2.reservationId);

    // Disabled quota (mcp_connections: 0) blocks immediately
    await expect(
      reserveResourceQuota({
        accountId: co.company.id,
        resourceKey: 'mcp_connections',
      })
    ).rejects.toThrow(QuotaExceededError);

    // Metered AI request reservation + idempotency + unknown/released handling
    const jan = new Date('2026-01-15T10:00:00.000Z');
    const feb = new Date('2026-02-01T00:00:00.000Z');
    const r1 = await reserveMeteredUsage({
      accountId: co.company.id,
      metricKey: 'ai_requests',
      amount: 1,
      idempotencyKey: 'ai-idem-1',
      now: jan,
    });
    expect(r1.alreadyReserved).toBe(false);

    // Duplicate retry with same key does not consume a second slot
    const r1Dup = await reserveMeteredUsage({
      accountId: co.company.id,
      metricKey: 'ai_requests',
      amount: 1,
      idempotencyKey: 'ai-idem-1',
      now: jan,
    });
    expect(r1Dup.alreadyReserved).toBe(true);

    await reconcileMeteredUsage({
      accountId: co.company.id,
      idempotencyKey: 'ai-idem-1',
      status: 'committed',
      actualAmount: 1,
      inputTokens: 120,
      outputTokens: 45,
    });

    // Failed / unknown provider outcome never charges billable usage
    await reserveMeteredUsage({
      accountId: co.company.id,
      metricKey: 'ai_requests',
      amount: 1,
      idempotencyKey: 'ai-idem-fail',
      now: jan,
    });
    await reconcileMeteredUsage({
      accountId: co.company.id,
      idempotencyKey: 'ai-idem-fail',
      status: 'unknown',
    });

    const janPeriod = await getOrCreateBillingPeriod(co.company.id, jan);
    const febPeriod = await getOrCreateBillingPeriod(co.company.id, feb);
    expect(janPeriod.ai_requests_used).toBe(1);
    expect(janPeriod.ai_input_tokens_used).toBe(120);
    expect(febPeriod.periodId).not.toBe(janPeriod.periodId);
    expect(febPeriod.ai_requests_used).toBe(0);

    // Admin entitlement details reflects usage cleanly
    const details = await getCompanyEntitlementDetailsForAdmin(co.company.id);
    expect(details.usage.employees).toBe(3);
  });
});
