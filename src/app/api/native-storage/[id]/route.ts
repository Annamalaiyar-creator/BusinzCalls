import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyReadAllowed } from '@/lib/entitlements/service';
import { isValidUuid, readTenantFile } from '@/lib/storage/native-storage';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await getCurrentAccount();
    await assertCompanyReadAllowed(accountId);

    const { id } = await context.params;
    if (!isValidUuid(id)) {
      return NextResponse.json({ error: 'Invalid file ID' }, { status: 400 });
    }

    const row = await withTenantTransaction(
      { accountId, userId },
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
          [id, accountId]
        );
        return res.rows[0] ?? null;
      }
    );

    if (!row) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const safeMime = row.mime_type.toLowerCase();
    const forceAttachment =
      safeMime.includes('svg') || safeMime.includes('html') || safeMime.includes('javascript');
    const disposition = forceAttachment ? 'attachment' : 'inline';

    const data = await readTenantFile({
      accountId,
      bucket: row.bucket,
      storageKey: row.storage_key,
    });
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': row.mime_type,
        'Content-Disposition': `${disposition}; filename="${row.original_name.replace(/["\\]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox",
        'Cache-Control': 'private, max-age=3600',
      },
    });
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err) {
      return toErrorResponse(err);
    }
    return NextResponse.json({ error: 'File unavailable' }, { status: 404 });
  }
}
