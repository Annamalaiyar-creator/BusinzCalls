import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { normalizeKey } from '@/lib/contacts/dedupe-utils';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const url = new URL(request.url);
    const q = url.searchParams.get('q')?.trim() || '';
    const tagIdsRaw = url.searchParams.get('tagIds')?.trim() || '';
    const tagIds = tagIdsRaw ? tagIdsRaw.split(',').filter(Boolean) : [];
    const page = Math.max(1, Number(url.searchParams.get('page') || 1));
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 25)));
    const offset = (page - 1) * limit;

    const params: unknown[] = [accountId];
    const where: string[] = ['c.account_id = $1'];

    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(c.name ILIKE $${params.length} OR c.phone ILIKE $${params.length} OR c.email ILIKE $${params.length} OR c.company ILIKE $${params.length})`
      );
    }

    if (tagIds.length > 0) {
      params.push(tagIds);
      where.push(
        `EXISTS (
           SELECT 1 FROM public.contact_tags ct
           WHERE ct.contact_id = c.id AND ct.tag_id = ANY($${params.length}::uuid[])
         )`
      );
    }

    const whereSql = where.join(' AND ');
    const listParams = [...params, limit, offset];
    const { total, contacts, ctRows } = await withTenantTransaction(
      { accountId },
      async (client) => {
        const countRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM public.contacts c WHERE ${whereSql}`,
          params
        );
        const total = Number(countRes.rows[0]?.cnt ?? 0);

        const { rows: contacts } = await client.query<
          { id: string } & Record<string, unknown>
        >(
          `SELECT c.*
           FROM public.contacts c
           WHERE ${whereSql}
           ORDER BY c.created_at DESC, c.id ASC
           LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
          listParams
        );

        const contactIds = contacts.map((c) => c.id);
        let ctRows: Array<{
          contact_id: string;
          id: string;
          name: string;
          color: string;
        }> = [];
        if (contactIds.length > 0) {
          const ctRes = await client.query<{
            contact_id: string;
            id: string;
            name: string;
            color: string;
          }>(
            `SELECT ct.contact_id, t.id, t.name, t.color
             FROM public.contact_tags ct
             JOIN public.tags t ON t.id = ct.tag_id
             WHERE ct.contact_id = ANY($1::uuid[])`,
            [contactIds]
          );
          ctRows = ctRes.rows;
        }
        return { total, contacts, ctRows };
      }
    );

    const contactTags: Record<string, Array<{ id: string; name: string; color: string }>> = {};
    for (const row of ctRows) {
      if (!contactTags[row.contact_id]) contactTags[row.contact_id] = [];
      contactTags[row.contact_id].push({
        id: row.id,
        name: row.name,
        color: row.color,
      });
    }

    return NextResponse.json({ contacts, total, contactTags });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    const body = await request.json().catch(() => null);

    // Bulk import path
    if (Array.isArray(body?.rows)) {
      const rows = body.rows as Array<{
        phone: string;
        name?: string | null;
        email?: string | null;
        company?: string | null;
      }>;
      const updateExisting = Boolean(body?.updateExisting);

      const existingRes = await query<{ id: string; phone: string }>(
        `SELECT id, phone FROM public.contacts WHERE account_id = $1`,
        [accountId]
      );
      const existingByKey = new Map<string, string>();
      for (const r of existingRes.rows) {
        const k = normalizeKey(r.phone);
        if (k) existingByKey.set(k, r.id);
      }

      let created = 0;
      let updated = 0;
      let skipped = 0;
      let failed = 0;
      const importedContacts: Array<{ id: string; phone: string }> = [];

      for (const row of rows) {
        const phone = typeof row.phone === 'string' ? row.phone.trim() : '';
        const key = normalizeKey(phone);
        if (!phone || !key) {
          failed++;
          continue;
        }
        const existingId = existingByKey.get(key);
        if (existingId) {
          if (updateExisting) {
            await query(
              `UPDATE public.contacts
               SET name = COALESCE($1, name),
                   email = COALESCE($2, email),
                   company = COALESCE($3, company),
                   updated_at = now()
               WHERE id = $4 AND account_id = $5`,
              [row.name ?? null, row.email ?? null, row.company ?? null, existingId, accountId]
            );
            updated++;
            importedContacts.push({ id: existingId, phone });
          } else {
            skipped++;
          }
          continue;
        }

        try {
          const ins = await query<{ id: string; phone: string }>(
            `INSERT INTO public.contacts (account_id, user_id, phone, name, email, company)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, phone`,
            [accountId, userId, phone, row.name ?? null, row.email ?? null, row.company ?? null]
          );
          created++;
          existingByKey.set(key, ins.rows[0].id);
          importedContacts.push(ins.rows[0]);
        } catch {
          failed++;
        }
      }

      return NextResponse.json({ created, updated, skipped, failed, importedContacts });
    }

    // Single contact create
    const phone = typeof body?.phone === 'string' ? body.phone.trim() : '';
    if (!phone) {
      return NextResponse.json({ error: 'Phone is required' }, { status: 400 });
    }

    const { rows } = await query(
      `INSERT INTO public.contacts (account_id, user_id, phone, name, email, company)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        accountId,
        userId,
        phone,
        typeof body?.name === 'string' ? body.name.trim() || null : null,
        typeof body?.email === 'string' ? body.email.trim() || null : null,
        typeof body?.company === 'string' ? body.company.trim() || null : null,
      ]
    );

    return NextResponse.json({ contact: rows[0] }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const ids = Array.isArray(body?.ids) ? (body.ids as string[]) : [];
    if (ids.length === 0) {
      return NextResponse.json({ error: 'Contact ids are required' }, { status: 400 });
    }

    await query(
      `DELETE FROM public.contacts WHERE account_id = $1 AND id = ANY($2::uuid[])`,
      [accountId, ids]
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
