import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getActiveNativeSession, hasRequiredRole } from '@/lib/auth/session';
import {
  ALLOWED_BUCKETS,
  MAX_STORAGE_BYTES,
  writeTenantFile,
} from '@/lib/storage/native-storage';

export async function POST(request: Request) {
  if (!verifyCsrfOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const formData = await request.formData().catch(() => null);
  if (!formData) {
    return NextResponse.json({ error: 'Multipart form data required.' }, { status: 400 });
  }

  const file = formData.get('file');
  const bucket = String(formData.get('bucket') || 'chat-media');

  if (bucket !== 'avatars' && !hasRequiredRole(session.role, 'agent')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Missing file field.' }, { status: 400 });
  }
  if (!ALLOWED_BUCKETS.has(bucket)) {
    return NextResponse.json({ error: 'Invalid bucket.' }, { status: 400 });
  }
  if (file.size > MAX_STORAGE_BYTES) {
    return NextResponse.json({ error: 'File exceeds 16 MiB limit.' }, { status: 413 });
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  let written;
  try {
    written = await writeTenantFile({
      accountId: session.accountId,
      bucket,
      originalName: file.name || 'upload.bin',
      mimeType: file.type || 'application/octet-stream',
      bytes,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Upload rejected' },
      { status: 400 }
    );
  }

  const fileRecord = await withTenantTransaction(
    { accountId: session.accountId, userId: session.userId },
    async (client) => {
      const res = await client.query<{ id: string }>(
        `INSERT INTO public.stored_files
           (account_id, uploaded_by, bucket, storage_key, original_name, mime_type, size_bytes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          session.accountId,
          session.userId,
          bucket,
          written.storageKey,
          file.name || 'upload.bin',
          file.type || 'application/octet-stream',
          written.sizeBytes,
        ]
      );
      return res.rows[0];
    }
  );

  const url = `/api/native-storage/${fileRecord.id}`;
  return NextResponse.json(
    {
      fileId: fileRecord.id,
      url,
      file: {
        id: fileRecord.id,
        url,
        storageKey: written.storageKey,
        bucket,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: written.sizeBytes,
      },
      bucket,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: written.sizeBytes,
    },
    { status: 201 }
  );
}
