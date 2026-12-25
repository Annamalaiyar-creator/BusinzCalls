import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { researchAndDraftProspect } from '@/lib/outreach/service';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    const { id } = await context.params;
    return await withRole('admin', async ({ accountId }) => {
      try {
        const prospect = await researchAndDraftProspect(accountId, id);
        return NextResponse.json({ prospect });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Research failed';
        return NextResponse.json({ error: msg }, { status: 400 });
      }
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
