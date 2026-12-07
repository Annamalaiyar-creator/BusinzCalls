import {
  withPlatformAdminContext,
  recordPlatformAuditLog,
  type PlatformAdminContext,
} from './auth';
import {
  normalizePlanFeatures,
  normalizePlanLimits,
  type PlanFeatureKey,
  type PlanFeaturesMap,
  type PlanLimitsMap,
  type QuotaKey,
} from '@/lib/entitlements/plans';
import {
  computeOverLimitQuotas,
  getOrCreateBillingPeriod,
  getResourceUsageSnapshot,
  resolveCompanyPlanTerms,
} from '@/lib/entitlements/quotas';

export type PlanType =
  | 'commercial'
  | 'trial'
  | 'enterprise'
  | 'complimentary'
  | 'internal'
  | 'legacy';

export class PlanAdminError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PlanAdminError';
    this.status = status;
  }
}

export interface PlanSummaryRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  plan_type: PlanType;
  currency: string;
  price_monthly: string | null;
  price_quarterly: string | null;
  price_annual: string | null;
  custom_duration_days: number | null;
  trial_days: number | null;
  display_order: number;
  is_active: boolean;
  archived_at: string | null;
  current_version_id: string | null;
  version_number: number;
  limits: PlanLimitsMap;
  features: PlanFeaturesMap;
  assigned_companies_count: number;
  created_at: string;
}

export async function listPlansForAdmin(): Promise<PlanSummaryRow[]> {
  return withPlatformAdminContext(async (client) => {
    const res = await client.query<
      Omit<PlanSummaryRow, 'limits' | 'features' | 'assigned_companies_count'> & {
        limits: unknown;
        features: unknown;
        assigned_companies_count: string;
      }
    >(
      `SELECT sp.id, sp.code, sp.name, sp.description, sp.plan_type, sp.currency,
              sp.price_monthly::text, sp.price_quarterly::text, sp.price_annual::text,
              sp.custom_duration_days, sp.trial_days, sp.display_order,
              sp.is_active, sp.archived_at::text, sp.current_version_id,
              COALESCE(spv.version_number, 1) AS version_number,
              spv.limits, spv.features,
              (SELECT count(*) FROM public.company_plan_assignments cpa WHERE cpa.plan_id = sp.id)::text AS assigned_companies_count,
              sp.created_at::text
       FROM public.subscription_plans sp
       LEFT JOIN public.subscription_plan_versions spv ON spv.id = sp.current_version_id
       ORDER BY sp.display_order ASC, sp.created_at DESC`
    );

    return res.rows.map((r) => ({
      ...r,
      limits: normalizePlanLimits(r.limits),
      features: normalizePlanFeatures(r.features),
      assigned_companies_count: Number(r.assigned_companies_count ?? 0),
    }));
  });
}

