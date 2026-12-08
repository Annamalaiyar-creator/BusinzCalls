import { NextResponse } from 'next/server';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { withTenantTransaction } from '@/lib/db';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { assertCompanyOperationalWrite } from '@/lib/entitlements/service';
import {
  commitResourceReservation,
  releaseResourceReservation,
  reserveResourceQuota,
} from '@/lib/entitlements/quotas';
import {
  ALLOWED_BUCKETS,
  MAX_STORAGE_BYTES,
  getStorageRoot,
  writeTenantFile,
} from '@/lib/storage/native-storage';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }

    const { accountId, userId, role } = await getCurrentAccount();
    await assertCompanyOperationalWrite(accountId);

    const formData = await request.formData().catch(() => null);
    if (!formData) {
      return NextResponse.json({ error: 'Multipart form data required.' }, { status: 400 });
    }

    const file = formData.get('file');
    const bucket = String(formData.get('bucket') || 'chat-media');

    if (bucket !== 'avatars' && role === 'viewer') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'Missing file field.' }, { status: 400 });
    }
    if (!ALLOWED_BUCKETS.has(bucket)) {
      return NextResponse.json({ error: 'Invalid bucket.' }, { status: 400 });
    }
    if (file.type && file.type.toLowerCase().includes('svg')) {
      return NextResponse.json({ error: 'SVG uploads are not permitted.' }, { status: 400 });
    }
    if (file.size > MAX_STORAGE_BYTES) {
      return NextResponse.json({ error: 'File exceeds 16 MiB limit.' }, { status: 413 });
    }

    const resv = await reserveResourceQuota({
      accountId,
      resourceKey: 'storage_mb',
      amount: Math.max(1, Math.ceil(file.size / (1024 * 1024))),
    });
    const storageResvId = resv.reservationId;

    const bytes = new Uint8Array(await file.arrayBuffer());
    let written;
    try {
      written = await writeTenantFile({
        accountId,
        bucket,
        originalName: file.name || 'upload.bin',
        mimeType: file.type || 'application/octet-stream',
        bytes,
      });
    } catch (err) {
      await releaseResourceReservation(storageResvId);
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Upload rejected' },
        { status: 400 }
      );
    }

    let fileRecord;
    try {
      fileRecord = await withTenantTransaction(
        { accountId, userId },
        async (client) => {
          const res = await client.query<{ id: string }>(
            `INSERT INTO public.stored_files
               (account_id, uploaded_by, bucket, storage_key, original_name, mime_type, size_bytes)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id`,
            [
              accountId,
              userId,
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
      await commitResourceReservation(storageResvId);
    } catch (err) {
      await releaseResourceReservation(storageResvId);
      await unlink(path.join(getStorageRoot(), accountId, bucket, written.storageKey)).catch(() => {});
      throw err;
    }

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
  } catch (err) {
    return toErrorResponse(err);
  }
}
