import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  assignImportedContactTags,
  resolveImportTagIds,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags';

export async function POST(request: Request) {
  try {
    const { accountId, userId, role } = await requireRole('agent');
    const body = (await request.json()) as {
      action?: 'resolve' | 'assign';
      tagNames?: string[];
      assignments?: ContactTagAssignment[];
      tagIdEntries?: [string, string][];
    };

    if (body.action === 'resolve') {
      const canCreateTags = role === 'owner' || role === 'admin';
      const { tagIdByKey, skippedNames } = await resolveImportTagIds({
        accountId,
        userId,
        tagNames: body.tagNames ?? [],
        canCreateTags,
      });
      return NextResponse.json({
        tagIdEntries: Array.from(tagIdByKey.entries()),
        skippedNames,
      });
    }

    if (body.action === 'assign') {
      const tagIdByKey = new Map<string, string>(body.tagIdEntries ?? []);
      const assigned = await assignImportedContactTags(
        body.assignments ?? [],
        tagIdByKey
      );
      return NextResponse.json({ assigned });
    }

    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
