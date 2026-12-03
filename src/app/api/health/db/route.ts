import { NextResponse } from 'next/server';
import { checkDbHealth } from '@/lib/db';

export async function GET() {
  const health = await checkDbHealth();
  if (!health.ok) {
    return NextResponse.json(
      { ok: false, db: 'postgresql', latencyMs: health.latencyMs },
      { status: 503 }
    );
  }
  return NextResponse.json({
    ok: true,
    db: 'postgresql',
    latencyMs: health.latencyMs,
  });
}
