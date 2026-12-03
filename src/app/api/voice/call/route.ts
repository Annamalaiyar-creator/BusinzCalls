import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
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
    const { supabase, accountId, userId } = await requireRole('agent');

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

    // Only numbers already saved as a contact in this account can be called.
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id, phone')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError) throw contactError;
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

    // Best-effort log. RLS scopes to the caller's account.
    const { error: logError } = await supabase.from('voice_calls').insert({
      account_id: accountId,
      initiated_by: userId,
      contact_id: contact.id,
      to_number: to,
      message,
      provider_call_sid: result.sid,
      status: result.status,
    });
    if (logError) console.error('[voice/call] failed to log call:', logError);

    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error('Error in voice call POST:', error);
    return toErrorResponse(error);
  }
}
