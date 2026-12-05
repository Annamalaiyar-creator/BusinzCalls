import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  ensureProvidersRegistered,
  listRegisteredProviders,
  listWorkspaceProviderFlags,
  ProviderCapabilityError,
  setWorkspaceProviderFlag,
  type ProviderKey,
} from '@/lib/messaging';

export async function GET() {
  try {
    const { accountId, userId, role } = await requireRole('admin');
    ensureProvidersRegistered();

    const flags = await listWorkspaceProviderFlags({ accountId, userId });
    const adapters = listRegisteredProviders().map((a) => ({
      provider_key: a.providerKey,
      display_name: a.displayName,
      capabilities: a.capabilities,
    }));

    return NextResponse.json({
      role,
      flags,
      adapters,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId } = await requireRole('owner');
    const body = (await request.json().catch(() => null)) as {
      provider_key?: unknown;
      is_enabled?: unknown;
    } | null;

    const providerKey =
      typeof body?.provider_key === 'string' ? body.provider_key.trim() : '';
    const isEnabled = body?.is_enabled;

    if (!providerKey || typeof isEnabled !== 'boolean') {
      return NextResponse.json(
        { error: 'provider_key and boolean is_enabled are required.' },
        { status: 400 }
      );
    }

    await setWorkspaceProviderFlag({
      accountId,
      userId,
      providerKey: providerKey as ProviderKey,
      isEnabled,
    });

    const flags = await listWorkspaceProviderFlags({ accountId, userId });
    return NextResponse.json({ ok: true, flags });
  } catch (err) {
    if (err instanceof ProviderCapabilityError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return toErrorResponse(err);
  }
}
