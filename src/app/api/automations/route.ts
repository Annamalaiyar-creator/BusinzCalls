import { NextResponse } from 'next/server';
import {
  withAccountContext,
  withRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { getTemplate } from '@/lib/automations/templates';
import {
  insertSteps,
  type BuilderStepInput,
} from '@/lib/automations/steps-tree';
import {
  validateStepsForActivation,
  validateTriggerForActivation,
} from '@/lib/automations/validate';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    return await withAccountContext(async ({ accountId }) => {
      const { rows } = await query(
        `SELECT * FROM public.automations
         WHERE account_id = $1
         ORDER BY created_at DESC`,
        [accountId]
      );
      return NextResponse.json({ automations: rows });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    return await withRole('agent', async (ctx) => {
      const body = await request.json().catch(() => null);
      if (!body)
        return NextResponse.json(
          { error: t('common.invalidJson') },
          { status: 400 }
        );

      const {
        name,
        description,
        trigger_type,
        trigger_config,
        is_active,
        steps,
        template,
      } = body;

      let effectiveSteps: BuilderStepInput[] | undefined = steps;
      let effectiveName = name;
      let effectiveDescription = description;
      let effectiveTriggerType = trigger_type;
      let effectiveTriggerConfig = trigger_config;

      if (template && (!steps || steps.length === 0)) {
        const tpl = getTemplate(template);
        if (tpl) {
          effectiveName = effectiveName ?? tpl.name;
          effectiveDescription = effectiveDescription ?? tpl.description;
          effectiveTriggerType = effectiveTriggerType ?? tpl.trigger_type;
          effectiveTriggerConfig = effectiveTriggerConfig ?? tpl.trigger_config;
          effectiveSteps = tpl.steps as unknown as BuilderStepInput[];
        }
      }

      if (!effectiveName || !effectiveTriggerType) {
        return NextResponse.json(
          { error: t('automations.nameTriggerRequired') },
          { status: 400 }
        );
      }

      if (is_active) {
        const issues = [
          ...validateTriggerForActivation(
            effectiveTriggerType,
            effectiveTriggerConfig ?? {}
          ),
          ...validateStepsForActivation(
            (effectiveSteps ?? []) as unknown as {
              step_type: string;
              step_config: Record<string, unknown>;
            }[]
          ),
        ];
        if (issues.length > 0) {
          return NextResponse.json(
            { error: t('automations.invalidActivateConfig'), issues },
            { status: 400 }
          );
        }
      }

      let automation: { id: string } & Record<string, unknown>;
      try {
        const { rows } = await query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO public.automations (
             user_id, account_id, name, description, trigger_type, trigger_config, is_active
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           RETURNING *`,
          [
            ctx.userId,
            ctx.accountId,
            effectiveName,
            effectiveDescription ?? null,
            effectiveTriggerType,
            JSON.stringify(effectiveTriggerConfig ?? {}),
            !!is_active,
          ]
        );
        if (!rows[0]) {
          return NextResponse.json(
            { error: t('common.insertFailed') },
            { status: 500 }
          );
        }
        automation = rows[0];
      } catch (insertErr) {
        return NextResponse.json(
          {
            error:
              insertErr instanceof Error
                ? insertErr.message
                : t('common.insertFailed'),
          },
          { status: 500 }
        );
      }

      if (effectiveSteps && effectiveSteps.length > 0) {
        const err = await insertSteps(automation.id, effectiveSteps);
        if (err) return NextResponse.json({ error: err }, { status: 500 });
      }

      return NextResponse.json({ automation }, { status: 201 });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
