import {
  withPlatformAdminContext,
  recordPlatformAuditLog,
  type PlatformAdminContext,
} from './auth';
import {
  evaluateCompanyAccess,
  normalizeEnabledFeatures,
  type AccountEntitlementRow,
  type CompanyEntitlement,
  type EnabledFeatures,
  type ExpiryBehavior,
} from '@/lib/entitlements/service';

export type TrialActionType =
  | 'start_trial'
  | 'extend_trial'
  | 'set_expiry'
  | 'grant_grace'
  | 'end_trial_early'
  | 'convert_paid'
  | 'convert_complimentary'
  | 'suspend'
  | 'reactivate';

export type BillingCycle =
  | 'trial'
  | 'monthly'
  | 'quarterly'
  | 'annual'
  | 'custom'
  | 'complimentary'
  | 'internal';

export interface TrialListRow extends AccountEntitlementRow {
  owner_email: string | null;
  owner_name: string | null;
  employee_count: number;
  whatsapp_count: number;
  created_at: string;
  entitlement: CompanyEntitlement;
}

export interface SubscriptionHistoryRow {
  id: string;
  account_id: string;
  company_name: string;
  access_type: string;
  billing_cycle: string;
  status: string;
  subscription_reference: string | null;
  amount_received: string | null;
  currency: string;
  payment_date: string | null;
  payment_reference: string | null;
  starts_at: string;
  ends_at: string | null;
  notes: string | null;
  created_at: string;
  created_by_email: string | null;
}

export class TrialLifecycleError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'TrialLifecycleError';
    this.status = status;
  }
}

