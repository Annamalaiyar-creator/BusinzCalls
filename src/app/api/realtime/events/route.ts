import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { withTenantTransaction } from '@/lib/db/pool';
import {
  getActiveNativeSession,
  SESSION_COOKIE_NAME,
} from '@/lib/auth/session';
import { getRealtimeBroker, type NativeRealtimeEvent } from '@/lib/realtime/broker';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEARTBEAT_MS = 15_000;
const DURABLE_REPLAY_LIMIT = 200;

export async function GET(request: Request) {
  const cookieStore = await cookies();
  const rawCookie = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = await getActiveNativeSession(rawCookie);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const lastEventHeader = request.headers.get('last-event-id');
  const sinceParam = url.searchParams.get('since');
  const rawSince = lastEventHeader ?? sinceParam;
  const sinceSeq = rawSince !== null && rawSince !== '' ? Number(rawSince) : undefined;

  let currentRole = session.role;
  let allowedWaIds: Set<string> | null = null;
  const refreshAllowedWaIds = async () => {
    if (currentRole !== 'agent') {
      allowedWaIds = null;
      return;
    }
    try {
      const { rows: assignRows } = await withTenantTransaction(
        { accountId: session.accountId, userId: session.userId },
        (client) =>
          client.query<{ whatsapp_config_id: string }>(
            `SELECT whatsapp_config_id
             FROM public.whatsapp_account_assignments
             WHERE account_id = $1 AND user_id = $2`,
            [session.accountId, session.userId]
          )
      );
      allowedWaIds = new Set(assignRows.map((r) => r.whatsapp_config_id));
    } catch {
      allowedWaIds = new Set();
    }
  };
  await refreshAllowedWaIds();

  const isEventAllowedForUser = (evt: NativeRealtimeEvent): boolean => {
    if (evt.table === 'whatsapp_account_assignments') {
      const targetUserId =
        (evt.new?.user_id as string | undefined) ??
        (evt.old?.user_id as string | undefined);
      if (targetUserId === session.userId) {
        void refreshAllowedWaIds();
      }
      return currentRole !== 'agent';
    }
    if (!allowedWaIds) return true;
    if (evt.table === 'whatsapp_config') {
      const cfgId =
        (evt.new?.id as string | undefined) ??
        (evt.old?.id as string | undefined) ??
        null;
      return cfgId ? allowedWaIds.has(cfgId) : false;
    }
    const waId =
      (evt.new?.whatsapp_config_id as string | undefined) ??
      (evt.old?.whatsapp_config_id as string | undefined) ??
      null;
    if (!waId) return true;
    return allowedWaIds.has(waId);
  };

  // Durable replay from PostgreSQL when sinceSeq is provided (survives PM2 restarts & buffer overflow).
  let durableEvents: NativeRealtimeEvent[] = [];
  let resyncRequired = false;
  if (typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) && sinceSeq > 0) {
    try {
      await withTenantTransaction(
        { accountId: session.accountId, userId: session.userId },
        async (client) => {
          const minRes = await client.query<{ min_seq: string | null }>(
            `SELECT MIN(seq)::text AS min_seq
             FROM public.realtime_events
             WHERE account_id = $1`,
            [session.accountId]
          );
          const minSeq = minRes.rows[0]?.min_seq ? Number(minRes.rows[0].min_seq) : null;
          if (minSeq !== null && sinceSeq + 1 < minSeq) {
            resyncRequired = true;
          } else {
            const replayRes = await client.query<{ payload: NativeRealtimeEvent }>(
              `SELECT payload
               FROM public.realtime_events
               WHERE account_id = $1 AND seq > $2
               ORDER BY seq ASC
               LIMIT $3`,
              [session.accountId, sinceSeq, DURABLE_REPLAY_LIMIT + 1]
            );
            if (replayRes.rows.length > DURABLE_REPLAY_LIMIT) {
              resyncRequired = true;
            } else {
              durableEvents = replayRes.rows.map((r) => r.payload);
            }
          }
        }
      );
    } catch {
      // Fallback to in-memory buffer / resync signal if table isn't present yet
    }
  }

  const encoder = new TextEncoder();
  const broker = getRealtimeBroker();
  let cleanup: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const sendRaw = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
          cleanup?.();
        }
      };

      const sub = broker.subscribe(
        session.accountId,
        (event: NativeRealtimeEvent) => {
          if (!isEventAllowedForUser(event)) return;
          sendRaw(`id: ${event.seq}\nevent: db_change\ndata: ${JSON.stringify(event)}\n\n`);
        },
        durableEvents.length === 0 && !resyncRequired && Number.isFinite(sinceSeq)
          ? sinceSeq
          : undefined
      );

      if (!sub.ok) {
        sendRaw(`event: error\ndata: ${JSON.stringify({ error: sub.reason })}\n\n`);
        closed = true;
        controller.close();
        return;
      }

      sendRaw(`retry: 3000\nevent: connected\ndata: ${JSON.stringify({ accountId: session.accountId })}\n\n`);

      if (resyncRequired) {
        sendRaw(`event: resync_required\ndata: ${JSON.stringify({ reason: 'gap_exceeded' })}\n\n`);
      } else {
        for (const evt of durableEvents) {
          if (!isEventAllowedForUser(evt)) continue;
          sendRaw(`id: ${evt.seq}\nevent: db_change\ndata: ${JSON.stringify(evt)}\n\n`);
        }
      }

      heartbeat = setInterval(async () => {
        if (closed) return;
        try {
          const active = await getActiveNativeSession(rawCookie);
          if (!active || active.accountId !== session.accountId) {
            sendRaw(`event: auth_revoked\ndata: ${JSON.stringify({ reason: 'session_invalid' })}\n\n`);
            closed = true;
            cleanup?.();
            try {
              controller.close();
            } catch {}
            return;
          }
          currentRole = active.role;
          await refreshAllowedWaIds();
        } catch {
          // transient DB check error; keep heartbeat alive
        }
        sendRaw(': heartbeat\n\n');
      }, HEARTBEAT_MS);

      cleanup = () => {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        sub.unsubscribe();
      };

      request.signal.addEventListener('abort', () => {
        closed = true;
        cleanup?.();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      closed = true;
      cleanup?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
