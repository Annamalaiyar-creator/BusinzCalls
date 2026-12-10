import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import { fetchAccountTags } from '@/lib/settings/account-catalog';

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount();
    return await runWithTenantScopeSafe({ accountId }, async () => {
      const tags = await fetchAccountTags(accountId);
      return NextResponse.json({ tags });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');
    return await runWithTenantScopeSafe({ accountId, userId }, async () => {
      const body = await request.json().catch(() => null);
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      const color = typeof body?.color === 'string' && body.color.trim() ? body.color.trim() : '#3b82f6';
      if (!name) {
        return NextResponse.json({ error: 'Tag name is required' }, { status: 400 });
      }
      const { rows } = await query(
        `INSERT INTO public.tags (user_id, account_id, name, color)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [userId, accountId, name, color]
      );
      return NextResponse.json({ tag: rows[0] }, { status: 201 });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const { accountId } = await requireRole('agent');
    return await runWithTenantScopeSafe({ accountId }, async () => {
      const id = new URL(request.url).searchParams.get('id');
      if (!id) {
        return NextResponse.json({ error: 'Tag id is required' }, { status: 400 });
      }
      await query('DELETE FROM public.tags WHERE id = $1 AND account_id = $2', [id, accountId]);
      return NextResponse.json({ success: true });
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
