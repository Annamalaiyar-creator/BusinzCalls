import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  createOrSkipProspects,
  listOutreachProspects,
  type CreateProspectInput,
} from '@/lib/outreach/service';

export async function GET(request: Request) {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const url = new URL(request.url);
      const status = url.searchParams.get('status') ?? 'all';
      const search = url.searchParams.get('search') ?? '';
      const prospects = await listOutreachProspects(accountId, { status, search, limit: 150 });
      return NextResponse.json({ prospects });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        prospects?: CreateProspectInput[];
        companyName?: string;
        website?: string;
        contactName?: string;
        email?: string;
        phone?: string;
        industry?: string;
        location?: string;
        source?: string;
      } | null;

      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const items: CreateProspectInput[] = Array.isArray(body.prospects)
        ? body.prospects
        : [
            {
              companyName: body.companyName ?? '',
              website: body.website ?? null,
              contactName: body.contactName ?? null,
              email: body.email ?? null,
              phone: body.phone ?? null,
              industry: body.industry ?? null,
              location: body.location ?? null,
              source: body.source ?? 'manual',
            },
          ];

      if (items.length === 0) {
        return NextResponse.json({ error: 'No prospects provided' }, { status: 400 });
      }

      const result = await createOrSkipProspects(accountId, items.slice(0, 200));
      return NextResponse.json(result, { status: 201 });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
