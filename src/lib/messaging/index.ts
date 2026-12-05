import {
  getProviderAdapter,
  isProviderEnabledForWorkspace,
  ProviderCapabilityError,
  registerProviderAdapter,
  requireProviderAdapter,
} from './registry';
import { dialog360Adapter } from './adapters/360dialog';
import { metaCloudAdapter } from './adapters/meta-cloud';
import { mockQrAdapter } from './adapters/mock-qr';
import { twilioAdapter } from './adapters/twilio';
import type { MessagingProviderAdapter, ProviderKey } from './types';

let initialized = false;

export function ensureProvidersRegistered(): void {
  if (initialized) return;
  registerProviderAdapter(metaCloudAdapter);
  registerProviderAdapter(dialog360Adapter);
  registerProviderAdapter(twilioAdapter);
  registerProviderAdapter(mockQrAdapter);
  initialized = true;
}

export async function resolveAdapterForWorkspaceConnection(params: {
  accountId: string;
  userId?: string | null;
  providerKey?: ProviderKey | null;
}): Promise<MessagingProviderAdapter> {
  ensureProvidersRegistered();
  const key = (params.providerKey || 'meta_cloud') as ProviderKey;
  const enabled = await isProviderEnabledForWorkspace({
    accountId: params.accountId,
    userId: params.userId,
    providerKey: key,
  });
  if (!enabled) {
    throw new ProviderCapabilityError(
      'provider_disabled',
      `Messaging provider "${key}" is currently disabled for this workspace.`,
      403
    );
  }
  return requireProviderAdapter(key);
}

export function getRegisteredProviderAdapter(
  providerKey: ProviderKey
): MessagingProviderAdapter | null {
  ensureProvidersRegistered();
  return getProviderAdapter(providerKey);
}

export * from './types';
export * from './registry';
