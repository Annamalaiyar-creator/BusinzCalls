import { NextResponse } from 'next/server';
import { getActiveNativeSession } from '@/lib/auth/session';
import { getRealtimeBroker, type NativeRealtimeEvent } from '@/lib/realtime/broker';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEARTBEAT_MS = 15_000;

export async function GET(request: Request) {
  const session = await getActiveNativeSession();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const lastEventHeader = request.headers.get('last-event-id');
  const sinceParam = url.searchParams.get('since');
  const rawSince = lastEventHeader ?? sinceParam;
  const sinceSeq = rawSince !== null && rawSince !== '' ? Number(rawSince) : undefined;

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
          sendRaw(`id: ${event.seq}\nevent: db_change\ndata: ${JSON.stringify(event)}\n\n`);
        },
        Number.isFinite(sinceSeq) ? sinceSeq : undefined
      );

      if (!sub.ok) {
        sendRaw(`event: error\ndata: ${JSON.stringify({ error: sub.reason })}\n\n`);
        closed = true;
        controller.close();
        return;
      }

      sendRaw(`retry: 3000\nevent: connected\ndata: ${JSON.stringify({ accountId: session.accountId })}\n\n`);

      heartbeat = setInterval(() => {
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
