import { query } from '@/lib/db/pool';
import { runWithTenantScopeSafe } from '@/lib/db/tenant-query';
import type { MessageTemplate, Tag } from '@/types';

export async function fetchAccountTemplates(
  accountId: string
): Promise<MessageTemplate[]> {
  return runWithTenantScopeSafe({ accountId }, async () => {
    const { rows } = await query<MessageTemplate>(
      `SELECT * FROM public.message_templates
       WHERE account_id = $1
       ORDER BY created_at DESC, id ASC`,
      [accountId]
    );
    return rows;
  });
}

export async function fetchAccountTags(accountId: string): Promise<Tag[]> {
  return runWithTenantScopeSafe({ accountId }, async () => {
    const { rows } = await query<Tag>(
      `SELECT * FROM public.tags
       WHERE account_id = $1
       ORDER BY created_at ASC, id ASC`,
      [accountId]
    );
    return rows;
  });
}
