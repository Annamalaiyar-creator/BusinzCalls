import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const ALLOWED_BUCKETS = new Set([
  'chat-media',
  'voice-notes',
  'avatars',
  'whatsapp-media',
  'documents',
]);

export const MAX_STORAGE_BYTES = 16 * 1024 * 1024; // 16 MiB

const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'video/'];
const ALLOWED_MIME_EXACT = new Set([
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export function getStorageRoot(): string {
  return process.env.STORAGE_ROOT || '/var/lib/businzcalls-storage';
}

export function isAllowedMimeType(mime: string): boolean {
  const clean = mime.split(';')[0].trim().toLowerCase();
  if (ALLOWED_MIME_EXACT.has(clean)) return true;
  return ALLOWED_MIME_PREFIXES.some((p) => clean.startsWith(p));
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value
  );
}

/**
 * Resolve a tenant-isolated file path inside `<STORAGE_ROOT>/<accountId>/<bucket>/...`
 * with strict path traversal protection.
 */
export function resolveTenantStoragePath(
  accountId: string,
  bucket: string,
  storageKey: string
): string {
  if (!isValidUuid(accountId)) {
    throw new Error('Invalid accountId for storage.');
  }
  if (!ALLOWED_BUCKETS.has(bucket)) {
    throw new Error(`Unsupported storage bucket: ${bucket}`);
  }
  if (
    !storageKey ||
    storageKey.includes('\0') ||
    storageKey.includes('..') ||
    path.isAbsolute(storageKey)
  ) {
    throw new Error('Invalid storage key (path traversal rejected).');
  }

  const root = path.resolve(getStorageRoot());
  const tenantDir = path.resolve(root, accountId, bucket);
  const resolved = path.resolve(tenantDir, storageKey);

  if (!resolved.startsWith(tenantDir + path.sep)) {
    throw new Error('Path traversal outside tenant directory rejected.');
  }
  return resolved;
}

export async function writeTenantFile(params: {
  accountId: string;
  bucket: string;
  originalName: string;
  mimeType: string;
  bytes: Uint8Array;
}): Promise<{ storageKey: string; fullPath: string; sizeBytes: number }> {
  if (!isAllowedMimeType(params.mimeType)) {
    throw new Error(`Unsupported file type: ${params.mimeType}`);
  }
  if (params.bytes.byteLength === 0) {
    throw new Error('Empty file upload is not allowed.');
  }
  if (params.bytes.byteLength > MAX_STORAGE_BYTES) {
    throw new Error('File exceeds 16 MiB limit.');
  }

  const ext = path.extname(params.originalName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
  const storageKey = `${crypto.randomUUID()}${ext}`;
  const fullPath = resolveTenantStoragePath(
    params.accountId,
    params.bucket,
    storageKey
  );

  await fs.mkdir(path.dirname(fullPath), { recursive: true, mode: 0o750 });
  await fs.writeFile(fullPath, params.bytes, { mode: 0o640 });

  return {
    storageKey,
    fullPath,
    sizeBytes: params.bytes.byteLength,
  };
}

export async function readTenantFile(params: {
  accountId: string;
  bucket: string;
  storageKey: string;
}): Promise<Buffer> {
  const fullPath = resolveTenantStoragePath(
    params.accountId,
    params.bucket,
    params.storageKey
  );
  return fs.readFile(fullPath);
}