export async function listTrialsForAdmin(params?: {
  search?: string;
  filter?: string;
  now?: Date;
}): Promise<TrialListRow[]> {
  const now = params?.now ?? new Date();
  const rows = await withPlatformAdminContext(async (client) => {
    const res = await client.query<
      AccountEntitlementRow & {
        owner_email: string | null;
        owner_name: string | null;
        employee_count: string;
        whatsapp_count: string;
        created_at: string;
      }
    >(
      `SELECT a.id, a.name, a.timezone, a.status, a.access_type, a.trial_days,
              a.trial_starts_at::text, a.trial_ends_at::text,
              a.trial_start_policy, a.trial_grace_days, a.trial_grace_ends_at::text,
              a.expiry_behavior, a.subscription_ends_at::text,
              a.configured_limits, a.enabled_features, a.owner_user_id,
              a.lifecycle_version, a.created_at::text,
              u.email AS owner_email,
              p.full_name AS owner_name,
              (SELECT count(*) FROM public.workspace_employees e WHERE e.account_id = a.id)::text AS employee_count,
              (SELECT count(*) FROM public.whatsapp_config w WHERE w.account_id = a.id AND w.status = 'connected')::text AS whatsapp_count
       FROM public.accounts a
       LEFT JOIN public.users u ON u.id = a.owner_user_id
       LEFT JOIN public.profiles p ON p.user_id = a.owner_user_id AND p.account_id = a.id
       WHERE a.archived_at IS NULL
       ORDER BY a.created_at DESC`
    );
    return res.rows;
  });

  const search = params?.search?.trim().toLowerCase() ?? '';
  const filter = params?.filter?.trim().toLowerCase() ?? 'all';

  const mapped: TrialListRow[] = rows.map((r) => {
    const entitlement = evaluateCompanyAccess(r, now);
    return {
      ...r,
      employee_count: Number(r.employee_count ?? 0),
      whatsapp_count: Number(r.whatsapp_count ?? 0),
      entitlement,
    };
  });

  return mapped.filter((item) => {
    if (search) {
      const hay = `${item.name} ${item.owner_name ?? ''} ${item.owner_email ?? ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }

    switch (filter) {
      case 'pending_activation':
        return item.entitlement.effectiveState === 'pending_activation';
      case 'trial_active':
        return (
          item.entitlement.effectiveState === 'trial_active' ||
          item.entitlement.effectiveState === 'trial_expiring_soon'
        );
      case 'expiring_soon':
        return item.entitlement.effectiveState === 'trial_expiring_soon';
      case 'grace_period':
        return item.entitlement.effectiveState === 'trial_grace_period';
      case 'expired':
        return item.entitlement.isExpired;
      case 'converted':
        return (
          item.entitlement.effectiveState === 'paid_active' ||
          item.entitlement.effectiveState === 'complimentary' ||
          item.entitlement.effectiveState === 'internal'
        );
      case 'suspended':
        return item.entitlement.isSuspended;
      default:
        return true;
    }
  });
}

export async function performTrialAction(input: {
  companyId: string;
  action: TrialActionType;
  reason: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
  expectedVersion?: number;
  trialDays?: number;
  extendDays?: number;
  graceDays?: number;
  customEndsAt?: string;
  customStartsAt?: string;
  expiryBehavior?: ExpiryBehavior;
  enabledFeatures?: Partial<EnabledFeatures>;
  now?: Date;
}) {
  const reason = input.reason.trim();
  if (!reason) {
    throw new TrialLifecycleError('Administrative reason is required', 400);
  }
  const now = input.now ?? new Date();

  return withPlatformAdminContext(async (client) => {
    const curRes = await client.query<AccountEntitlementRow>(
      `SELECT id, name, timezone, status, access_type, trial_days,
              trial_starts_at::text, trial_ends_at::text,
              trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
              expiry_behavior, subscription_ends_at::text,
              configured_limits, enabled_features, owner_user_id, lifecycle_version
       FROM public.accounts
       WHERE id = $1
       LIMIT 1
       FOR UPDATE`,
      [input.companyId]
    );

    const before = curRes.rows[0];
    if (!before) {
      throw new TrialLifecycleError('Company not found', 404);
    }

    if (
      typeof input.expectedVersion === 'number' &&
      before.lifecycle_version !== input.expectedVersion
    ) {
      throw new TrialLifecycleError(
        'Concurrent lifecycle update detected. Refresh and try again.',
        409
      );
    }

    const beforeEntitlement = evaluateCompanyAccess(before, now);
    const nextFeatures = input.enabledFeatures
      ? normalizeEnabledFeatures({
          ...(before.enabled_features ?? {}),
          ...input.enabledFeatures,
        })
      : normalizeEnabledFeatures(before.enabled_features);
    const nextExpiryBehavior: ExpiryBehavior =
      input.expiryBehavior ??
      (before.expiry_behavior === 'blocked' ? 'blocked' : 'read_only');

    let nextStatus = before.status;
    let nextAccessType = before.access_type;
    let nextTrialDays = before.trial_days;
    let nextTrialStartsAt = before.trial_starts_at;
    let nextTrialEndsAt = before.trial_ends_at;
    let nextGraceDays = before.trial_grace_days ?? 0;
    let nextGraceEndsAt = before.trial_grace_ends_at;
    let nextSubEndsAt = before.subscription_ends_at;

    switch (input.action) {
      case 'start_trial': {
        if (before.status === 'suspended') {
          throw new TrialLifecycleError(
            'Cannot start trial while company is suspended. Reactivate explicitly first.',
            409
          );
        }
        if (before.trial_starts_at) {
          throw new TrialLifecycleError(
            'Trial has already been activated for this company. Use extend_trial instead.',
            409
          );
        }
        const days = Math.max(1, Math.min(365, Math.floor(input.trialDays ?? before.trial_days ?? 14)));
        const startsAt = input.customStartsAt ? new Date(input.customStartsAt) : now;
        const endsAt = input.customEndsAt
          ? new Date(input.customEndsAt)
          : new Date(startsAt.getTime() + days * 24 * 60 * 60 * 1000);
        if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
          throw new TrialLifecycleError('Invalid trial start or expiry date', 400);
        }
        nextStatus = 'trial';
        nextAccessType = 'free_trial';
        nextTrialDays = days;
        nextTrialStartsAt = startsAt.toISOString();
        nextTrialEndsAt = endsAt.toISOString();
        nextGraceEndsAt =
          nextGraceDays > 0
            ? new Date(endsAt.getTime() + nextGraceDays * 24 * 60 * 60 * 1000).toISOString()
            : null;
        break;
      }

      case 'extend_trial': {
        if (before.status === 'suspended') {
          throw new TrialLifecycleError(
            'Cannot extend trial while company is suspended.',
            409
          );
        }
        const extendDays = Math.max(1, Math.min(365, Math.floor(input.extendDays ?? 7)));
        const baseMs = before.trial_ends_at
          ? Math.max(now.getTime(), new Date(before.trial_ends_at).getTime())
          : now.getTime();
        const endsAt = new Date(baseMs + extendDays * 24 * 60 * 60 * 1000);
        nextStatus = 'trial';
        nextAccessType = 'free_trial';
        nextTrialStartsAt = before.trial_starts_at ?? now.toISOString();
        nextTrialEndsAt = endsAt.toISOString();
        nextTrialDays = (before.trial_days ?? 14) + extendDays;
        nextGraceEndsAt =
          nextGraceDays > 0
            ? new Date(endsAt.getTime() + nextGraceDays * 24 * 60 * 60 * 1000).toISOString()
            : null;
        break;
      }

      case 'set_expiry': {
        if (before.status === 'suspended') {
          throw new TrialLifecycleError('Cannot modify expiry while suspended.', 409);
        }
        if (!input.customEndsAt) {
          throw new TrialLifecycleError('customEndsAt is required', 400);
        }
        const endsAt = new Date(input.customEndsAt);
        if (Number.isNaN(endsAt.getTime())) {
          throw new TrialLifecycleError('Invalid customEndsAt timestamp', 400);
        }
        if (before.access_type === 'free_trial') {
          nextTrialStartsAt = input.customStartsAt
            ? new Date(input.customStartsAt).toISOString()
            : before.trial_starts_at ?? now.toISOString();
          nextTrialEndsAt = endsAt.toISOString();
          nextGraceEndsAt =
            nextGraceDays > 0
              ? new Date(endsAt.getTime() + nextGraceDays * 24 * 60 * 60 * 1000).toISOString()
              : null;
        } else {
          nextSubEndsAt = endsAt.toISOString();
        }
        break;
      }

      case 'grant_grace': {
        if (before.status === 'suspended') {
          throw new TrialLifecycleError('Cannot grant grace period while suspended.', 409);
        }
        const graceDays = Math.max(1, Math.min(90, Math.floor(input.graceDays ?? 7)));
        const anchorMs = before.trial_ends_at
          ? Math.max(now.getTime(), new Date(before.trial_ends_at).getTime())
          : now.getTime();
        nextGraceDays = graceDays;
        nextGraceEndsAt = new Date(anchorMs + graceDays * 24 * 60 * 60 * 1000).toISOString();
        break;
      }

      case 'end_trial_early': {
        nextStatus = 'trial';
        nextAccessType = 'free_trial';
        nextTrialStartsAt = before.trial_starts_at ?? now.toISOString();
        nextTrialEndsAt = now.toISOString();
        nextGraceDays = 0;
        nextGraceEndsAt = null;
        break;
      }

      case 'convert_paid':
      case 'convert_complimentary': {
        if (before.status === 'suspended') {
          throw new TrialLifecycleError(
            'Cannot activate subscription while company is suspended.',
            409
          );
        }
        const targetType = input.action === 'convert_paid' ? 'paid' : 'complimentary';
        nextStatus = 'active';
        nextAccessType = targetType;
        nextSubEndsAt = input.customEndsAt ? new Date(input.customEndsAt).toISOString() : null;

        await client.query(
          `UPDATE public.company_subscriptions
           SET status = 'superseded', updated_at = now()
           WHERE account_id = $1 AND status = 'active'`,
          [input.companyId]
        );
        await client.query(
          `INSERT INTO public.company_subscriptions (
             account_id, access_type, billing_cycle, status, starts_at, ends_at, notes, created_by_admin_id
           ) VALUES ($1, $2, $3, 'active', $4::timestamptz, $5::timestamptz, $6, $7)`,
          [
            input.companyId,
            targetType,
            targetType === 'complimentary' ? 'complimentary' : 'custom',
            now.toISOString(),
            nextSubEndsAt,
            reason,
            input.admin.adminId,
          ]
        );
        break;
      }

      case 'suspend': {
        nextStatus = 'suspended';
        await client.query(
          `UPDATE public.user_sessions
           SET revoked_at = now()
           WHERE account_id = $1 AND revoked_at IS NULL`,
          [input.companyId]
        );
        break;
      }

      case 'reactivate': {
        nextStatus = before.access_type === 'free_trial' ? 'trial' : 'active';
        break;
      }
    }

    const upd = await client.query<AccountEntitlementRow>(
      `UPDATE public.accounts
       SET status = $1,
           access_type = $2,
           trial_days = $3,
           trial_starts_at = $4::timestamptz,
           trial_ends_at = $5::timestamptz,
           trial_grace_days = $6,
           trial_grace_ends_at = $7::timestamptz,
           expiry_behavior = $8,
           subscription_ends_at = $9::timestamptz,
           enabled_features = $10::jsonb,
           suspended_at = CASE WHEN $1 = 'suspended' THEN now() WHEN $11 = 'reactivate' THEN NULL ELSE suspended_at END,
           suspension_reason = CASE WHEN $1 = 'suspended' THEN $12 WHEN $11 = 'reactivate' THEN NULL ELSE suspension_reason END,
           lifecycle_version = lifecycle_version + 1,
           updated_at = now()
       WHERE id = $13
       RETURNING id, name, timezone, status, access_type, trial_days,
                 trial_starts_at::text, trial_ends_at::text,
                 trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
                 expiry_behavior, subscription_ends_at::text,
                 configured_limits, enabled_features, owner_user_id, lifecycle_version`,
      [
        nextStatus,
        nextAccessType,
        nextTrialDays,
        nextTrialStartsAt,
        nextTrialEndsAt,
        nextGraceDays,
        nextGraceEndsAt,
        nextExpiryBehavior,
        nextSubEndsAt,
        JSON.stringify(nextFeatures),
        input.action,
        reason,
        input.companyId,
      ]
    );

    const after = upd.rows[0];
    const afterEntitlement = evaluateCompanyAccess(after, now);

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: `admin.trial.${input.action}`,
      targetType: 'account',
      targetId: input.companyId,
      ipAddress: input.ipAddress ?? null,
      details: {
        reason,
        previous: {
          status: before.status,
          accessType: before.access_type,
          effectiveState: beforeEntitlement.effectiveState,
          trialStartsAt: before.trial_starts_at,
          trialEndsAt: before.trial_ends_at,
          trialGraceEndsAt: before.trial_grace_ends_at,
          subscriptionEndsAt: before.subscription_ends_at,
          expiryBehavior: before.expiry_behavior,
        },
        next: {
          status: after.status,
          accessType: after.access_type,
          effectiveState: afterEntitlement.effectiveState,
          trialStartsAt: after.trial_starts_at,
          trialEndsAt: after.trial_ends_at,
          trialGraceEndsAt: after.trial_grace_ends_at,
          subscriptionEndsAt: after.subscription_ends_at,
          expiryBehavior: after.expiry_behavior,
        },
      },
    });

    return afterEntitlement;
  });
}

function computeCycleEndDate(startsAt: Date, cycle: BillingCycle, customEndsAt?: string): string | null {
  if (customEndsAt) {
    const parsed = new Date(customEndsAt);
    if (Number.isNaN(parsed.getTime()) || parsed <= startsAt) {
      throw new TrialLifecycleError('End date must be after start date', 400);
    }
    return parsed.toISOString();
  }
  switch (cycle) {
    case 'monthly':
      return new Date(startsAt.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    case 'quarterly':
      return new Date(startsAt.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    case 'annual':
      return new Date(startsAt.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
    case 'complimentary':
    case 'internal':
      return null;
    default:
      throw new TrialLifecycleError('Custom cycle requires an explicit end date', 400);
  }
}

export async function listSubscriptionsForAdmin(params?: {
  companyId?: string;
}): Promise<{
  subscriptions: SubscriptionHistoryRow[];
  companies: Array<{ id: string; name: string; status: string; access_type: string; subscription_ends_at: string | null }>;
}> {
  return withPlatformAdminContext(async (client) => {
    const filterSql = params?.companyId ? 'WHERE s.account_id = $1' : '';
    const args = params?.companyId ? [params.companyId] : [];
    const subRes = await client.query<SubscriptionHistoryRow>(
      `SELECT s.id, s.account_id, a.name AS company_name, s.access_type,
              s.billing_cycle, s.status, s.subscription_reference,
              s.amount_received::text, s.currency,
              s.payment_date::text, s.payment_reference,
              s.starts_at::text, s.ends_at::text, s.notes,
              s.created_at::text, pa.email AS created_by_email
       FROM public.company_subscriptions s
       JOIN public.accounts a ON a.id = s.account_id
       LEFT JOIN public.platform_admins pa ON pa.id = s.created_by_admin_id
       ${filterSql}
       ORDER BY s.created_at DESC
       LIMIT 200`,
      args
    );

    const compRes = await client.query<{
      id: string;
      name: string;
      status: string;
      access_type: string;
      subscription_ends_at: string | null;
    }>(
      `SELECT id, name, status, access_type, subscription_ends_at::text
       FROM public.accounts
       WHERE archived_at IS NULL
       ORDER BY name ASC`
    );

    return { subscriptions: subRes.rows, companies: compRes.rows };
  });
}

export async function activateManualSubscription(input: {
  companyId: string;
  accessType: 'paid' | 'complimentary' | 'internal';
  billingCycle: BillingCycle;
  subscriptionReference?: string | null;
  amountReceived?: number | null;
  currency?: string;
  paymentDate?: string | null;
  paymentReference?: string | null;
  startsAt?: string;
  endsAt?: string;
  notes: string;
  admin: PlatformAdminContext;
  ipAddress?: string | null;
  now?: Date;
}) {
  const notes = input.notes.trim();
  if (!notes) {
    throw new TrialLifecycleError('Administrative notes/reason are required', 400);
  }
  const now = input.now ?? new Date();
  const startsDate = input.startsAt ? new Date(input.startsAt) : now;
  if (Number.isNaN(startsDate.getTime())) {
    throw new TrialLifecycleError('Invalid start date', 400);
  }
  const endsAtIso = computeCycleEndDate(startsDate, input.billingCycle, input.endsAt);

  return withPlatformAdminContext(async (client) => {
    const acctRes = await client.query<AccountEntitlementRow>(
      `SELECT id, name, timezone, status, access_type, trial_days,
              trial_starts_at::text, trial_ends_at::text,
              trial_start_policy, trial_grace_days, trial_grace_ends_at::text,
              expiry_behavior, subscription_ends_at::text,
              configured_limits, enabled_features, owner_user_id, lifecycle_version
       FROM public.accounts
       WHERE id = $1
       LIMIT 1
       FOR UPDATE`,
      [input.companyId]
    );
    const before = acctRes.rows[0];
    if (!before) {
      throw new TrialLifecycleError('Company not found', 404);
    }
    if (before.status === 'suspended') {
      throw new TrialLifecycleError(
        'Company is suspended. Subscription activation cannot override an explicit administrative suspension.',
        409
      );
    }

    await client.query(
      `UPDATE public.company_subscriptions
       SET status = 'superseded', updated_at = now()
       WHERE account_id = $1 AND status = 'active'`,
      [input.companyId]
    );

    const subIns = await client.query<SubscriptionHistoryRow>(
      `INSERT INTO public.company_subscriptions (
         account_id, access_type, billing_cycle, status,
         subscription_reference, amount_received, currency,
         payment_date, payment_reference, starts_at, ends_at,
         notes, created_by_admin_id
       ) VALUES (
         $1, $2, $3, 'active',
         $4, $5, $6,
         $7::timestamptz, $8, $9::timestamptz, $10::timestamptz,
         $11, $12
       )
       RETURNING id, account_id, ''::text AS company_name, access_type,
                 billing_cycle, status, subscription_reference,
                 amount_received::text, currency, payment_date::text,
                 payment_reference, starts_at::text, ends_at::text,
                 notes, created_at::text, NULL::text AS created_by_email`,
      [
        input.companyId,
        input.accessType,
        input.billingCycle,
        input.subscriptionReference?.trim() || null,
        input.amountReceived ?? null,
        (input.currency || 'INR').trim().toUpperCase(),
        input.paymentDate || null,
        input.paymentReference?.trim() || null,
        startsDate.toISOString(),
        endsAtIso,
        notes,
        input.admin.adminId,
      ]
    );

    await client.query(
      `UPDATE public.accounts
       SET status = 'active',
           access_type = $1,
           subscription_ends_at = $2::timestamptz,
           lifecycle_version = lifecycle_version + 1,
           updated_at = now()
       WHERE id = $3`,
      [input.accessType, endsAtIso, input.companyId]
    );

    await recordPlatformAuditLog({
      adminId: input.admin.adminId,
      adminEmail: input.admin.email,
      action: 'admin.subscription_activated',
      targetType: 'account',
      targetId: input.companyId,
      ipAddress: input.ipAddress ?? null,
      details: {
        previousStatus: before.status,
        previousAccessType: before.access_type,
        previousSubscriptionEndsAt: before.subscription_ends_at,
        newAccessType: input.accessType,
        billingCycle: input.billingCycle,
        subscriptionReference: input.subscriptionReference ?? null,
        amountReceived: input.amountReceived ?? null,
        currency: input.currency ?? 'INR',
        startsAt: startsDate.toISOString(),
        endsAt: endsAtIso,
        notes,
      },
    });

    return subIns.rows[0];
  });
}

export interface NotificationDispatchResult {
  checked: number;
  dispatched: number;
  milestones: Array<{ accountId: string; milestoneKey: string; type: string }>;
}

/**
 * Idempotent trial & grace expiry notification processor.
 * Sends in-app notifications (and optional email webhook) at 7d, 3d, 1d, expiry,
 * and before grace period ends, without ever sending WhatsApp templates.
 */
export async function processTrialExpiryNotifications(
  now: Date = new Date(),
  emailSender?: (payload: {
    to: string;
    subject: string;
    body: string;
    accountId: string;
    milestoneKey: string;
  }) => Promise<void>
): Promise<NotificationDispatchResult> {
  const dispatched: Array<{ accountId: string; milestoneKey: string; type: string }> = [];

  const rows = await withPlatformAdminContext(async (client) => {
    const res = await client.query<
      AccountEntitlementRow & { owner_email: string | null }
    >(
      `SELECT a.id, a.name, a.timezone, a.status, a.access_type, a.trial_days,
              a.trial_starts_at::text, a.trial_ends_at::text,
              a.trial_start_policy, a.trial_grace_days, a.trial_grace_ends_at::text,
              a.expiry_behavior, a.subscription_ends_at::text,
              a.configured_limits, a.enabled_features, a.owner_user_id, a.lifecycle_version,
              u.email AS owner_email
       FROM public.accounts a
       LEFT JOIN public.users u ON u.id = a.owner_user_id
       WHERE a.access_type = 'free_trial'
         AND a.status NOT IN ('suspended', 'cancelled')
         AND a.trial_ends_at IS NOT NULL`
    );
    return res.rows;
  });

  const nowMs = now.getTime();
  const DAY_MS = 24 * 60 * 60 * 1000;

  for (const row of rows) {
    if (!row.trial_ends_at || !row.owner_user_id) continue;
    const trialEndsMs = new Date(row.trial_ends_at).getTime();
    const trialDays = row.trial_days ?? 14;
    const graceEndsMs = row.trial_grace_ends_at
      ? new Date(row.trial_grace_ends_at).getTime()
      : null;

    let milestone: {
      key: string;
      type: 'trial_expiry_warning' | 'trial_expired' | 'grace_period_warning';
      title: string;
      body: string;
    } | null = null;

    const remainingMs = trialEndsMs - nowMs;

    if (remainingMs <= 0) {
      if (graceEndsMs && graceEndsMs > nowMs && graceEndsMs - nowMs <= DAY_MS) {
        milestone = {
          key: `grace_ending:${row.trial_grace_ends_at}`,
          type: 'grace_period_warning',
          title: `Grace period ending soon for ${row.name}`,
          body: 'Your trial grace period ends within 24 hours. Renew your subscription to avoid service interruption.',
        };
      } else {
        milestone = {
          key: `trial_expired:${row.trial_ends_at}`,
          type: 'trial_expired',
          title: `Trial expired for ${row.name}`,
          body: 'Your BusinzCalls trial has expired. Renew your subscription in Settings to restore full access.',
        };
      }
    } else if (remainingMs <= DAY_MS) {
      milestone = {
        key: `trial_1d:${row.trial_ends_at}`,
        type: 'trial_expiry_warning',
        title: `Trial expires in 1 day for ${row.name}`,
        body: 'Your BusinzCalls trial ends within 24 hours.',
      };
    } else if (trialDays >= 3 && remainingMs <= 3 * DAY_MS) {
      milestone = {
        key: `trial_3d:${row.trial_ends_at}`,
        type: 'trial_expiry_warning',
        title: `Trial expires in 3 days for ${row.name}`,
        body: 'Your BusinzCalls trial expires in 3 days or less.',
      };
    } else if (trialDays >= 7 && remainingMs <= 7 * DAY_MS) {
      milestone = {
        key: `trial_7d:${row.trial_ends_at}`,
        type: 'trial_expiry_warning',
        title: `Trial expires in 7 days for ${row.name}`,
        body: 'Your BusinzCalls trial expires within 7 days.',
      };
    }

    if (!milestone) continue;

    const inserted = await withPlatformAdminContext(async (client) => {
      const idemp = await client.query<{ id: string }>(
        `INSERT INTO public.trial_notification_dispatches (
           account_id, milestone_key, channel, recipient_user_id, recipient_email, metadata
         ) VALUES ($1, $2, 'in_app', $3, $4, $5::jsonb)
         ON CONFLICT (account_id, milestone_key) DO NOTHING
         RETURNING id`,
        [
          row.id,
          milestone.key,
          row.owner_user_id,
          row.owner_email,
          JSON.stringify({ type: milestone.type }),
        ]
      );

      if (idemp.rows.length === 0) return false;

      await client.query(
        `SELECT set_config('app.account_id', $1, true)`,
        [row.id]
      );

      await client.query(
        `INSERT INTO public.notifications (
           account_id, user_id, type, title, body
         ) VALUES ($1, $2, $3, $4, $5)`,
        [row.id, row.owner_user_id, milestone.type, milestone.title, milestone.body]
      );
      return true;
    });

    if (inserted) {
      dispatched.push({
        accountId: row.id,
        milestoneKey: milestone.key,
        type: milestone.type,
      });

      if (emailSender && row.owner_email) {
        await emailSender({
          to: row.owner_email,
          subject: milestone.title,
          body: milestone.body,
          accountId: row.id,
          milestoneKey: milestone.key,
        }).catch(() => {});
      }
    }
  }

  return {
    checked: rows.length,
    dispatched: dispatched.length,
    milestones: dispatched,
  };
}
