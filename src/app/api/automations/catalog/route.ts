import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    const [tagsRes, templatesRes, customFieldsRes, pipelinesRes, stagesRes] =
      await Promise.all([
        query('SELECT * FROM public.tags WHERE account_id = $1 ORDER BY name ASC', [
          accountId,
        ]),
        query(
          "SELECT * FROM public.message_templates WHERE account_id = $1 AND status = 'APPROVED' ORDER BY name ASC",
          [accountId]
        ),
        query(
          'SELECT * FROM public.custom_fields WHERE account_id = $1 ORDER BY field_name ASC',
          [accountId]
        ),
        query(
          'SELECT id, name FROM public.pipelines WHERE account_id = $1 ORDER BY name ASC',
          [accountId]
        ),
        withTenantTransaction({ accountId }, (client) =>
          client.query(
            `SELECT ps.id, ps.name, ps.pipeline_id, ps.position
             FROM public.pipeline_stages ps
             JOIN public.pipelines p ON p.id = ps.pipeline_id
             WHERE p.account_id = $1
             ORDER BY ps.position ASC`,
            [accountId]
          )
        ),
      ]);

    return NextResponse.json({
      tags: tagsRes.rows,
      templates: templatesRes.rows,
      customFields: customFieldsRes.rows,
      pipelines: pipelinesRes.rows,
      stages: stagesRes.rows,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
