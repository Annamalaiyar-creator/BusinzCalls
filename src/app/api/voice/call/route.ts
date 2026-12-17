import { NextResponse } from 'next/server';
import { toErrorResponse, withRole } from '@/lib/auth/account';
import { assertCompanyOutboundAllowed } from '@/lib/entitlements/service';
import { assertFeatureEnabled } from '@/lib/entitlements/quotas';
import { query } from '@/lib/db/pool';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  isValidVoice,
  makeOutboundCall,
  twilioConfigured,
} from '@/lib/voice/twilio';
import { isValidE164, normalizePhone } from '@/lib/whatsapp/phone-utils';

const MAX_MESSAGE_LENGTH = 1000;

// POST /api/voice/call — place an automated outbound call that speaks a
// TTS message. Requires the 'agent' role. Twilio credentials must be
// configured via env vars; otherwise returns 503.
export async function POST(request: Request) {
  try {
    return await withRole('agent', async ({ accountId, userId }) => {
    await assertCompanyOutboundAllowed(accountId, 'voice_calling');
    await assertFeatureEnabled(accountId, 'voice_calling');

    const limit = checkRateLimit(`voice-call:${userId}`, RATE_LIMITS.voiceCall);
    if (!limit.success) return rateLimitResponse(limit);

    if (!twilioConfigured()) {
      return NextResponse.json(
        { error: 'Voice calling is not configured (missing Twilio env vars).' },
        { status: 503 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const message =
      typeof body?.message === 'string' ? body.message.trim() : '';
    const voice = typeof body?.voice === 'string' ? body.voice : undefined;
    const contactId =
      typeof body?.contact_id === 'string' ? body.contact_id : '';

    if (!contactId || !message) {
      return NextResponse.json(
        { error: 'Both "contact_id" and "message" are required.' },
        { status: 400 }
      );
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      return NextResponse.json(
        { error: `"message" is limited to ${MAX_MESSAGE_LENGTH} characters.` },
        { status: 400 }
      );
    }
    if (voice && !isValidVoice(voice)) {
      return NextResponse.json({ error: 'Invalid "voice".' }, { status: 400 });
    }

    const { rows: contactRows } = await query<{ id: string; phone: string }>(
      `SELECT id, phone FROM public.contacts WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [contactId, accountId]
    );
    const contact = contactRows[0];
    if (!contact) {
      return NextResponse.json(
        { error: 'Contact not found.' },
        { status: 404 }
      );
    }
    const digits = normalizePhone(contact.phone);
    if (!isValidE164(digits)) {
      return NextResponse.json(
        { error: 'The contact has no valid international phone number.' },
        { status: 400 }
      );
    }
    const to = `+${digits}`;

    // Checked last so rejected requests don't use up the account's budget.
    const accountLimit = checkRateLimit(
      `voice-call-account:${accountId}`,
      RATE_LIMITS.voiceCallAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const result = await makeOutboundCall({ to, message, voice });

    try {
      await query(
        `INSERT INTO public.voice_calls (
           account_id, initiated_by, contact_id, to_number, message, provider_call_sid, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [accountId, userId, contact.id, to, message, result.sid, result.status]
      );
    } catch (logError) {
      console.error('[voice/call] failed to log call:', logError);
    }

    return NextResponse.json({ success: true, ...result });
    });
  } catch (error) {
    console.error('Error in voice call POST:', error);
    return toErrorResponse(error);
  }
}
