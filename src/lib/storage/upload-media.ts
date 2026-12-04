import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

export const MEDIA_MAX_BYTES = 16 * 1024 * 1024;

export const MEDIA_MAX_BYTES_BY_KIND = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
} as const;

export function buildMediaPath(
  accountId: string,
  fileName: string,
  now: number | null = Date.now(),
  subfolder?: string
): string {
  const hasExt = /\.[^.]+$/.test(fileName);
  const ext = hasExt ? fileName.split('.').pop()!.toLowerCase() : 'bin';
  const safeBase =
    fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40) || 'file';
  const dir = subfolder
    ? `account-${accountId}/${subfolder}`
    : `account-${accountId}`;
  const stamp = now === null ? '' : `${now}-`;
  return `${dir}/${stamp}${safeBase}.${ext}`;
}

export interface UploadAccountMediaResult {
  publicUrl: string;
  path: string;
}

export async function uploadAccountMedia(
  bucket: string,
  file: File
): Promise<UploadAccountMediaResult> {
  const form = new FormData();
  form.set('bucket', bucket);
  form.set('file', file);

  const res = await fetch('/api/native-storage/upload', {
    method: 'POST',
    body: form,
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || t('upload.failed', { status: res.status }));
  }

  const data = (await res.json()) as {
    file?: { id?: string; url?: string; storageKey?: string };
  };
  const publicUrl = data.file?.url ?? (data.file?.id ? `/api/native-storage/${data.file.id}` : '');
  const path = data.file?.storageKey ?? data.file?.id ?? '';
  if (!publicUrl || !path) {
    throw new Error(t('upload.accountUnresolved'));
  }

  return { publicUrl, path };
}

export async function deleteAccountMedia(
  _bucket: string,
  path: string
): Promise<void> {
  const id = path.split('/').pop() ?? path;
  const res = await fetch(`/api/native-storage/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Delete failed (${res.status})`);
  }
}
