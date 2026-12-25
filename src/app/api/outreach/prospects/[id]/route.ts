import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  deleteOutreachProspect,
  updateOutreachProspect,
  type OutreachProspectStatus,
} from '@/lib/outreach/service';

const VALID_STATUSES = new Set<OutreachProspectStatus>([
  'new',
  'researched',
  'drafted',
  'sent',
  'replied',
  'opted_out',
  'failed',
]);

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const nextStatus =
        typeof body.status === 'string' && VALID_STATUSES.has(body.status as OutreachProspectStatus)
          ? (body.status as OutreachProspectStatus)
          : undefined;

      const updated = await updateOutreachProspect(accountId, id, {
        companyName: typeof body.companyName === 'string' ? body.companyName : undefined,
        contactName:
          body.contactName === null
            ? null
            : typeof body.contactName === 'string'
              ? body.contactName
              : undefined,
        email:
          body.email === null ? null : typeof body.email === 'string' ? body.email : undefined,
        phone:
          body.phone === null ? null : typeof body.phone === 'string' ? body.phone : undefined,
        website:
          body.website === null
            ? null
            : typeof body.website === 'string'
              ? body.website
              : undefined,
        draftEmailSubject:
          body.draftEmailSubject === null
            ? null
            : typeof body.draftEmailSubject === 'string'
              ? body.draftEmailSubject
              : undefined,
        draftEmailBody:
          body.draftEmailBody === null
            ? null
            : typeof body.draftEmailBody === 'string'
              ? body.draftEmailBody
              : undefined,
        draftWhatsappText:
          body.draftWhatsappText === null
            ? null
            : typeof body.draftWhatsappText === 'string'
              ? body.draftWhatsappText
              : undefined,
        status: nextStatus,
      });

      if (!updated) {
        return NextResponse.json({ error: 'Prospect not found' }, { status: 404 });
      }
      return NextResponse.json({ prospect: updated });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      const ok = await deleteOutreachProspect(accountId, id);
      if (!ok) {
        return NextResponse.json({ error: 'Prospect not found' }, { status: 404 });
      }
      return NextResponse.json({ deleted: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
