import crypto from 'node:crypto';

/**
 * Verify the HMAC-SHA256 signature Meta attaches to webhook POSTs.
 *
 * Meta signs the raw request body with your App Secret and sends the
 * result in the `x-hub-signature-256: sha256=<hex>` header. Without
 * verification, anyone who knows our webhook URL can POST fabricated
 * status updates and drift broadcast counts arbitrarily.
 *
 * Reference:
 *   https://developers.facebook.com/docs/graph-api/webhooks/getting-started#verify-payloads
 *
 * Contract:
 *   `META_APP_SECRET` is **required**. If it's missing we fail closed —
 *   every request is rejected until the operator configures the
 *   secret. A previous version fell open with a warning log, which is
 *   unsafe for a public template: anyone who forgets the env var would
 *   be running a fully spoofable webhook.
 *
 *   It may hold **several** secrets separated by commas (issue #500).
 *   Each Meta App signs with its own secret, so one deployment that
 *   receives webhooks from WABAs living under different Meta Apps needs
 *   to accept any of them. A request is valid when its signature
 *   matches ANY configured secret; each candidate is compared in
 *   constant time. See docs/multi-waba.md.
 */

/**
 * Split `META_APP_SECRET` into its candidate secrets: comma-separated,
 * whitespace trimmed, empties dropped. Exported for tests and for
 * anything else that wants to know how many apps are configured.
 */
export function parseAppSecrets(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function signatureMatches(
  rawBody: string,
  signatureHeader: string,
  secret: string
): boolean {
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  // Bail if lengths differ — timingSafeEqual throws otherwise.
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parseAppSecretsByAppId(
  raw: string | undefined
): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function verifyMetaWebhookSignatureWithDetails(
  rawBody: string,
  signatureHeader: string | null
): {
  valid: boolean;
  matchedAppIds: string[];
  appSecretsConfigured: Record<string, string>;
} {
  const secrets = parseAppSecrets(process.env.META_APP_SECRET);
  const byAppId = parseAppSecretsByAppId(process.env.META_APP_SECRETS_BY_APP_ID);
  const appSecretEntries = Object.entries(byAppId);

  if (secrets.length === 0 && appSecretEntries.length === 0) {
    console.error(
      '[webhook] META_APP_SECRET is not set — rejecting request. ' +
        'Configure the env var (Meta → App Settings → Basic → App Secret) ' +
        'to enable signature verification.'
    );
    return { valid: false, matchedAppIds: [], appSecretsConfigured: byAppId };
  }

  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return { valid: false, matchedAppIds: [], appSecretsConfigured: byAppId };
  }

  let ok = false;
  for (const secret of secrets) {
    if (signatureMatches(rawBody, signatureHeader, secret)) ok = true;
  }

  const matchedAppIds: string[] = [];
  for (const [appId, secret] of appSecretEntries) {
    if (signatureMatches(rawBody, signatureHeader, secret)) {
      ok = true;
      matchedAppIds.push(appId);
    }
  }

  return { valid: ok, matchedAppIds, appSecretsConfigured: byAppId };
}

export function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | null
): boolean {
  return verifyMetaWebhookSignatureWithDetails(rawBody, signatureHeader).valid;
}

export function verifyTokenMatches(stored: string, presented: string): boolean {
  const a = crypto.createHash('sha256').update(stored).digest();
  const b = crypto.createHash('sha256').update(presented).digest();
  return crypto.timingSafeEqual(a, b);
}
