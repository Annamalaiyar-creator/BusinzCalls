import { withServiceTransaction } from '@/lib/db/pool';
import { runServiceQuery } from '@/lib/db/tenant-query';

export interface MetaDataDeletionOutcome {
  confirmationCode: string;
  status: 'completed' | 'failed';
  deauthorizedConnections: number;
  clearedConfigs: number;
  deletedOnboardingSessions: number;
}

/**
 * Executes actual authorized Meta data deletion atomically inside a single
 * PostgreSQL transaction for the verified `metaUserId`:
 * 1. Records the pending deletion request & audit trail.
 * 2. Deauthorizes matching `whatsapp_config` rows (`deauthorize_meta_user_connections`).
 * 3. Clears stored access tokens / Meta user bindings on those rows and removes
 *    matching `whatsapp_onboarding_sessions`, leaving all unrelated workspaces untouched.
 * 4. Updates the deletion request to `'completed'` only on full commit (or `'failed'` on rollback).
 */
export async function processMetaDataDeletionRequest(params: {
  confirmationCode: string;
  metaUserId: string;
}): Promise<MetaDataDeletionOutcome> {
  const metaUserId = params.metaUserId.trim();
  const confirmationCode = params.confirmationCode.trim();

  await runServiceQuery(
    'webhook',
    `SELECT * FROM public.record_meta_data_deletion_request($1, $2, 'pending', $3::jsonb)`,
    [confirmationCode, metaUserId, JSON.stringify({ source: 'meta_signed_request' })]
  );

  try {
    return await withServiceTransaction('webhook', async (client) => {
      const deauthRes = await client.query<{ disabled_count: number }>(
        `SELECT public.deauthorize_meta_user_connections($1) AS disabled_count`,
        [metaUserId]
      );
      const deauthorizedConnections = Number(deauthRes.rows[0]?.disabled_count ?? 0);

      const clearedRes = await client.query<{ id: string }>(
        `UPDATE public.whatsapp_config
         SET access_token = '',
             is_active = false,
             status = 'disconnected',
             connection_state = 'disconnected',
             meta_user_id = $2,
             updated_at = NOW()
         WHERE meta_user_id = $1
         RETURNING id`,
        [metaUserId, `deleted:${confirmationCode}`]
      );
      const clearedConfigs = clearedRes.rowCount ?? 0;
      const clearedIds = clearedRes.rows.map((r) => r.id);

      const sessRes = clearedIds.length > 0
        ? await client.query(
            `DELETE FROM public.whatsapp_onboarding_sessions WHERE whatsapp_config_id = ANY($1::uuid[])`,
            [clearedIds]
          )
        : { rowCount: 0 };
      const deletedOnboardingSessions = sessRes.rowCount ?? 0;

      await client.query(
        `SELECT * FROM public.record_meta_data_deletion_request($1, $2, 'completed', $3::jsonb)`,
        [
          confirmationCode,
          metaUserId,
          JSON.stringify({
            source: 'meta_signed_request',
            deauthorizedConnections,
            clearedConfigs,
            deletedOnboardingSessions,
            tenantDataRetention: 'Workspace CRM conversations/messages retained under tenant ownership per Privacy Policy',
            processedAt: new Date().toISOString(),
          }),
        ]
      );

      return {
        confirmationCode,
        status: 'completed',
        deauthorizedConnections,
        clearedConfigs,
        deletedOnboardingSessions,
      };
    });
  } catch (err) {
    await runServiceQuery(
      'webhook',
      `SELECT * FROM public.record_meta_data_deletion_request($1, $2, 'failed', $3::jsonb)`,
      [
        confirmationCode,
        metaUserId,
        JSON.stringify({
          source: 'meta_signed_request',
          error: err instanceof Error ? err.message : 'deletion_error',
        }),
      ]
    ).catch(() => {});
    throw err;
  }
}
