import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  getMdDispatchSettings,
  upsertMdDispatchSettings,
} from '@/lib/reports/md-dispatch-service';

export async function GET() {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const settings = await getMdDispatchSettings(accountId);
      return NextResponse.json({ settings });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        enabled?: unknown;
        sendTimeIst?: unknown;
        recipientPhones?: unknown;
        fromWhatsappConfigId?: unknown;
        crmEndpointPath?: unknown;
        deliveryMode?: unknown;
      } | null;

      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const recipientPhones = Array.isArray(body.recipientPhones)
        ? body.recipientPhones.filter((p): p is string => typeof p === 'string')
        : typeof body.recipientPhones === 'string'
          ? body.recipientPhones.split(',').map((s) => s.trim()).filter(Boolean)
          : [];

      const deliveryMode =
        body.deliveryMode === 'template' ? 'template' : 'document';

      const settings = await upsertMdDispatchSettings(accountId, {
        enabled: Boolean(body.enabled),
        sendTimeIst: typeof body.sendTimeIst === 'string' ? body.sendTimeIst : '18:30',
        recipientPhones,
        fromWhatsappConfigId:
          typeof body.fromWhatsappConfigId === 'string' && body.fromWhatsappConfigId.trim()
            ? body.fromWhatsappConfigId.trim()
            : null,
        crmEndpointPath:
          typeof body.crmEndpointPath === 'string' ? body.crmEndpointPath : undefined,
        deliveryMode,
      });

      return NextResponse.json({ settings });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
