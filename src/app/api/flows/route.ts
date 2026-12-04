import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';
import { getFlowTemplate } from '@/lib/flows/templates';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const { rows } = await query(
      `SELECT * FROM public.flows
       WHERE account_id = $1
       ORDER BY created_at DESC`,
      [accountId]
    );
    return NextResponse.json({ flows: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }
  const { userId, accountId } = ctx;

  const body = (await request.json().catch(() => null)) as {
    name?: string;
    description?: string | null;
    trigger_type?: 'keyword' | 'first_inbound_message' | 'manual';
    trigger_config?: Record<string, unknown>;
    template_slug?: string;
  } | null;
  if (!body) {
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );
  }

  if (body.template_slug) {
    const template = getFlowTemplate(body.template_slug);
    if (!template) {
      return NextResponse.json(
        {
          error: t('flows.unknownTemplate', {
            slug: String(body.template_slug),
          }),
        },
        { status: 400 }
      );
    }

    try {
      const flow = await withTenantTransaction(
        { accountId, userId },
        async (client) => {
          const flowRes = await client.query<{ id: string } & Record<string, unknown>>(
            `INSERT INTO public.flows (
               user_id, account_id, name, description, status,
               trigger_type, trigger_config, entry_node_id
             ) VALUES ($1, $2, $3, $4, 'draft', $5, $6::jsonb, $7)
             RETURNING *`,
            [
              userId,
              accountId,
              body.name?.trim() || template.name,
              template.description ?? null,
              template.trigger_type,
              JSON.stringify(template.trigger_config ?? {}),
              template.entry_node_id ?? null,
            ]
          );
          const created = flowRes.rows[0];
          if (!created) throw new Error(t('flows.insertFailed'));

          for (const n of template.nodes) {
            await client.query(
              `INSERT INTO public.flow_nodes (flow_id, node_key, node_type, config)
               VALUES ($1, $2, $3, $4::jsonb)`,
              [created.id, n.node_key, n.node_type, JSON.stringify(n.config ?? {})]
            );
          }

          return created;
        }
      );

      return NextResponse.json({ flow }, { status: 201 });
    } catch (err) {
      return NextResponse.json(
        {
          error: err instanceof Error ? err.message : t('flows.insertFailed'),
        },
        { status: 500 }
      );
    }
  }

  if (!body.name?.trim()) {
    return NextResponse.json(
      { error: t('flows.nameRequired') },
      { status: 400 }
    );
  }
  const trigger_type = body.trigger_type ?? 'keyword';

  try {
    const { rows } = await query(
      `INSERT INTO public.flows (
         user_id, account_id, name, description, status, trigger_type, trigger_config
       ) VALUES ($1, $2, $3, $4, 'draft', $5, $6::jsonb)
       RETURNING *`,
      [
        userId,
        accountId,
        body.name.trim(),
        body.description ?? null,
        trigger_type,
        JSON.stringify(body.trigger_config ?? {}),
      ]
    );
    if (!rows[0]) {
      return NextResponse.json(
        { error: t('common.insertFailed') },
        { status: 500 }
      );
    }
    return NextResponse.json({ flow: rows[0] }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('common.insertFailed'),
      },
      { status: 500 }
    );
  }
}
