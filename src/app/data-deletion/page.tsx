import type { Metadata } from 'next';
import { query } from '@/lib/db/pool';

export const metadata: Metadata = {
  title: 'Data Deletion — BusinzCalls',
};

export const dynamic = 'force-dynamic';

export default async function DataDeletionPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  const { code } = await searchParams;
  const trimmedCode = typeof code === 'string' ? code.trim() : '';

  let record: {
    confirmation_code: string;
    status: string;
    created_at: string;
    completed_at: string | null;
  } | null = null;

  if (trimmedCode) {
    try {
      const { rows } = await query<{
        confirmation_code: string;
        status: string;
        created_at: string;
        completed_at: string | null;
      }>(
        `SELECT confirmation_code, status, created_at::text, completed_at::text
         FROM public.meta_data_deletion_requests
         WHERE confirmation_code = $1
         LIMIT 1`,
        [trimmedCode]
      );
      record = rows[0] ?? null;
    } catch {
      record = null;
    }
  }

  return (
    <main className="mx-auto max-w-2xl space-y-6 px-6 py-12 text-sm leading-relaxed">
      <h1 className="text-2xl font-semibold">BusinzCalls Data Deletion</h1>

      {trimmedCode ? (
        <section className="border-border bg-card space-y-2 rounded-lg border p-4">
          <h2 className="font-medium">Deletion Request Status</h2>
          {record ? (
            <div className="space-y-1 text-xs">
              <p>
                <strong>Confirmation Code:</strong> {record.confirmation_code}
              </p>
              <p>
                <strong>Status:</strong> {record.status}
              </p>
              <p>
                <strong>Requested At:</strong> {record.created_at}
              </p>
              {record.completed_at && (
                <p>
                  <strong>Completed At:</strong> {record.completed_at}
                </p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">
              No deletion request found for confirmation code <code>{trimmedCode}</code>.
            </p>
          )}
        </section>
      ) : null}

      <section className="space-y-2">
        <h2 className="text-lg font-medium">How to Delete Your WhatsApp Data</h2>
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>
            Open <strong>Settings → WhatsApp</strong> in BusinzCalls and click{' '}
            <strong>Disconnect</strong> on the connected number to revoke BusinzCalls access
            immediately without deregistering your mobile WhatsApp Business App.
          </li>
          <li>
            To remove BusinzCalls app permissions from your Facebook Business Manager, go to
            Facebook Settings → Business Integrations and remove <strong>BusinzCalls</strong>.
          </li>
          <li>
            Meta automatically notifies BusinzCalls via our signed Data Deletion Callback (
            <code>/api/meta/data-deletion</code>) and provides a confirmation code you can check
            on this page.
          </li>
        </ol>
      </section>
    </main>
  );
}
