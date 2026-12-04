import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query, withTenantTransaction } from '@/lib/db/pool';

export async function GET(request: Request) {
  try {
    const { accountId } = await getCurrentAccount();
    const url = new URL(request.url);
    const pipelineId = url.searchParams.get('pipelineId');

    const pipelinesRes = await query(
      `SELECT * FROM public.pipelines
       WHERE account_id = $1
       ORDER BY created_at ASC`,
      [accountId]
    );

    if (!pipelineId) {
      return NextResponse.json({ pipelines: pipelinesRes.rows });
    }

    const [stagesRes, dealsRes] = await Promise.all([
      query(
        `SELECT ps.*
         FROM public.pipeline_stages ps
         JOIN public.pipelines p ON p.id = ps.pipeline_id
         WHERE ps.pipeline_id = $1 AND p.account_id = $2
         ORDER BY ps.position ASC`,
        [pipelineId, accountId]
      ),
      query(
        `SELECT d.*,
           CASE WHEN c.id IS NOT NULL THEN row_to_json(c.*) ELSE NULL END AS contact,
           CASE WHEN pr.id IS NOT NULL THEN row_to_json(pr.*) ELSE NULL END AS assignee
         FROM public.deals d
         LEFT JOIN public.contacts c ON c.id = d.contact_id
         LEFT JOIN public.profiles pr ON pr.id = d.assigned_to
         WHERE d.pipeline_id = $1 AND d.account_id = $2
         ORDER BY d.created_at DESC`,
        [pipelineId, accountId]
      ),
    ]);

    return NextResponse.json({
      pipelines: pipelinesRes.rows,
      stages: stagesRes.rows,
      deals: dealsRes.rows,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const stages = Array.isArray(body?.stages)
      ? (body.stages as Array<{ name: string; color: string; position: number }>)
      : [];

    if (!name) {
      return NextResponse.json({ error: 'Pipeline name is required' }, { status: 400 });
    }

    const pipeline = await withTenantTransaction({ accountId, userId }, async (client) => {
      const pRes = await client.query<{ id: string }>(
        `INSERT INTO public.pipelines (user_id, account_id, name)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [userId, accountId, name]
      );
      const created = pRes.rows[0];

      if (stages.length > 0) {
        const names = stages.map((s) => s.name);
        const colors = stages.map((s) => s.color);
        const positions = stages.map((s) => s.position);
        await client.query(
          `INSERT INTO public.pipeline_stages (pipeline_id, name, color, position)
           SELECT $1, n, c, pos
           FROM unnest($2::text[], $3::text[], $4::int[]) AS t(n, c, pos)`,
          [created.id, names, colors, positions]
        );
      }

      return created;
    });

    return NextResponse.json({ pipeline }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
