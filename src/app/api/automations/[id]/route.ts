import { NextResponse } from 'next/server';
import {
  withAccountContext,
  withRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import {
  loadStepsTree,
  replaceSteps,
  type BuilderStepInput,
} from '@/lib/automations/steps-tree';
import {
  validateStepsForActivation,
  validateTriggerForActivation,
} from '@/lib/automations/validate';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    return await withAccountContext(async ({ accountId }) => {
      let automation: Record<string, unknown> | undefined;
      try {
        const res = await query<Record<string, unknown>>(
          `SELECT * FROM public.automations WHERE id = $1 AND account_id = $2 LIMIT 1`,
          [id, accountId]
        );
        automation = res.rows[0];
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }

      if (!automation)
        return NextResponse.json({ error: t('common.notFound') }, { status: 404 });

      const steps = await loadStepsTree(id);
      return NextResponse.json({ automation, steps });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    return await withRole('agent', async ({ accountId }) => {
      const body = await request.json().catch(() => null);
      if (!body)
        return NextResponse.json(
          { error: t('common.invalidJson') },
          { status: 400 }
        );

      const { rows: existingRows } = await query<{
        id: string;
        account_id: string;
        is_active: boolean;
        trigger_type: string;
        trigger_config: Record<string, unknown>;
      }>(
        `SELECT id, account_id, is_active, trigger_type, trigger_config
         FROM public.automations
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [id, accountId]
      );
      const existing = existingRows[0];
      if (!existing) {
        return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
      }

      const update: Record<string, unknown> = {};
      for (const k of [
        'name',
        'description',
        'trigger_type',
        'trigger_config',
        'is_active',
      ] as const) {
        if (k in body) update[k] = body[k];
      }

      const willBeActive =
        typeof update.is_active === 'boolean'
          ? update.is_active
          : existing.is_active;
      if (willBeActive) {
        const mergedTriggerType = (update.trigger_type ??
          existing.trigger_type) as string;
        const mergedTriggerConfig =
          update.trigger_config ?? existing.trigger_config;
        const mergedSteps = Array.isArray(body.steps)
          ? (body.steps as {
              step_type: string;
              step_config: Record<string, unknown>;
            }[])
          : await loadStepsTree(id);
        const issues = [
          ...validateTriggerForActivation(mergedTriggerType, mergedTriggerConfig),
          ...validateStepsForActivation(mergedSteps),
        ];
        if (issues.length > 0) {
          return NextResponse.json(
            {
              error: t('automations.invalidActiveConfig'),
              issues,
            },
            { status: 400 }
          );
        }
      }

      const entries = Object.entries(update);
      if (entries.length > 0) {
        const setClauses = ['updated_at = now()'];
        const values: unknown[] = [];
        for (const [k, v] of entries) {
          if (k === 'trigger_config') {
            values.push(JSON.stringify(v ?? {}));
            setClauses.push(`${k} = $${values.length}::jsonb`);
          } else {
            values.push(v);
            setClauses.push(`${k} = $${values.length}`);
          }
        }
        values.push(id, accountId);

        try {
          await query(
            `UPDATE public.automations
             SET ${setClauses.join(', ')}
             WHERE id = $${values.length - 1} AND account_id = $${values.length}`,
            values
          );
        } catch (updErr) {
          return NextResponse.json(
            { error: updErr instanceof Error ? updErr.message : String(updErr) },
            { status: 500 }
          );
        }
      }

      if (Array.isArray(body.steps)) {
        const err = await replaceSteps(id, body.steps as BuilderStepInput[]);
        if (err) return NextResponse.json({ error: err }, { status: 500 });
      }

      return NextResponse.json({ ok: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    return await withRole('agent', async ({ accountId }) => {
      try {
        const res = await query<{ id: string }>(
          `DELETE FROM public.automations WHERE id = $1 AND account_id = $2 RETURNING id`,
          [id, accountId]
        );
        if (res.rows.length === 0) {
          return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
        }
        return NextResponse.json({ ok: true });
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
