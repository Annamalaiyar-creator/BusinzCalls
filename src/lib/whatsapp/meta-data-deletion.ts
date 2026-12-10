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
 * Executes actual authorized Meta data deletion atomically inside PostgreSQL
 * via the narrowly scoped `businzcalls_webhook`-only `execute_meta_data_deletion`
 * SECURITY DEFINER function for the verified `metaUserId`.
 */
export async function processMetaDataDeletionRequest(params: {
  confirmationCode: string;
  metaUserId: string;
}): Promise<MetaDataDeletionOutcome> {
  const metaUserId = params.metaUserId.trim();
  const confirmationCode = params.confirmationCode.trim();

  try {
    const res = await runServiceQuery<{
      confirmation_code: string;
      status: string;
      deauthorized_connections: number;
      cleared_configs: number;
      deleted_onboarding_sessions: number;
    }>(
      'webhook',
      `SELECT confirmation_code, status, deauthorized_connections, cleared_configs, deleted_onboarding_sessions
       FROM public.execute_meta_data_deletion($1, $2)`,
      [confirmationCode, metaUserId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('Meta data deletion did not return a result.');
    }
    return {
      confirmationCode: row.confirmation_code,
      status: row.status === 'completed' ? 'completed' : 'failed',
      deauthorizedConnections: Number(row.deauthorized_connections ?? 0),
      clearedConfigs: Number(row.cleared_configs ?? 0),
      deletedOnboardingSessions: Number(row.deleted_onboarding_sessions ?? 0),
    };
  } catch (err) {
    const pgCode = (err as { code?: string })?.code;
    const isStrictMode =
      process.env.REQUIRE_SEPARATE_DB_ROLES === 'true' ||
      process.env.NODE_ENV === 'production';

    if (pgCode === '42883' && !isStrictMode) {
      // Legacy pre-0033 schema compatibility path (non-strict test environments only)
      await runServiceQuery(
        'webhook',
        `SELECT * FROM public.record_meta_data_deletion_request($1, $2, 'pending', $3::jsonb)`,
        [confirmationCode, metaUserId, JSON.stringify({ source: 'meta_signed_request' })]
      );
      return await withServiceTransaction('webhook', async (client) => {
        const deauthRes = await client.query<{ disabled_count: number }>(
          `SELECT public.deauthorize_meta_user_connections($1) AS disabled_count`,
          [metaUserId]
        );
        const deauthorizedConnections = Number(deauthRes.rows[0]?.disabled_count ?? 0);
        const clearedRes = await client.query<{ id: string }>(
          `UPDATE public.whatsapp_config
           SET access_token = '', is_active = false, status = 'disconnected',
               connection_state = 'disconnected', meta_user_id = $2, updated_at = NOW()
           WHERE meta_user_id = $1 RETURNING id`,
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
            JSON.stringify({ source: 'meta_signed_request', deauthorizedConnections, clearedConfigs, deletedOnboardingSessions }),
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
    }
    if (pgCode !== '42501') {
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
    }
    throw err;
  }
}
