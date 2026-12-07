'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Briefcase, ExternalLink, Loader2, Phone, Search } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { buttonVariants } from '@/components/ui/button';

interface MyLead {
  id: string;
  conversation_id: string;
  crm_lead_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  company_name: string | null;
  enquiry_summary: string | null;
  sync_status: string;
  whatsapp_name: string | null;
  updated_at: string;
}

export default function MyLeadsPage() {
  const [leads, setLeads] = useState<MyLead[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/leads/my', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : { leads: [] }))
      .then((data) => {
        if (active) setLeads(Array.isArray(data.leads) ? data.leads : []);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const filtered = leads.filter((l) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      (l.customer_name ?? '').toLowerCase().includes(q) ||
      (l.customer_phone ?? '').toLowerCase().includes(q) ||
      (l.enquiry_summary ?? '').toLowerCase().includes(q) ||
      (l.crm_lead_id ?? '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Briefcase className="text-primary h-6 w-6" />
            My Leads
          </h1>
          <p className="text-muted-foreground text-sm">
            Customer enquiries and CRM leads from your assigned WhatsApp accounts.
          </p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="text-muted-foreground absolute top-2.5 left-3 h-4 w-4" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, phone, lead..."
            className="pl-9"
          />
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Assigned Leads ({filtered.length})</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <p className="text-muted-foreground py-8 text-center text-sm">
              No assigned leads found yet.
            </p>
          ) : (
            <div className="divide-y">
              {filtered.map((lead) => (
                <div
                  key={lead.id}
                  className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">
                        {lead.customer_name || lead.customer_phone || 'Customer'}
                      </span>
                      {lead.crm_lead_id && (
                        <Badge variant="outline">CRM #{lead.crm_lead_id}</Badge>
                      )}
                      <Badge variant="secondary">{lead.sync_status}</Badge>
                    </div>
                    <div className="text-muted-foreground flex flex-wrap items-center gap-3 text-xs">
                      {lead.customer_phone && (
                        <span className="flex items-center gap-1">
                          <Phone className="h-3 w-3" />
                          {lead.customer_phone}
                        </span>
                      )}
                      {lead.whatsapp_name && <span>Account: {lead.whatsapp_name}</span>}
                    </div>
                    {lead.enquiry_summary && (
                      <p className="text-muted-foreground line-clamp-2 text-sm">
                        {lead.enquiry_summary}
                      </p>
                    )}
                  </div>
                  <Link
                    href={`/inbox?conversationId=${lead.conversation_id}`}
                    className={buttonVariants({ size: 'sm', variant: 'outline', className: 'shrink-0' })}
                  >
                    Open Chat
                    <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
                  </Link>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
