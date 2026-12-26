import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  deleteMetaChannelConnection,
  updateMetaChannelConnection,
} from '@/lib/meta-channels/service';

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
      const connection = await updateMetaChannelConnection(accountId, id, {
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        igBusinessId:
          body.igBusinessId === null
            ? null
            : typeof body.igBusinessId === 'string'
              ? body.igBusinessId
              : undefined,
        accessToken: typeof body.accessToken === 'string' ? body.accessToken : undefined,
        autoReplyEnabled:
          typeof body.autoReplyEnabled === 'boolean' ? body.autoReplyEnabled : undefined,
        commentDmEnabled:
          typeof body.commentDmEnabled === 'boolean' ? body.commentDmEnabled : undefined,
        commentDmKeyword:
          typeof body.commentDmKeyword === 'string' ? body.commentDmKeyword : undefined,
        commentDmReply:
          typeof body.commentDmReply === 'string' ? body.commentDmReply : undefined,
        leadAdsEnabled:
          typeof body.leadAdsEnabled === 'boolean' ? body.leadAdsEnabled : undefined,
        defaultPipelineId:
          body.defaultPipelineId === null
            ? null
            : typeof body.defaultPipelineId === 'string'
              ? body.defaultPipelineId
              : undefined,
        defaultStageId:
          body.defaultStageId === null
            ? null
            : typeof body.defaultStageId === 'string'
              ? body.defaultStageId
              : undefined,
        isActive: typeof body.isActive === 'boolean' ? body.isActive : undefined,
      });
      if (!connection) {
        return NextResponse.json({ error: 'Connection not found' }, { status: 404 });
      }
      return NextResponse.json({ connection });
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
      const ok = await deleteMetaChannelConnection(accountId, id);
      if (!ok) {
        return NextResponse.json({ error: 'Connection not found' }, { status: 404 });
      }
      return NextResponse.json({ deleted: true });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
