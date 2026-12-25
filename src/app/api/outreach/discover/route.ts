import { NextResponse } from 'next/server';
import { withRole, toErrorResponse } from '@/lib/auth/account';
import { verifyCsrfOrigin } from '@/lib/auth/csrf';
import { discoverBusinesses } from '@/lib/outreach/service';

export async function POST(request: Request) {
  try {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    return await withRole('admin', async ({ accountId }) => {
      const body = (await request.json().catch(() => null)) as {
        query?: string;
        location?: string;
        maxResults?: number;
      } | null;
      const query = body?.query?.trim() ?? '';
      const location = body?.location?.trim() ?? '';
      if (!query) {
        return NextResponse.json({ error: 'Target industry or keyword is required' }, { status: 400 });
      }
      const result = await discoverBusinesses(accountId, {
        query,
        location,
        maxResults: typeof body?.maxResults === 'number' ? body.maxResults : 10,
      });
      return NextResponse.json(result);
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
