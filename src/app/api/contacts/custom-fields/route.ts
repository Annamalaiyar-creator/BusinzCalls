import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const includeSample =
      new URL(request.url).searchParams.get('includeSample') === '1';

    const fieldsRes = await query(
      `SELECT * FROM public.custom_fields
       WHERE account_id = $1
       ORDER BY field_name ASC`,
      [accountId]
    );

    if (!includeSample) {
      return NextResponse.json({ customFields: fieldsRes.rows });
    }

    const contactRes = await query<{ id: string } & Record<string, unknown>>(
      `SELECT * FROM public.contacts
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [accountId]
    );
    const sampleContact = contactRes.rows[0] ?? null;

    let sampleCustomValues: Array<{ custom_field_id: string; value: string | null }> = [];
    if (sampleContact) {
      const valRes = await withTenantTransaction({ accountId }, (client) =>
        client.query<{ custom_field_id: string; value: string | null }>(
          `SELECT custom_field_id, value
           FROM public.contact_custom_values
           WHERE contact_id = $1`,
          [sampleContact.id]
        )
      );
      sampleCustomValues = valRes.rows;
    }

    return NextResponse.json({
      customFields: fieldsRes.rows,
      sampleContact,
      sampleCustomValues,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const body = await request.json().catch(() => null);
    const fieldName =
      typeof body?.field_name === 'string' ? body.field_name.trim() : '';
    const fieldType =
      typeof body?.field_type === 'string' && body.field_type.trim()
        ? body.field_type.trim()
        : 'text';
    const fieldOptions = body?.field_options ?? null;

    if (!fieldName) {
      return NextResponse.json(
        { error: 'Field name is required' },
        { status: 400 }
      );
    }

    const { rows } = await query(
      `INSERT INTO public.custom_fields (account_id, user_id, field_name, field_type, field_options)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING *`,
      [
        accountId,
        userId,
        fieldName,
        fieldType,
        fieldOptions ? JSON.stringify(fieldOptions) : null,
      ]
    );

    return NextResponse.json({ customField: rows[0] }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const body = await request.json().catch(() => null);
    const id = typeof body?.id === 'string' ? body.id : '';
    const fieldName =
      typeof body?.field_name === 'string' ? body.field_name.trim() : '';
    const fieldType =
      typeof body?.field_type === 'string' ? body.field_type.trim() : '';
    const fieldOptions = body?.field_options ?? null;

    if (!id || !fieldName) {
      return NextResponse.json(
        { error: 'id and field_name are required' },
        { status: 400 }
      );
    }

    const { rows } = await query(
      `UPDATE public.custom_fields
       SET field_name = $1,
           field_type = COALESCE(NULLIF($2, ''), field_type),
           field_options = $3::jsonb
       WHERE id = $4 AND account_id = $5
       RETURNING *`,
      [
        fieldName,
        fieldType,
        fieldOptions ? JSON.stringify(fieldOptions) : null,
        id,
        accountId,
      ]
    );
    return NextResponse.json({ customField: rows[0] ?? null });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const id = new URL(request.url).searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Field id is required' }, { status: 400 });
    }
    await query(
      `DELETE FROM public.custom_fields WHERE id = $1 AND account_id = $2`,
      [id, accountId]
    );
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
