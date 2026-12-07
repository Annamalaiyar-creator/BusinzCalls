import { NextResponse } from 'next/server';
import { requirePermission, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

const TRANSFORMS = [
  'none',
  'lowercase',
  'uppercase',
  'trim',
  'phone_e164',
  'date_iso',
  'number',
  'boolean',
  'json',
];

async function loadIntegration(accountId: string, id: string) {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM public.integrations WHERE id = $1 AND account_id = $2 LIMIT 1`,
    [id, accountId]
  );
  return rows[0] ?? null;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requirePermission('integrations.manage');
    const { id } = await params;
    const integration = await loadIntegration(accountId, id);
    if (!integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const { rows } = await query(
      `SELECT * FROM public.integration_field_mappings
       WHERE integration_id = $1 AND account_id = $2
       ORDER BY created_at ASC`,
      [id, accountId]
    );
    return NextResponse.json({ mappings: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId } = await requireRole('admin');
    const { id } = await params;
    const integration = await loadIntegration(accountId, id);
    if (!integration)
      return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = await request.json().catch(() => null);
    const mappings: Record<string, unknown>[] | null = Array.isArray(
      body?.mappings
    )
      ? body.mappings
      : null;
    if (!mappings)
      return NextResponse.json(
        { error: 'mappings array required' },
        { status: 400 }
      );

    const rows: Array<{
      internal_field: string;
      external_field: string;
      transform: string;
      default_value: unknown;
      required: boolean;
    }> = [];

    for (const m of mappings) {
      const internalField = String(m?.internal_field ?? '').trim();
      const externalField = String(m?.external_field ?? '').trim();
      if (!internalField || !externalField)
        return NextResponse.json(
          { error: 'Each mapping needs internal_field and external_field' },
          { status: 400 }
        );
      rows.push({
        internal_field: internalField,
        external_field: externalField,
        transform: TRANSFORMS.includes(String(m.transform))
          ? String(m.transform)
          : 'none',
        default_value: m.default_value ?? null,
        required: !!m.required,
      });
    }

    await withTenantTransaction({ accountId }, async (client) => {
      await client.query(
        `DELETE FROM public.integration_field_mappings
         WHERE integration_id = $1 AND account_id = $2`,
        [id, accountId]
      );
      for (const r of rows) {
        await client.query(
          `INSERT INTO public.integration_field_mappings (
             integration_id, account_id, internal_field, external_field,
             transform, default_value, required
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [
            id,
            accountId,
            r.internal_field,
            r.external_field,
            r.transform,
            r.default_value !== null ? JSON.stringify(r.default_value) : null,
            r.required,
          ]
        );
      }
    });

    return NextResponse.json({ mappings: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}
