'use client';

import { useEffect, useState } from 'react';
import { Building2, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

interface CompanyRow {
  id: string;
  name: string;
  default_currency: string;
  status: string;
  trial_ends_at: string | null;
  created_at: string;
  user_count: number;
  connected_whatsapp_count: number;
}

export default function AdminCompaniesPage() {
  const [companies, setCompanies] = useState<CompanyRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/admin/companies', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { companies: [] }))
      .then((d) => setCompanies(Array.isArray(d.companies) ? d.companies : []))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <Building2 className="text-primary h-6 w-6" />
          Companies
        </h1>
        <p className="text-muted-foreground text-sm">
          Workspace metadata only. Customer conversations, messages, and credentials remain strictly tenant-isolated.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Registered Workspaces ({companies.length})
          </CardTitle>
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
                  <th className="py-2 pr-4">Company</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Users</th>
                  <th className="py-2 pr-4">Connected WhatsApp</th>
                  <th className="py-2 pr-4">Currency</th>
                  <th className="py-2">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {companies.map((c) => (
                  <tr key={c.id}>
                    <td className="py-2.5 pr-4 font-medium">{c.name}</td>
                    <td className="py-2.5 pr-4">
                      <Badge variant="outline" className="capitalize">
                        {c.status}
                      </Badge>
                    </td>
                    <td className="py-2.5 pr-4">{c.user_count}</td>
                    <td className="py-2.5 pr-4">{c.connected_whatsapp_count}</td>
                    <td className="py-2.5 pr-4">{c.default_currency}</td>
                    <td className="text-muted-foreground py-2.5 text-xs">
                      {new Date(c.created_at).toLocaleDateString()}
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
