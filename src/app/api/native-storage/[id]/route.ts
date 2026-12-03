import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db';
import { getActiveNativeSession } from '@/lib/auth/session';
import { isValidUuid, readTenantFile } from '@/lib/storage/native-storage';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await context.params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid file ID' }, { status: 400 });
  }

  const row = await withTenantTransaction(
    { accountId: session.accountId, userId: session.userId },
    async (client) => {
      const res = await client.query<{
        bucket: string;
        storage_key: string;
        mime_type: string;
        original_name: string;
      }>(
        `SELECT bucket, storage_key, mime_type, original_name
         FROM public.stored_files
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [id, session.accountId]
      );
      return res.rows[0] ?? null;
    }
  );

  if (!row) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  try {
    const data = await readTenantFile({
      accountId: session.accountId,
      bucket: row.bucket,
      storageKey: row.storage_key,
    });
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': row.mime_type,
        'Content-Disposition': `inline; filename="${row.original_name.replace(/["\\]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch {
    return NextResponse.json({ error: 'File unavailable' }, { status: 404 });
  }
}
