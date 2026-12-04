export const DEFAULT_APPROVED_TEST_NUMBERS = ['+917092996057'] as const;

/**
 * Normalize a phone number string to strict E.164 format (`+<digits>`).
 * Returns null if the input cannot be normalized to a valid 8..15-digit E.164 number.
 */
export function normalizeToE164(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  } else if (!cleaned.startsWith('+')) {
    cleaned = `+${cleaned}`;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function normalizeTestNumbersList(input: unknown): {
  numbers: string[];
  invalid: string[];
} {
  if (!Array.isArray(input)) {
    return { numbers: [], invalid: [] };
  }
  const seen = new Set<string>();
  const numbers: string[] = [];
  const invalid: string[] = [];

  for (const item of input) {
    if (typeof item !== 'string') {
      invalid.push(String(item));
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    const normalized = normalizeToE164(trimmed);
    if (!normalized) {
      invalid.push(trimmed);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      numbers.push(normalized);
    }
  }

  return { numbers, invalid };
}

export function isApprovedTestNumber(
  contactPhone: string | null | undefined,
  approvedNumbers: readonly string[]
): boolean {
  const normalizedContact = normalizeToE164(contactPhone);
  if (!normalizedContact) return false;
  for (const candidate of approvedNumbers) {
    if (normalizeToE164(candidate) === normalizedContact) {
      return true;
    }
  }
  return false;
}
