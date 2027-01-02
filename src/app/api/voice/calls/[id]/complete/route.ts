import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { query } from '@/lib/db/pool';
import { loadAiConfig } from '@/lib/ai/config';
import { streamReply } from '@/lib/ai/stream';
import type { AiConfig } from '@/lib/ai/types';
import { getDecryptedVoiceAiConfig } from '@/lib/voice/whatsapp-calling';

interface TurnInput {
  role: 'ai' | 'caller' | 'agent';
  text: string;
  at?: string;
}

function formatTranscript(turns: TurnInput[]): string {
  return turns
    .map((t) => {
      const label = t.role === 'ai' ? 'AI' : t.role === 'agent' ? 'Agent' : 'Caller';
      return `${label}: ${t.text.trim()}`;
    })
    .filter(Boolean)
    .join('\n');
}

async function generateCallSummary(
  accountId: string,
  transcriptText: string,
  purpose: string | null
): Promise<string> {
  if (!transcriptText.trim()) {
    return purpose ? `Call ended (${purpose}). No speech recorded.` : 'Call ended. No speech recorded.';
  }

  let config: AiConfig | null = null;
  const voiceCfg = await getDecryptedVoiceAiConfig(accountId).catch(() => null);
  if (voiceCfg) {
    config = {
      provider: voiceCfg.provider,
      model: voiceCfg.model,
      baseUrl: voiceCfg.baseUrl ?? null,
      apiKey: voiceCfg.apiKey,
      systemPrompt: 'Summarize phone call transcripts concisely in 2-3 clear bullet points.',
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 0,
      handoffAgentId: null,
      embeddingsApiKey: null,
    };
  } else {
    config = await loadAiConfig(accountId, { requireActive: false }).catch(() => null);
  }

  if (!config) {
    const lines = transcriptText.split('\n').slice(0, 4);
    return lines.join(' | ').slice(0, 400);
  }

  try {
    let summary = '';
    const prompt = [
      'Summarize this WhatsApp voice call concisely in plain English (2-4 bullet points).',
      'Include: caller intent, what the AI/agent answered, and any follow-up action needed.',
      purpose ? `Call purpose: ${purpose}` : '',
      '',
      'Transcript:',
      transcriptText.slice(0, 6000),
    ]
      .filter(Boolean)
      .join('\n');

    for await (const chunk of streamReply({
      config,
      systemPrompt: 'You write crisp business call summaries. No markdown headings.',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
    })) {
      if (chunk.type === 'text' && chunk.text) {
        summary += chunk.text;
      }
    }
    return summary.trim() || transcriptText.slice(0, 300);
  } catch (err) {
    console.warn('[voice/calls/complete] summary generation failed:', err instanceof Error ? err.message : err);
    return transcriptText.split('\n').slice(0, 4).join(' | ').slice(0, 400);
  }
}

// POST /api/voice/calls/[id]/complete
// Saves live AI call transcript + generates summary + posts summary card in Inbox chat.
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('agent', async ({ accountId }) => {
      const body = (await request.json().catch(() => ({}))) as {
        transcript?: TurnInput[];
        durationSeconds?: number;
      };
      const turns = Array.isArray(body.transcript)
        ? body.transcript.filter((t) => t && typeof t.text === 'string' && t.text.trim().length > 0)
        : [];
      const transcriptText = formatTranscript(turns);

      const { rows: existingRows } = await query<{
        id: string;
        conversation_id: string | null;
        message: string | null;
        to_number: string | null;
        duration_seconds: number | null;
      }>(
        `SELECT id, conversation_id, message, to_number, duration_seconds
         FROM public.voice_calls
         WHERE id = $1 AND account_id = $2
         LIMIT 1`,
        [id, accountId]
      );
      const existing = existingRows[0];
      if (!existing) {
        return NextResponse.json({ error: 'Call not found.' }, { status: 404 });
      }

      const summary = await generateCallSummary(accountId, transcriptText, existing.message);
      const duration =
        typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds)
          ? Math.max(0, Math.round(body.durationSeconds))
          : existing.duration_seconds;

      const { rows: updatedRows } = await query<Record<string, unknown>>(
        `UPDATE public.voice_calls
         SET status = 'completed',
             transcript = CASE WHEN $3 <> '' THEN $3 ELSE transcript END,
             summary = $4,
             duration_seconds = COALESCE($5, duration_seconds),
             ended_at = COALESCE(ended_at, now())
         WHERE id = $1 AND account_id = $2
         RETURNING *`,
        [id, accountId, transcriptText, summary, duration]
      );

      // Post summary card into the conversation thread so it's visible even if nobody monitored live.
      if (existing.conversation_id && (summary || transcriptText)) {
        const cardText = [
          `📞 AI Call Summary${duration ? ` (${duration}s)` : ''}`,
          summary,
        ]
          .filter(Boolean)
          .join('\n');
        await query(
          `INSERT INTO public.messages (
             account_id, conversation_id, sender_type, content_type, content_text, status
           ) VALUES ($1, $2, 'agent', 'text', $3, 'delivered')`,
          [accountId, existing.conversation_id, cardText]
        ).catch(() => {});
      }

      return NextResponse.json({
        ok: true,
        call: updatedRows[0] ?? null,
        summary,
        transcript: transcriptText,
      });
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
