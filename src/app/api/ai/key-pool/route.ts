import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { createAiPoolKey, listAiPoolKeys, type AiTaskTag } from '@/lib/ai/key-pool';
import type { AiProvider } from '@/lib/ai/types';

export async function GET() {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const keys = await listAiPoolKeys(accountId);
      return NextResponse.json({ keys });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const provider: AiProvider =
        body.provider === 'openai' || body.provider === 'anthropic' || body.provider === 'openai_compatible'
          ? body.provider
          : 'openai_compatible';
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      if (!model) {
        return NextResponse.json({ error: 'Model is required' }, { status: 400 });
      }
      const taskTag: AiTaskTag =
        body.taskTag === 'routing' || body.taskTag === 'replies' || body.taskTag === 'outreach'
          ? body.taskTag
          : 'all';

      const key = await createAiPoolKey(accountId, {
        label: typeof body.label === 'string' ? body.label : `${provider} (${taskTag})`,
        provider,
        model,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : null,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
        taskTag,
        priority: typeof body.priority === 'number' ? body.priority : 10,
        isActive: typeof body.isActive === 'boolean' ? body.isActive : true,
      });
      return NextResponse.json({ key }, { status: 201 });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
