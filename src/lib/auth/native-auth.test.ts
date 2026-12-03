import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashPassword, verifyPassword } from './password';
import { verifyCsrfOrigin } from './csrf';
import {
  isAllowedMimeType,
  readTenantFile,
  resolveTenantStoragePath,
  writeTenantFile,
} from '../storage/native-storage';

describe('native password hashing', () => {
  it('hashes with scrypt and verifies constant-time', async () => {
    const hash = await hashPassword('StrongPass123!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain('StrongPass123!');
    expect(await verifyPassword('StrongPass123!', hash)).toBe(true);
    expect(await verifyPassword('WrongPass123!', hash)).toBe(false);
  });

  it('rejects passwords under 8 characters', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/8 characters/);
  });
});

describe('CSRF origin verification', () => {
  it('allows matching Origin and Host on POST', () => {
    const req = new Request('https://calls.businz.com/api/native-auth/login', {
      method: 'POST',
      headers: {
        origin: 'https://calls.businz.com',
        host: 'calls.businz.com',
      },
    });
    expect(verifyCsrfOrigin(req)).toBe(true);
  });

  it('rejects mismatched Origin on POST', () => {
    const req = new Request('https://calls.businz.com/api/native-auth/login', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example.com',
        host: 'calls.businz.com',
      },
    });
    expect(verifyCsrfOrigin(req)).toBe(false);
  });
});

describe('native tenant storage', () => {
  const acctA = '11111111-1111-4111-8111-111111111111';
  const acctB = '22222222-2222-4222-8222-222222222222';

  it('rejects path traversal and unsupported MIME types', () => {
    expect(() =>
      resolveTenantStoragePath(acctA, 'chat-media', '../../etc/passwd')
    ).toThrow(/traversal/i);
    expect(() =>
      resolveTenantStoragePath('not-a-uuid', 'chat-media', 'a.png')
    ).toThrow(/Invalid accountId/);
    expect(isAllowedMimeType('image/jpeg')).toBe(true);
    expect(isAllowedMimeType('application/pdf')).toBe(true);
    expect(isAllowedMimeType('audio/ogg')).toBe(true);
    expect(isAllowedMimeType('application/x-msdownload')).toBe(false);
  });

  it('writes and reads tenant-isolated files without cross-tenant access', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-storage-'));
    const prev = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tmpRoot;
    try {
      const written = await writeTenantFile({
        accountId: acctA,
        bucket: 'voice-notes',
        originalName: 'note.ogg',
        mimeType: 'audio/ogg',
        bytes: new TextEncoder().encode('fake-ogg-bytes'),
      });
      const readBack = await readTenantFile({
        accountId: acctA,
        bucket: 'voice-notes',
        storageKey: written.storageKey,
      });
      expect(readBack.toString('utf8')).toBe('fake-ogg-bytes');

      await expect(
        readTenantFile({
          accountId: acctB,
          bucket: 'voice-notes',
          storageKey: written.storageKey,
        })
      ).rejects.toThrow();
    } finally {
      if (prev === undefined) delete process.env.STORAGE_ROOT;
      else process.env.STORAGE_ROOT = prev;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
