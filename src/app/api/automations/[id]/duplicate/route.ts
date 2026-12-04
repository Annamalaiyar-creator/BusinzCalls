import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  let accountId: string;
  let userId: string;
  try {
    const ctx = await requireRole('agent');
    accountId = ctx.accountId;
    userId = ctx.userId;
  } catch (err) {
    return toErrorResponse(err);
  }

  let original: Record<string, unknown> | undefined;
  try {
    const res = await query<Record<string, unknown>>(
      `SELECT * FROM public.automations WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [id, accountId]
    );
    original = res.rows[0];
  } catch (origErr) {
    return NextResponse.json(
      { error: origErr instanceof Error ? origErr.message : String(origErr) },
      { status: 500 }
    );
  }

  if (!original)
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });

  try {
    const copy = await withTenantTransaction(
      { accountId, userId },
      async (client) => {
        const copyRes = await client.query<Record<string, unknown>>(
          `INSERT INTO public.automations (
             account_id, user_id, name, description, trigger_type, trigger_config, is_active
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, false)
           RETURNING *`,
          [
            accountId,
            userId,
            t('automations.copyName', { name: String(original!.name) }),
            original!.description ?? null,
            original!.trigger_type,
            JSON.stringify(original!.trigger_config ?? {}),
          ]
        );
        const created = copyRes.rows[0];
        if (!created) throw new Error(t('automations.copyFailed'));

        const { rows: steps } = await client.query<{
          id: string;
          parent_step_id: string | null;
          branch: string | null;
          step_type: string;
          step_config: unknown;
          position: number;
        }>(
          `SELECT id, parent_step_id, branch, step_type, step_config, position
           FROM public.automation_steps
           WHERE automation_id = $1
           ORDER BY position ASC`,
          [id]
        );

        if (steps.length > 0) {
          const idMap = new Map<string, string>();
          for (const row of steps) idMap.set(row.id, randomUUID());

          for (const row of steps) {
            await client.query(
              `INSERT INTO public.automation_steps (
                 id, automation_id, parent_step_id, branch, step_type, step_config, position
               ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
              [
                idMap.get(row.id)!,
                created.id,
                row.parent_step_id ? idMap.get(row.parent_step_id) : null,
                row.branch,
                row.step_type,
                JSON.stringify(row.step_config ?? {}),
                row.position,
              ]
            );
          }
        }

        return created;
      }
    );

    return NextResponse.json({ automation: copy }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : t('automations.copyFailed') },
      { status: 500 }
    );
  }
}