export async function createPlan(input: {
  code: string;
  name: string;
  description?: string | null;
  planType: PlanType;
  currency?: string;
  priceMonthly?: number | null;
  priceQuarterly?: number | null;
  priceAnnual?: number | null;
  customDurationDays?: number | null;
  trialDays?: number | null;
  displayOrder?: number;
  isActive?: boolean;
  limits: unknown;
  features: unknown;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  const code = input.code.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const name = input.name.trim();
  if (!code || !name) {
    throw new PlanAdminError('Plan code and name are required', 400);
  }
  const limits = normalizePlanLimits(input.limits);
  const features = normalizePlanFeatures(input.features);

  return withPlatformAdminContext(async (client) => {
    const dup = await client.query<{ id: string }>(
      `SELECT id FROM public.subscription_plans WHERE code = $1 LIMIT 1`,
      [code]
    );
    if (dup.rows[0]) {
      throw new PlanAdminError(`Plan code "${code}" already exists`, 409);
    }

    const planIns = await client.query<{ id: string }>(
      `INSERT INTO public.subscription_plans (
         code, name, description, plan_type, currency,
         price_monthly, price_quarterly, price_annual,
         custom_duration_days, trial_days, display_order,
         is_active, created_by_admin_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [
        code,
        name,
        input.description?.trim() || null,
        input.planType,
        (input.currency || 'INR').trim().toUpperCase(),
        input.priceMonthly ?? null,
        input.priceQuarterly ?? null,
        input.priceAnnual ?? null,
        input.customDurationDays ?? null,
        input.trialDays ?? null,
        input.displayOrder ?? 0,
        input.isActive !== false,
        input.admin.adminId,
      ]
    );
    const planId = planIns.rows[0].id;

    const verIns = await client.query<{ id: string }>(
      `INSERT INTO public.subscription_plan_versions (
         plan_id, version_number, limits, features, change_notes, created_by_admin_id
       ) VALUES ($1, 1, $2::jsonb, $3::jsonb, 'Initial version', $4)
       RETURNING id`,
      [planId, JSON.stringify(limits), JSON.stringify(features), input.admin.adminId]
    );
    const versionId = verIns.rows[0].id;

    await client.query(
      `UPDATE public.subscription_plans SET current_version_id = $1 WHERE id = $2`,
      [versionId, planId]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.plan_created',
      targetType: 'subscription_plan',
      targetId: planId,
      ipAddress: input.ipAddress ?? null,
      details: { code, name, planType: input.planType, version: 1, limits, features },
      client,
    });

    return { planId, versionId, versionNumber: 1 };
  });
}

export async function duplicatePlan(input: {
  sourcePlanId: string;
  newCode?: string;
  newName?: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  const existing = await withPlatformAdminContext(async (client) => {
    const res = await client.query<
      Omit<PlanSummaryRow, 'limits' | 'features' | 'assigned_companies_count'> & {
        limits: unknown;
        features: unknown;
      }
    >(
      `SELECT sp.*, spv.limits, spv.features
       FROM public.subscription_plans sp
       JOIN public.subscription_plan_versions spv ON spv.id = sp.current_version_id
       WHERE sp.id = $1 LIMIT 1`,
      [input.sourcePlanId]
    );
    return res.rows[0];
  });

  if (!existing) throw new PlanAdminError('Source plan not found', 404);

  const suffix = Date.now().toString().slice(-4);
  return createPlan({
    code: input.newCode || `${existing.code}_copy_${suffix}`,
    name: input.newName || `${existing.name} (Copy)`,
    description: existing.description,
    planType: existing.plan_type,
    currency: existing.currency,
    priceMonthly: existing.price_monthly ? Number(existing.price_monthly) : null,
    priceQuarterly: existing.price_quarterly ? Number(existing.price_quarterly) : null,
    priceAnnual: existing.price_annual ? Number(existing.price_annual) : null,
    customDurationDays: existing.custom_duration_days,
    trialDays: existing.trial_days,
    displayOrder: existing.display_order + 1,
    isActive: false,
    limits: existing.limits,
    features: existing.features,
    admin: input.admin,
    ipAddress: input.ipAddress,
  });
}

export async function previewPlanVersionImpact(planId: string) {
  return withPlatformAdminContext(async (client) => {
    const res = await client.query<{
      account_id: string;
      company_name: string;
      version_number: number;
    }>(
      `SELECT cpa.account_id, a.name AS company_name, spv.version_number
       FROM public.company_plan_assignments cpa
       JOIN public.accounts a ON a.id = cpa.account_id
       JOIN public.subscription_plan_versions spv ON spv.id = cpa.plan_version_id
       WHERE cpa.plan_id = $1
       ORDER BY a.name ASC`,
      [planId]
    );
    return {
      affectedCount: res.rows.length,
      companies: res.rows,
    };
  });
}

export async function updatePlanVersion(input: {
  planId: string;
  name?: string;
  description?: string | null;
  currency?: string;
  priceMonthly?: number | null;
  priceQuarterly?: number | null;
  priceAnnual?: number | null;
  customDurationDays?: number | null;
  trialDays?: number | null;
  displayOrder?: number;
  limits: unknown;
  features: unknown;
  changeNotes: string;
  applyScope: 'new_only' | 'selected_companies' | 'next_renewal';
  selectedAccountIds?: string[];
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  const changeNotes = input.changeNotes.trim();
  if (!changeNotes) {
    throw new PlanAdminError('Change notes / administrative reason are required', 400);
  }
  const limits = normalizePlanLimits(input.limits);
  const features = normalizePlanFeatures(input.features);

  return withPlatformAdminContext(async (client) => {
    const planRes = await client.query<{
      id: string;
      code: string;
      name: string;
      current_version_id: string;
    }>(
      `SELECT id, code, name, current_version_id FROM public.subscription_plans WHERE id = $1 LIMIT 1 FOR UPDATE`,
      [input.planId]
    );
    const plan = planRes.rows[0];
    if (!plan) throw new PlanAdminError('Plan not found', 404);

    const maxRes = await client.query<{ max_ver: number }>(
      `SELECT COALESCE(MAX(version_number), 0)::int AS max_ver
       FROM public.subscription_plan_versions WHERE plan_id = $1`,
      [input.planId]
    );
    const nextVersionNumber = (maxRes.rows[0]?.max_ver ?? 0) + 1;

    const verIns = await client.query<{ id: string }>(
      `INSERT INTO public.subscription_plan_versions (
         plan_id, version_number, limits, features, change_notes, created_by_admin_id
       ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
       RETURNING id`,
      [
        input.planId,
        nextVersionNumber,
        JSON.stringify(limits),
        JSON.stringify(features),
        changeNotes,
        input.admin.adminId,
      ]
    );
    const newVersionId = verIns.rows[0].id;

    await client.query(
      `UPDATE public.subscription_plans
       SET name = COALESCE($1, name),
           description = COALESCE($2, description),
           currency = COALESCE($3, currency),
           price_monthly = $4,
           price_quarterly = $5,
           price_annual = $6,
           custom_duration_days = $7,
           trial_days = $8,
           display_order = COALESCE($9, display_order),
           current_version_id = $10,
           updated_at = now()
       WHERE id = $11`,
      [
        input.name?.trim() || null,
        input.description !== undefined ? input.description?.trim() || null : null,
        input.currency?.trim().toUpperCase() || null,
        input.priceMonthly ?? null,
        input.priceQuarterly ?? null,
        input.priceAnnual ?? null,
        input.customDurationDays ?? null,
        input.trialDays ?? null,
        typeof input.displayOrder === 'number' ? input.displayOrder : null,
        newVersionId,
        input.planId,
      ]
    );

    const snapshot = JSON.stringify({
      limits,
      features,
      planCode: plan.code,
      version: nextVersionNumber,
    });

    if (
      input.applyScope === 'selected_companies' &&
      Array.isArray(input.selectedAccountIds) &&
      input.selectedAccountIds.length > 0
    ) {
      await client.query(
        `UPDATE public.company_plan_assignments
         SET plan_version_id = $1,
             entitlement_snapshot = $2::jsonb,
             assigned_by_admin_id = $3,
             updated_at = now()
         WHERE plan_id = $4 AND account_id = ANY($5::uuid[])`,
        [
          newVersionId,
          snapshot,
          input.admin.adminId,
          input.planId,
          input.selectedAccountIds,
        ]
      );
    } else if (input.applyScope === 'next_renewal') {
      await client.query(
        `UPDATE public.company_plan_assignments
         SET pending_plan_id = $1,
             pending_plan_version_id = $2,
             updated_at = now()
         WHERE plan_id = $1`,
        [input.planId, newVersionId]
      );
    }

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.plan_version_created',
      targetType: 'subscription_plan',
      targetId: input.planId,
      ipAddress: input.ipAddress ?? null,
      details: {
        versionNumber: nextVersionNumber,
        applyScope: input.applyScope,
        selectedCount: input.selectedAccountIds?.length ?? 0,
        changeNotes,
      },
      client,
    });

    return { planId: input.planId, versionId: newVersionId, versionNumber: nextVersionNumber };
  });
}

export async function setPlanLifecycleStatus(input: {
  planId: string;
  isActive?: boolean;
  archive?: boolean;
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  if (!input.reason.trim()) {
    throw new PlanAdminError('Reason is required', 400);
  }
  return withPlatformAdminContext(async (client) => {
    await client.query(
      `UPDATE public.subscription_plans
       SET is_active = COALESCE($1, is_active),
           archived_at = CASE WHEN $2 = true THEN now() WHEN $2 = false THEN NULL ELSE archived_at END,
           updated_at = now()
       WHERE id = $3`,
      [
        typeof input.isActive === 'boolean' ? input.isActive : null,
        typeof input.archive === 'boolean' ? input.archive : null,
        input.planId,
      ]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: input.archive ? 'admin.plan_archived' : 'admin.plan_status_updated',
      targetType: 'subscription_plan',
      targetId: input.planId,
      ipAddress: input.ipAddress ?? null,
      details: { isActive: input.isActive, archive: input.archive, reason: input.reason },
      client,
    });
  });
}

export async function assignPlanToCompany(input: {
  companyId: string;
  planId: string;
  mode: 'immediate' | 'next_renewal';
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  if (!input.reason.trim()) {
    throw new PlanAdminError('Administrative reason is required', 400);
  }
  return withPlatformAdminContext(async (client) => {
    const planRes = await client.query<{
      id: string;
      code: string;
      name: string;
      current_version_id: string;
      version_number: number;
      limits: unknown;
      features: unknown;
    }>(
      `SELECT sp.id, sp.code, sp.name, sp.current_version_id,
              spv.version_number, spv.limits, spv.features
       FROM public.subscription_plans sp
       JOIN public.subscription_plan_versions spv ON spv.id = sp.current_version_id
       WHERE sp.id = $1 LIMIT 1`,
      [input.planId]
    );
    const plan = planRes.rows[0];
    if (!plan) throw new PlanAdminError('Plan not found', 404);

    const prevTerms = await resolveCompanyPlanTerms(input.companyId, client);
    const limits = normalizePlanLimits(plan.limits);
    const features = normalizePlanFeatures(plan.features);
    const snapshot = {
      limits,
      features,
      planCode: plan.code,
      version: plan.version_number,
    };

    if (input.mode === 'next_renewal') {
      await client.query(
        `UPDATE public.company_plan_assignments
         SET pending_plan_id = $1,
             pending_plan_version_id = $2,
             updated_at = now()
         WHERE account_id = $3`,
        [plan.id, plan.current_version_id, input.companyId]
      );
    } else {
      await client.query(
        `INSERT INTO public.company_plan_assignments (
           account_id, plan_id, plan_version_id, pending_plan_id, pending_plan_version_id,
           entitlement_snapshot, assigned_by_admin_id
         ) VALUES ($1, $2, $3, NULL, NULL, $4::jsonb, $5)
         ON CONFLICT (account_id) DO UPDATE
           SET plan_id = EXCLUDED.plan_id,
               plan_version_id = EXCLUDED.plan_version_id,
               pending_plan_id = NULL,
               pending_plan_version_id = NULL,
               entitlement_snapshot = EXCLUDED.entitlement_snapshot,
               assigned_by_admin_id = EXCLUDED.assigned_by_admin_id,
               updated_at = now()`,
        [
          input.companyId,
          plan.id,
          plan.current_version_id,
          JSON.stringify(snapshot),
          input.admin.adminId,
        ]
      );
    }

    await client.query(
      `INSERT INTO public.company_entitlement_history (
         account_id, admin_id, action, reason, previous_state, new_state
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
      [
        input.companyId,
        input.admin.adminId,
        input.mode === 'next_renewal' ? 'plan_scheduled' : 'plan_assigned',
        input.reason.trim(),
        JSON.stringify({ planCode: prevTerms.planCode, version: prevTerms.versionNumber }),
        JSON.stringify({ planCode: plan.code, version: plan.version_number, mode: input.mode }),
      ]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.company_plan_assigned',
      targetType: 'account',
      targetId: input.companyId,
      ipAddress: input.ipAddress ?? null,
      details: { planCode: plan.code, version: plan.version_number, mode: input.mode, reason: input.reason },
      client,
    });
  });
}

export async function updateCompanyOverrides(input: {
  companyId: string;
  limitOverrides?: Partial<Record<QuotaKey, unknown>>;
  featureOverrides?: Partial<Record<PlanFeatureKey, boolean>>;
  resetLimitKeys?: QuotaKey[];
  resetFeatureKeys?: PlanFeatureKey[];
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
}) {
  if (!input.reason.trim()) {
    throw new PlanAdminError('Administrative reason is required', 400);
  }

  return withPlatformAdminContext(async (client) => {
    const curRes = await client.query<{
      limit_overrides: Record<string, unknown>;
      feature_overrides: Record<string, boolean>;
    }>(
      `SELECT limit_overrides, feature_overrides
       FROM public.company_entitlement_overrides
       WHERE account_id = $1 LIMIT 1 FOR UPDATE`,
      [input.companyId]
    );

    const prevLimits = { ...(curRes.rows[0]?.limit_overrides ?? {}) };
    const prevFeatures = { ...(curRes.rows[0]?.feature_overrides ?? {}) };

    const nextLimits = { ...prevLimits };
    if (input.limitOverrides) {
      for (const [k, v] of Object.entries(input.limitOverrides)) {
        if (v === null || v === undefined) {
          delete nextLimits[k];
        } else {
          nextLimits[k] = normalizePlanLimits({ [k]: v })[k as QuotaKey];
        }
      }
    }
    for (const rk of input.resetLimitKeys ?? []) {
      delete nextLimits[rk];
    }

    const nextFeatures = { ...prevFeatures };
    if (input.featureOverrides) {
      for (const [k, v] of Object.entries(input.featureOverrides)) {
        if (typeof v === 'boolean') nextFeatures[k] = v;
      }
    }
    for (const fk of input.resetFeatureKeys ?? []) {
      delete nextFeatures[fk];
    }

    await client.query(
      `INSERT INTO public.company_entitlement_overrides (
         account_id, limit_overrides, feature_overrides, updated_by_admin_id
       ) VALUES ($1, $2::jsonb, $3::jsonb, $4)
       ON CONFLICT (account_id) DO UPDATE
         SET limit_overrides = EXCLUDED.limit_overrides,
             feature_overrides = EXCLUDED.feature_overrides,
             updated_by_admin_id = EXCLUDED.updated_by_admin_id,
             updated_at = now()`,
      [
        input.companyId,
        JSON.stringify(nextLimits),
        JSON.stringify(nextFeatures),
        input.admin.adminId,
      ]
    );

    await client.query(
      `INSERT INTO public.company_entitlement_history (
         account_id, admin_id, action, reason, previous_state, new_state
       ) VALUES ($1, $2, 'overrides_updated', $3, $4::jsonb, $5::jsonb)`,
      [
        input.companyId,
        input.admin.adminId,
        input.reason.trim(),
        JSON.stringify({ limitOverrides: prevLimits, featureOverrides: prevFeatures }),
        JSON.stringify({ limitOverrides: nextLimits, featureOverrides: nextFeatures }),
      ]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.company_overrides_updated',
      targetType: 'account',
      targetId: input.companyId,
      ipAddress: input.ipAddress ?? null,
      details: { reason: input.reason, nextLimits, nextFeatures },
      client,
    });
  });
}

export async function getCompanyEntitlementDetailsForAdmin(companyId: string) {
  return withPlatformAdminContext(async (client) => {
    const terms = await resolveCompanyPlanTerms(companyId, client);
    const usage = await getResourceUsageSnapshot(companyId, client);
    const period = await getOrCreateBillingPeriod(companyId, new Date(), client);
    const overLimit = computeOverLimitQuotas(terms.effectiveLimits, usage);
    const histRes = await client.query<{
      id: string;
      action: string;
      reason: string;
      previous_state: unknown;
      new_state: unknown;
      created_at: string;
      admin_email: string | null;
    }>(
      `SELECT h.id, h.action, h.reason, h.previous_state, h.new_state, h.created_at::text,
              pa.email AS admin_email
       FROM public.company_entitlement_history h
       LEFT JOIN public.platform_admins pa ON pa.id = h.admin_id
       WHERE h.account_id = $1
       ORDER BY h.created_at DESC
       LIMIT 30`,
      [companyId]
    );

    return {
      terms,
      usage,
      period,
      overLimit,
      history: histRes.rows,
    };
  });
}
