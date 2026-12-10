import { NextResponse } from 'next/server';
import { getCurrentEmployeeContext, toErrorResponse } from '@/lib/auth/account';
import { assertUserCanAccessContact } from '@/lib/auth/resource-access';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    const { id } = await context.params;
    await assertUserCanAccessContact({ accountId, userId, role, permissions, contactId: id });

    const contactRes = await query(
      `SELECT * FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    const contact = contactRes.rows[0];
    if (!contact) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    const [tagsRes, contactTagsRes, notesRes, fieldsRes, valuesRes, convsRes, dealsRes] =
      await Promise.all([
        query(`SELECT * FROM public.tags WHERE account_id = $1 ORDER BY name ASC`, [
          accountId,
        ]),
        query(
          `SELECT t.*
           FROM public.contact_tags ct
           JOIN public.tags t ON t.id = ct.tag_id
           WHERE ct.contact_id = $1 AND t.account_id = $2`,
          [id, accountId]
        ),
        query(
          `SELECT * FROM public.contact_notes
           WHERE contact_id = $1 AND account_id = $2
           ORDER BY created_at DESC`,
          [id, accountId]
        ),
        query(
          `SELECT * FROM public.custom_fields
           WHERE account_id = $1
           ORDER BY field_name ASC`,
          [accountId]
        ),
        withTenantTransaction({ accountId, userId }, (client) =>
          client.query(
            `SELECT * FROM public.contact_custom_values WHERE contact_id = $1`,
            [id]
          )
        ),
        query(
          `SELECT * FROM public.conversations
           WHERE contact_id = $1 AND account_id = $2
           ORDER BY last_message_at DESC NULLS LAST`,
          [id, accountId]
        ),
        query(
          `SELECT d.*,
             CASE WHEN ps.id IS NOT NULL THEN row_to_json(ps.*) ELSE NULL END AS stage
           FROM public.deals d
           LEFT JOIN public.pipeline_stages ps ON ps.id = d.stage_id
           WHERE d.contact_id = $1 AND d.account_id = $2
           ORDER BY d.created_at DESC`,
          [id, accountId]
        ),
      ]);

    return NextResponse.json({
      contact,
      allTags: tagsRes.rows,
      tags: contactTagsRes.rows,
      notes: notesRes.rows,
      customFields: fieldsRes.rows,
      customValues: valuesRes.rows,
      conversations: convsRes.rows,
      deals: dealsRes.rows,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    if (!permissions['inbox.reply'] && role !== 'owner' && role !== 'admin' && role !== 'manager') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    const { id } = await context.params;
    await assertUserCanAccessContact({ accountId, userId, role, permissions, contactId: id });
    const body = await request.json().catch(() => null);

    // Custom field values update
    if (body?.custom_field_id !== undefined) {
      const fieldId = String(body.custom_field_id);
      const cfCheck = await query(
        `SELECT 1 FROM public.contact_custom_fields WHERE id = $1 AND account_id = $2 LIMIT 1`,
        [fieldId, accountId]
      );
      if (cfCheck.rows.length === 0) {
        return NextResponse.json({ error: 'Custom field not found' }, { status: 404 });
      }
      const val = body.value === null || body.value === '' ? null : String(body.value);
      if (val === null) {
        await withTenantTransaction({ accountId, userId }, (client) =>
          client.query(
            `DELETE FROM public.contact_custom_values
             WHERE contact_id = $1 AND custom_field_id = $2`,
            [id, fieldId]
          )
        );
      } else {
        await withTenantTransaction({ accountId, userId }, (client) =>
          client.query(
            `INSERT INTO public.contact_custom_values (contact_id, custom_field_id, value)
             VALUES ($1, $2, $3)
             ON CONFLICT (contact_id, custom_field_id)
             DO UPDATE SET value = EXCLUDED.value`,
            [id, fieldId, val]
          )
        );
      }
      return NextResponse.json({ success: true });
    }

    const allowed = ['phone', 'name', 'email', 'company', 'avatar_url'];
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const k of allowed) {
      if (body && k in body) {
        params.push(body[k] === '' ? null : body[k]);
        sets.push(`${k} = $${params.length}`);
      }
    }

    if (sets.length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    params.push(id, accountId);
    const res = await query(
      `UPDATE public.contacts
       SET ${sets.join(', ')}, updated_at = now()
       WHERE id = $${params.length - 1} AND account_id = $${params.length}
       RETURNING *`,
      params
    );
    if (!res.rowCount) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }

    return NextResponse.json({ contact: res.rows[0] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, role, permissions } = await getCurrentEmployeeContext();
    if (role !== 'owner' && role !== 'admin' && role !== 'manager') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    const { id } = await context.params;
    await assertUserCanAccessContact({ accountId, userId, role, permissions, contactId: id });
    const res = await query(
      `DELETE FROM public.contacts WHERE id = $1 AND account_id = $2`,
      [id, accountId]
    );
    if (!res.rowCount) {
      return NextResponse.json({ error: 'Contact not found' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
