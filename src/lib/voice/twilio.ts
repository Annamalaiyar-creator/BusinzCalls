// Minimal Twilio Voice helper for outbound automated calls.
//
// Uses Twilio's REST API to place a call and play a TTS message via
// inline TwiML. Credentials come from env vars so a fork can plug in
// its own Twilio account without code changes.
//
// Required env vars:
//   TWILIO_ACCOUNT_SID
//   TWILIO_AUTH_TOKEN
//   TWILIO_FROM_NUMBER   (E.164, e.g. +14155551234)

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

const VOICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidVoice(voice: string): boolean {
  return VOICE_PATTERN.test(voice);
}

export interface TwilioCallResult {
  sid: string;
  status: string;
}

export function twilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_FROM_NUMBER
  );
}

export async function makeOutboundCall(params: {
  to: string;
  message: string;
  voice?: string;
}): Promise<TwilioCallResult> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;

  if (!sid || !token || !from) {
    throw new Error('Twilio is not configured (missing env vars)');
  }

  const to = params.to.trim();
  if (!to) throw new Error('Destination number is required');
  const message = params.message.trim();
  if (!message) throw new Error('Message is required');

  // `voice` lands inside TwiML markup, so only accept plain voice names
  // ("alice", "Polly.Joanna-Neural", "Google.en-US-Wavenet-A").
  const voice = params.voice || 'alice';
  if (!isValidVoice(voice)) throw new Error('Invalid voice');
  const twiml = `<Response><Say voice="${voice}">${escapeXml(message)}</Say></Response>`;

  const body = new URLSearchParams({
    To: to,
    From: from,
    Twiml: twiml,
  });

  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const res = await fetch(`${TWILIO_API_BASE}/Accounts/${sid}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Twilio call failed (${res.status}): ${text}`);
  }

  const data = (await res.json()) as { sid: string; status: string };
  return { sid: data.sid, status: data.status };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
