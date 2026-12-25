import { NextResponse } from 'next/server';
import { loadMdDispatchArtifact } from '@/lib/reports/md-dispatch-service';

export async function GET(
  _request: Request,
  context: { params: Promise<{ token: string }> }
) {
  const { token } = await context.params;
  if (!token || !/^[a-f0-9]{48}$/.test(token)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const artifact = await loadMdDispatchArtifact(token);
  if (!artifact) {
    return NextResponse.json({ error: 'Expired or not found' }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(artifact.pdfBytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${artifact.filename}"`,
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}
