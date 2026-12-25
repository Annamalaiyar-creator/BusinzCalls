import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { deleteAiPoolKey, updateAiPoolKey, type AiTaskTag } from '@/lib/ai/key-pool';
import type { AiProvider } from '@/lib/ai/types';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const key = await updateAiPoolKey(accountId, id, {
        label: typeof body.label === 'string' ? body.label : undefined,
        provider:
          body.provider === 'openai' ||
          body.provider === 'anthropic' ||
          body.provider === 'openai_compatible'
            ? (body.provider as AiProvider)
            : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        baseUrl:
          body.baseUrl === null
            ? null
            : typeof body.baseUrl === 'string'
              ? body.baseUrl
              : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        taskTag:
          body.taskTag === 'all' ||
          body.taskTag === 'routing' ||
          body.taskTag === 'replies' ||
          body.taskTag === 'outreach'
            ? (body.taskTag as AiTaskTag)
            : undefined,
        priority: typeof body.priority === 'number' ? body.priority : undefined,
        isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
      });
      if (!key) return NextResponse.json({ error: 'Key not found' }, { status: 404 });
      return NextResponse.json({ key });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      const ok = await deleteAiPoolKey(accountId, id);
      if (!ok) return NextResponse.json({ error: 'Key not found' }, { status: 404 });
      return NextResponse.json({ deleted: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
