import crypto from 'node:crypto';
import QRCode from 'qrcode';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function computeTotpAt(secretBase32: string, counter: number): string {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCodeWithStep(
  secretBase32: string,
  code: string,
  windowSteps = 1,
  nowMs = Date.now()
): { valid: boolean; step: number | null } {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return { valid: false, step: null };

  const currentCounter = Math.floor(nowMs / 1000 / 30);
  const suppliedBuf = Buffer.from(normalized);
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const step = currentCounter + delta;
    const candidate = computeTotpAt(secretBase32, step);
    const candidateBuf = Buffer.from(candidate);
    if (
      suppliedBuf.length === candidateBuf.length &&
      crypto.timingSafeEqual(suppliedBuf, candidateBuf)
    ) {
      return { valid: true, step };
    }
  }
  return { valid: false, step: null };
}

export function verifyTotpCode(
  secretBase32: string,
  code: string,
  windowSteps = 1,
  nowMs = Date.now()
): boolean {
  return verifyTotpCodeWithStep(secretBase32, code, windowSteps, nowMs).valid;
}

export function buildOtpAuthUri(params: {
  email: string;
  secret: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? 'BusinzCalls Admin';
  const label = encodeURIComponent(`${issuer}:${params.email}`);
  return `otpauth://totp/${label}?secret=${params.secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateQrDataUrl(otpauthUri: string): Promise<string> {
  return QRCode.toDataURL(otpauthUri, {
    width: 200,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

export interface StoredRecoveryCode {
  id: string;
  hash: string;
  used_at: string | null;
}

function hashRecoveryCodeWithSalt(normalizedCode: string, salt: string): string {
  return crypto
    .createHash('sha256')
    .update(`${salt}:${normalizedCode}`)
    .digest('hex');
}

export function generateRecoveryCodes(count = 8): {
  plaintextCodes: string[];
  storedHashes: StoredRecoveryCode[];
} {
  const plaintextCodes: string[] = [];
  const storedHashes: StoredRecoveryCode[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
    const salt = crypto.randomBytes(8).toString('hex');
    const hash = `${salt}$${hashRecoveryCodeWithSalt(raw, salt)}`;
    plaintextCodes.push(formatted);
    storedHashes.push({
      id: crypto.randomUUID(),
      hash,
      used_at: null,
    });
  }
  return { plaintextCodes, storedHashes };
}

export function verifyRecoveryCode(
  supplied: string,
  storedHashes: StoredRecoveryCode[]
): number {
  const normalized = supplied.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (normalized.length < 6) return -1;
  for (let i = 0; i < storedHashes.length; i++) {
    const entry = storedHashes[i];
    if (!entry || entry.used_at || typeof entry.hash !== 'string') continue;
    const [salt, expectedHex] = entry.hash.split('$');
    if (!salt || !expectedHex) continue;
    const actualHex = hashRecoveryCodeWithSalt(normalized, salt);
    const a = Buffer.from(actualHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return i;
    }
  }
  return -1;
}
