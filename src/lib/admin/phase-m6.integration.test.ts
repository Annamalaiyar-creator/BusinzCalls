import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '@/lib/db/pool';
import { hashPassword } from '@/lib/auth/password';
import { type PlatformAdminContext } from './auth';
import { createCompanyWithOwnerInvitation } from './companies';
import { assignPlanToCompany, createPlan } from './plans';
import {
  evaluateAndDispatchUsageAlerts,
  generateMonitoringCsvExport,
  getPlatformMonitoringOverview,
  getSystemHealthSnapshot,
  upsertAiProviderPricing,
} from './monitoring';
import {
  resolveUtcDateRange,
  sanitizeCsvCell,
} from '@/lib/monitoring/date-ranges';
import { reserveResourceQuota } from '@/lib/entitlements/quotas';

const createdAccountIds: string[] = [];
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

describe('Phase M6 — Platform Usage, Analytics, Cost & Monitoring', () => {
  let hasDb = false;
  let adminCtx: PlatformAdminContext;

  beforeAll(async () => {
    hasDb = await dbAvailable();
    if (!hasDb) return;

    const email = `m6-admin-${Date.now()}@businz.local`;
    const res = await query<{ id: string }>(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, mfa_enabled)
       VALUES ($1, 'M6 Admin', $2, 'super_admin', true)
       RETURNING id`,
      [email, await hashPassword('M6Admin!2026')]
    );
    createdAdminIds.push(res.rows[0].id);
    adminCtx = {
      adminId: res.rows[0].id,
      sessionId: crypto.randomUUID(),
      email,
      fullName: 'M6 Admin',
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

  it('computes UTC date ranges accurately and sanitizes CSV formula injection', () => {
    const fixedNow = new Date('2026-03-15T12:00:00.000Z');

    const today = resolveUtcDateRange({ preset: 'today', now: fixedNow });
    expect(today.startIso).toBe('2026-03-15T00:00:00.000Z');
    expect(today.endIso).toBe('2026-03-16T00:00:00.000Z');

    const prevBilling = resolveUtcDateRange({ preset: 'previous_billing', now: fixedNow });
    expect(prevBilling.startIso).toBe('2026-02-01T00:00:00.000Z');
    expect(prevBilling.endIso).toBe('2026-03-01T00:00:00.000Z');

    expect(sanitizeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(sanitizeCsvCell('+1234')).toBe("'+1234");
    expect(sanitizeCsvCell('Normal Co')).toBe('Normal Co');
  });

  it('aggregates platform monitoring, versioned AI cost pricing, idempotent quota alerts, and audited CSV exports', async () => {
    if (!hasDb) return;

    const modelName = `m6-model-${Date.now()}`;
    const p1 = await upsertAiProviderPricing({
      provider: 'openai',
      model: modelName,
      inputPricePer1m: 1.0,
      outputPricePer1m: 2.0,
      currency: 'USD',
      admin: adminCtx,
    });
    expect(p1.pricingVersion).toBe(1);

    const p2 = await upsertAiProviderPricing({
      provider: 'openai',
      model: modelName,
      inputPricePer1m: 0.5,
      outputPricePer1m: 1.5,
      currency: 'USD',
      admin: adminCtx,
    });
    expect(p2.pricingVersion).toBe(2);

    const plan = await createPlan({
      code: `m6_alert_plan_${Date.now()}`,
      name: 'M6 Alert Plan',
      planType: 'commercial',
      limits: {
        employees: { mode: 'limited', limit: 2 },
      },
      features: { shared_inbox: true },
      admin: adminCtx,
    });
    createdPlanIds.push(plan.planId);

    const co = await createCompanyWithOwnerInvitation({
      name: `M6 Alert Co ${Date.now()}`,
      ownerFullName: 'M6 Owner',
      ownerEmail: `m6-owner-${Date.now()}@example.com`,
      accessType: 'paid',
      baseUrl: 'http://localhost:3005',
      admin: adminCtx,
    });
    createdAccountIds.push(co.company.id);

    await assignPlanToCompany({
      companyId: co.company.id,
      planId: plan.planId,
      mode: 'immediate',
      reason: 'M6 alert test',
      admin: adminCtx,
    });

    // Pending owner invitation = 1/2 (50% threshold)
    await reserveResourceQuota({
      accountId: co.company.id,
      resourceKey: 'employees',
    });
    // Now 2/2 (100% threshold)
    const alertRun1 = await evaluateAndDispatchUsageAlerts(new Date('2026-04-01T00:00:00.000Z'));
    expect(alertRun1.dispatchedAlerts).toBeGreaterThanOrEqual(1);

    // Re-running in same period must be idempotent (0 duplicate alerts for this company)
    const alertRun2 = await evaluateAndDispatchUsageAlerts(new Date('2026-04-01T00:00:00.000Z'));
    expect(alertRun2.dispatchedAlerts).toBe(0);

    // Overview & Health checks
    const overview = await getPlatformMonitoringOverview({
      range: resolveUtcDateRange({ preset: 'last_30d' }),
      companyId: co.company.id,
    });
    expect(overview.metrics.totalCompanies).toBe(1);
    expect(overview.metrics.estimatedAiCost.isEstimate).toBe(true);
    expect(overview.platformHealth.dbOk).toBe(true);

    const health = await getSystemHealthSnapshot(true);
    expect(health.db.ok).toBe(true);

    // CSV Export is audited and excludes credentials
    const exp = await generateMonitoringCsvExport({
      reportType: 'company_usage',
      range: resolveUtcDateRange({ preset: 'last_30d' }),
      companyId: co.company.id,
      admin: adminCtx,
    });
    expect(exp.csv).toContain(co.company.name);
    expect(exp.csv).not.toContain('password_hash');
  });
});
