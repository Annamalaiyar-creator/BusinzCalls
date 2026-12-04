import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  countAudience,
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience';
import { withTenantTransaction } from '@/lib/db/pool';
import { normalizeKey } from '@/lib/contacts/dedupe-utils';
import type { Contact } from '@/types';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    const body = (await request.json()) as {
      action?: 'count' | 'resolve';
      audience?: AudienceConfig;
    };

    if (!body.audience) {
      return NextResponse.json(
        { error: 'audience is required' },
        { status: 400 }
      );
    }

    if (body.action === 'resolve') {
      const contacts = await resolveAudienceContacts(
        accountId,
        body.audience,
        async (csvRows) => {
          if (csvRows.length === 0) return [];
          return withTenantTransaction({ accountId, userId }, async (client) => {
            const uniqueByKey = new Map<string, { phone: string; name?: string }>();
            for (const row of csvRows) {
              const key = normalizeKey(row.phone);
              if (key && !uniqueByKey.has(key)) {
                uniqueByKey.set(key, row);
              }
            }
            const keys = Array.from(uniqueByKey.keys());
            if (keys.length === 0) return [];

            const { rows: existing } = await client.query<Contact>(
              `SELECT * FROM public.contacts
               WHERE account_id = $1 AND phone_normalized = ANY($2::text[])`,
              [accountId, keys]
            );
            const byKey = new Map<string, Contact>();
            for (const c of existing) {
              const k = normalizeKey(c.phone ?? '');
              if (k) byKey.set(k, c);
            }

            const missing = keys
              .filter((k) => !byKey.has(k))
              .map((k) => uniqueByKey.get(k)!);

            for (const row of missing) {
              const { rows: inserted } = await client.query<Contact>(
                `INSERT INTO public.contacts (account_id, user_id, phone, name)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (account_id, phone_normalized) DO UPDATE SET phone = EXCLUDED.phone
                 RETURNING *`,
                [accountId, userId, row.phone, row.name ?? null]
              );
              if (inserted[0]) {
                const k = normalizeKey(inserted[0].phone ?? '');
                if (k) byKey.set(k, inserted[0]);
              }
            }

            return keys
              .map((k) => byKey.get(k))
              .filter((c): c is Contact => Boolean(c));
          });
        }
      );
      return NextResponse.json({ contacts });
    }

    const count = await countAudience(accountId, body.audience);
    return NextResponse.json({ count });
  } catch (error) {
    return toErrorResponse(error);
  }
}
