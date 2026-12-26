import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import {
  createMetaChannelConnection,
  listMetaChannelConnections,
  type MetaChannelType,
} from '@/lib/meta-channels/service';

export async function GET() {
  try {
    return await withRole('admin', async ({ accountId }) => {
      const connections = await listMetaChannelConnections(accountId);
      return NextResponse.json({ connections });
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
      const channel: MetaChannelType =
        body.channel === 'instagram' ? 'instagram' : 'facebook';
      const pageId = typeof body.pageId === 'string' ? body.pageId.trim() : '';
      const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
      if (!pageId || !accessToken) {
        return NextResponse.json(
          { error: 'Page ID and Page Access Token are required' },
          { status: 400 }
        );
      }
      const connection = await createMetaChannelConnection(accountId, {
        channel,
        pageId,
        igBusinessId: typeof body.igBusinessId === 'string' ? body.igBusinessId : null,
        displayName:
          typeof body.displayName === 'string' ? body.displayName : `${channel} Page`,
        accessToken,
        autoReplyEnabled: typeof body.autoReplyEnabled === 'boolean' ? body.autoReplyEnabled : true,
        commentDmEnabled: typeof body.commentDmEnabled === 'boolean' ? body.commentDmEnabled : false,
        commentDmKeyword: typeof body.commentDmKeyword === 'string' ? body.commentDmKeyword : '',
        commentDmReply: typeof body.commentDmReply === 'string' ? body.commentDmReply : '',
        leadAdsEnabled: typeof body.leadAdsEnabled === 'boolean' ? body.leadAdsEnabled : true,
        defaultPipelineId:
          typeof body.defaultPipelineId === 'string' ? body.defaultPipelineId || null : null,
        defaultStageId:
          typeof body.defaultStageId === 'string' ? body.defaultStageId || null : null,
      });
      return NextResponse.json({ connection }, { status: 201 });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
