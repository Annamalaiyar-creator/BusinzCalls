import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

function resolveContactVariables(
  variables: Record<string, VariableMapping>,
  contact: Record<string, unknown>,
  customValues: Map<string, string> | undefined
): string[] {
  const keys = Object.keys(variables).sort((a, b) => Number(a) - Number(b));
  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;
    if (v.type === 'field') {
      const val = contact[v.value];
      return typeof val === 'string' ? val : '';
    }
    return customValues?.get(v.value) ?? '';
  });
}

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const { rows } = await query(
      `SELECT *
       FROM public.broadcasts
       WHERE account_id = $1
       ORDER BY created_at DESC`,
      [accountId]
    );
    return NextResponse.json({ broadcasts: rows });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    const body = await request.json().catch(() => null);

    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const templateName =
      typeof body?.template_name === 'string' ? body.template_name.trim() : '';
    const templateLanguage =
      typeof body?.template_language === 'string' && body.template_language.trim()
        ? body.template_language.trim()
        : 'en_US';
    const status =
      body?.status === 'sending' || body?.status === 'scheduled'
        ? body.status
        : 'draft';

    if (!name || !templateName) {
      return NextResponse.json(
        { error: 'Broadcast name and template_name are required' },
        { status: 400 }
      );
    }

    const contactIds = Array.isArray(body?.contact_ids)
      ? (body.contact_ids as string[])
      : null;
    const variables = (body?.template_variables ?? {}) as Record<
      string,
      VariableMapping
    >;

    const result = await withTenantTransaction({ accountId, userId }, async (client) => {
      const bcRes = await client.query<{ id: string }>(
        `INSERT INTO public.broadcasts (
           user_id, account_id, name, template_name, template_language,
           template_variables, audience_filter, scheduled_at, status,
           total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, 0, 0, 0, 0, 0)
         RETURNING *`,
        [
          userId,
          accountId,
          name,
          templateName,
          templateLanguage,
          JSON.stringify(variables),
          JSON.stringify(body?.audience_filter ?? {}),
          body?.scheduled_at ?? null,
          status,
          Number(body?.total_recipients ?? contactIds?.length ?? 0),
        ]
      );
      const broadcast = bcRes.rows[0];
      let recipients: Array<Record<string, unknown>> = [];

      if (contactIds && contactIds.length > 0) {
        const contactsRes = await client.query<
          { id: string } & Record<string, unknown>
        >(
          `SELECT * FROM public.contacts
           WHERE account_id = $1 AND id = ANY($2::uuid[])`,
          [accountId, contactIds]
        );

        const customValRes = await client.query<{
          contact_id: string;
          custom_field_id: string;
          value: string | null;
        }>(
          `SELECT contact_id, custom_field_id, value
           FROM public.contact_custom_values
           WHERE contact_id = ANY($1::uuid[])`,
          [contactIds]
        );
        const cvIndex = new Map<string, Map<string, string>>();
        for (const r of customValRes.rows) {
          const m = cvIndex.get(r.contact_id) ?? new Map<string, string>();
          m.set(r.custom_field_id, r.value ?? '');
          cvIndex.set(r.contact_id, m);
        }

        const cids = contactsRes.rows.map((c) => c.id);
        const paramsJson = contactsRes.rows.map((c) =>
          JSON.stringify(
            resolveContactVariables(variables, c, cvIndex.get(c.id))
          )
        );

        if (cids.length > 0) {
          await client.query(
            `INSERT INTO public.broadcast_recipients (
               broadcast_id, contact_id, template_params, status
             )
             SELECT $1, cid, tp::jsonb, 'pending'
             FROM unnest($2::uuid[], $3::text[]) AS t(cid, tp)`,
            [broadcast.id, cids, paramsJson]
          );

          const recRes = await client.query<Record<string, unknown>>(
            `SELECT r.*,
               CASE WHEN c.id IS NOT NULL THEN row_to_json(c.*) ELSE NULL END AS contact
             FROM public.broadcast_recipients r
             LEFT JOIN public.contacts c ON c.id = r.contact_id
             WHERE r.broadcast_id = $1
             ORDER BY r.id ASC`,
            [broadcast.id]
          );
          recipients = recRes.rows;
        }
      }

      return { broadcast, recipients };
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
