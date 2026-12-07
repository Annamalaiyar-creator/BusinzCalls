'use client';

import { useEffect, useState } from 'react';
import { FileSearch, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

interface AuditRow {
  id: string;
  admin_email: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip_address: string | null;
  created_at: string;
}

export default function AdminAuditLogsPage() {
  const [logs, setLogs] = useState<AuditRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/admin/audit-logs', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { logs: [] }))
      .then((d) => setLogs(Array.isArray(d.logs) ? d.logs : []))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <FileSearch className="text-primary h-6 w-6" />
          Platform Audit Logs
        </h1>
        <p className="text-muted-foreground text-sm">
          Immutable log of privileged Super Admin authentication and management actions.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent Events ({logs.length})</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {loading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
            </div>
          ) : (
            <table className="w-full text-left text-sm">
              <thead className="text-muted-foreground border-b text-xs uppercase">
                <tr>
                  <th className="py-2 pr-4">Action</th>
                  <th className="py-2 pr-4">Admin</th>
                  <th className="py-2 pr-4">Target</th>
                  <th className="py-2 pr-4">IP</th>
                  <th className="py-2">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="py-2.5 pr-4">
                      <Badge variant="outline">{l.action}</Badge>
                    </td>
                    <td className="py-2.5 pr-4">{l.admin_email || 'system'}</td>
                    <td className="text-muted-foreground py-2.5 pr-4 text-xs">
                      {l.target_type || '-'} {l.target_id ? `(${l.target_id.slice(0, 8)})` : ''}
                    </td>
                    <td className="text-muted-foreground py-2.5 pr-4 text-xs">
                      {l.ip_address || '-'}
                    </td>
                    <td className="text-muted-foreground py-2.5 text-xs">
                      {new Date(l.created_at).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
