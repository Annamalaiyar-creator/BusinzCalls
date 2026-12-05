import type { PoolClient } from 'pg';
import { withTenantTransaction } from '@/lib/db/pool';
import type {
  MessagingProviderAdapter,
  ProviderCapabilities,
  ProviderKey,
} from './types';

export class ProviderCapabilityError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'ProviderCapabilityError';
    this.code = code;
    this.status = status;
  }
}

const adapterRegistry = new Map<ProviderKey, MessagingProviderAdapter>();

export function registerProviderAdapter(adapter: MessagingProviderAdapter): void {
  adapterRegistry.set(adapter.providerKey, adapter);
}

export function getProviderAdapter(providerKey: ProviderKey): MessagingProviderAdapter | null {
  return adapterRegistry.get(providerKey) ?? null;
}

export function requireProviderAdapter(providerKey: ProviderKey): MessagingProviderAdapter {
  const adapter = adapterRegistry.get(providerKey);
  if (!adapter) {
    throw new ProviderCapabilityError(
      'provider_not_registered',
      `Messaging provider "${providerKey}" is not registered.`,
      400
    );
  }
  return adapter;
}

export function listRegisteredProviders(): MessagingProviderAdapter[] {
  return Array.from(adapterRegistry.values());
}

/**
 * Isolated mock QR provider is strictly restricted to non-production
 * environments with explicit opt-in (`ENABLE_MOCK_QR_PROVIDER=true`).
 */
export function isMockQrAllowedByEnvironment(): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.ENABLE_MOCK_QR_PROVIDER === 'true'
  );
}

export function assertProviderCapability(
  adapter: MessagingProviderAdapter,
  capability: keyof ProviderCapabilities
): void {
  if (!adapter.capabilities[capability]) {
    throw new ProviderCapabilityError(
      'capability_not_supported',
      `Provider "${adapter.displayName}" does not support ${capability}.`,
      403
    );
  }
}

export interface ProviderFeatureFlagEntry {
  provider_key: ProviderKey;
  is_enabled: boolean;
  source: 'workspace' | 'system' | 'default' | 'env_blocked';
  config: Record<string, unknown>;
}

const BUILTIN_DEFAULTS: Record<string, boolean> = {
  meta_cloud: true,
  whatsapp_web_manual: true,
  assisted_onboarding: true,
  mock_qr: false,
  bsp: false,
  bsp_360dialog: false,
  bsp_twilio: false,
};

export async function isProviderEnabledForWorkspace(params: {
  accountId: string;
  userId?: string | null;
  providerKey: ProviderKey;
  client?: PoolClient;
}): Promise<boolean> {
  const { accountId, userId, providerKey, client } = params;

  if (providerKey === 'mock_qr' && !isMockQrAllowedByEnvironment()) {
    return false;
  }

  const run = async (c: PoolClient) => {
    try {
      const res = await c.query<{
        account_id: string | null;
        is_enabled: boolean;
      }>(
        `SELECT account_id, is_enabled
         FROM public.provider_feature_flags
         WHERE provider_key = $1
           AND (account_id = $2 OR account_id IS NULL)
         ORDER BY account_id NULLS LAST
         LIMIT 2`,
        [providerKey, accountId]
      );
      const rows = res?.rows ?? [];
      const workspaceRow = rows.find((r) => r.account_id === accountId);
      if (workspaceRow) return workspaceRow.is_enabled;
      const systemRow = rows.find((r) => r.account_id === null);
      if (systemRow) return systemRow.is_enabled;
      return BUILTIN_DEFAULTS[providerKey] ?? false;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      // Pre-0011 databases do not have provider_feature_flags yet.
      if (code === '42P01') {
        return BUILTIN_DEFAULTS[providerKey] ?? false;
      }
      throw err;
    }
  };

  if (client) return run(client);
  return withTenantTransaction({ accountId, userId }, run);
}

export async function listWorkspaceProviderFlags(params: {
  accountId: string;
  userId?: string | null;
  client?: PoolClient;
}): Promise<ProviderFeatureFlagEntry[]> {
  const { accountId, userId, client } = params;

  const run = async (c: PoolClient) => {
    const { rows } = await c.query<{
      account_id: string | null;
      provider_key: string;
      is_enabled: boolean;
      config: Record<string, unknown>;
    }>(
      `SELECT account_id, provider_key, is_enabled, config
       FROM public.provider_feature_flags
       WHERE account_id = $1 OR account_id IS NULL
       ORDER BY provider_key ASC, account_id NULLS LAST`,
      [accountId]
    );

    const byKey = new Map<string, ProviderFeatureFlagEntry>();
    for (const [key, defEnabled] of Object.entries(BUILTIN_DEFAULTS)) {
      byKey.set(key, {
        provider_key: key,
        is_enabled: defEnabled,
        source: 'default',
        config: {},
      });
    }

    for (const r of rows) {
      if (r.account_id === null) {
        byKey.set(r.provider_key, {
          provider_key: r.provider_key,
          is_enabled: r.is_enabled,
          source: 'system',
          config: r.config ?? {},
        });
      }
    }

    for (const r of rows) {
      if (r.account_id === accountId) {
        const prev = byKey.get(r.provider_key);
        byKey.set(r.provider_key, {
          provider_key: r.provider_key,
          is_enabled: r.is_enabled,
          source: 'workspace',
          config: { ...(prev?.config ?? {}), ...(r.config ?? {}) },
        });
      }
    }

    if (!isMockQrAllowedByEnvironment()) {
      const mockEntry = byKey.get('mock_qr');
      if (mockEntry) {
        byKey.set('mock_qr', {
          ...mockEntry,
          is_enabled: false,
          source: 'env_blocked',
        });
      }
    }

    return Array.from(byKey.values());
  };

  if (client) return run(client);
  return withTenantTransaction({ accountId, userId }, run);
}

export async function setWorkspaceProviderFlag(params: {
  accountId: string;
  userId: string;
  providerKey: ProviderKey;
  isEnabled: boolean;
  config?: Record<string, unknown>;
  client?: PoolClient;
}): Promise<void> {
  const { accountId, userId, providerKey, isEnabled, config, client } = params;
  if (providerKey === 'mock_qr' && isEnabled && !isMockQrAllowedByEnvironment()) {
    throw new ProviderCapabilityError(
      'mock_qr_blocked',
      'Mock QR provider cannot be enabled in production or without ENABLE_MOCK_QR_PROVIDER=true.',
      403
    );
  }

  const run = async (c: PoolClient) => {
    await c.query(
      `INSERT INTO public.provider_feature_flags (
         account_id, provider_key, is_enabled, config, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5, now())
       ON CONFLICT (account_id, provider_key) WHERE account_id IS NOT NULL DO UPDATE
         SET is_enabled = EXCLUDED.is_enabled,
             config = COALESCE(EXCLUDED.config, public.provider_feature_flags.config),
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [accountId, providerKey, isEnabled, JSON.stringify(config ?? {}), userId]
    );
  };

  if (client) return run(client);
  return withTenantTransaction({ accountId, userId }, run);
}
