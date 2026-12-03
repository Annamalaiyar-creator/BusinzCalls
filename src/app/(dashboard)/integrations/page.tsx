'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Loader2,
  Plus,
  Trash2,
  CheckCircle2,
  XCircle,
  Plug,
} from 'lucide-react';
import { toast } from 'sonner';

interface Integration {
  id: string;
  name: string;
  type: string;
  provider: string;
  status: string;
  base_url: string | null;
  auth_type: string;
  created_at: string;
  last_test_result?: {
    ok: boolean;
    status?: number;
    error?: string;
    responseTime?: number;
  } | null;
}

interface CredentialField {
  key: string;
  label: string;
  secret?: boolean;
}

const CREDENTIAL_FIELDS: Record<string, CredentialField[]> = {
  api_key: [{ key: 'api_key', label: 'API key', secret: true }],
  bearer: [{ key: 'token', label: 'Token', secret: true }],
  basic: [
    { key: 'username', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
  ],
  custom_header: [
    { key: 'header_name', label: 'Header name' },
    { key: 'header_value', label: 'Header value', secret: true },
  ],
};

function credentialsPayload(authType: string, values: Record<string, string>) {
  const v = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, value.trim()])
  );
  if (authType === 'none') return undefined;
  if (authType === 'custom_header') {
    return { headers: { [v.header_name]: v.header_value } };
  }
  return v;
}

export default function IntegrationsPage() {
  const { accountRole } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({
    name: '',
    provider: 'custom',
    base_url: '',
    auth_type: 'none',
  });
  const [credentials, setCredentials] = useState<Record<string, string>>({});

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/integrations');
      const data = await res.json();
      if (res.ok) setIntegrations(data.integrations ?? []);
      else toast.error(data.error ?? 'Failed to load');
    } catch {
      toast.error('Failed to load');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const closeForm = () => {
    setShowForm(false);
    setCredentials({}); // don't keep secrets around
  };

  const create = async () => {
    if (!form.name.trim()) {
      toast.error('Name required');
      return;
    }
    const fields = CREDENTIAL_FIELDS[form.auth_type] ?? [];
    if (fields.some((f) => !credentials[f.key]?.trim())) {
      toast.error('Fill in all credential fields');
      return;
    }
    setCreating(true);
    try {
      const res = await fetch('/api/integrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          credentials: credentialsPayload(form.auth_type, credentials),
        }),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success('Integration created');
        closeForm();
        setForm({
          name: '',
          provider: 'custom',
          base_url: '',
          auth_type: 'none',
        });
        await load();
      } else toast.error(data.error ?? 'Create failed');
    } catch {
      toast.error('Create failed');
    } finally {
      setCreating(false);
    }
  };

  const test = async (id: string) => {
    try {
      const res = await fetch(`/api/integrations/${id}/test`, {
        method: 'POST',
      });
      const data = await res.json();
      if (res.ok && data.ok)
        toast.success(`Connected (${data.responseTime} ms)`);
      else toast.error(data.error ?? 'Connection failed');
      await load();
    } catch {
      toast.error('Test failed');
    }
  };

  const remove = async (id: string) => {
    if (!confirm('Delete this integration?')) return;
    try {
      const res = await fetch(`/api/integrations/${id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success('Deleted');
        await load();
      } else {
        const d = await res.json();
        toast.error(d.error ?? 'Delete failed');
      }
    } catch {
      toast.error('Delete failed');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            Integrations
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            Connect external CRMs, ERPs and business apps.
          </p>
        </div>
        {canEdit && (
          <Button onClick={() => setShowForm((s) => !s)}>
            <Plus className="mr-2 h-4 w-4" /> New Integration
          </Button>
        )}
      </div>

      {showForm && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">New Integration</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Name</Label>
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Zoho CRM"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Provider</Label>
                <Input
                  value={form.provider}
                  onChange={(e) =>
                    setForm({ ...form, provider: e.target.value })
                  }
                  placeholder="zoho, salesforce, custom..."
                />
              </div>
              <div className="space-y-1.5">
                <Label>Base URL</Label>
                <Input
                  value={form.base_url}
                  onChange={(e) =>
                    setForm({ ...form, base_url: e.target.value })
                  }
                  placeholder="https://api.example.com"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Auth type</Label>
                <select
                  value={form.auth_type}
                  onChange={(e) => {
                    setForm({ ...form, auth_type: e.target.value });
                    setCredentials({});
                  }}
                  className="border-border bg-background w-full rounded-md border px-3 py-2 text-sm"
                >
                  <option value="none">None</option>
                  <option value="api_key">API Key</option>
                  <option value="bearer">Bearer Token</option>
                  <option value="basic">Basic Auth</option>
                  <option value="custom_header">Custom Header</option>
                </select>
              </div>
              {(CREDENTIAL_FIELDS[form.auth_type] ?? []).map((field) => (
                <div key={field.key} className="space-y-1.5">
                  <Label htmlFor={`credential-${field.key}`}>
                    {field.label}
                  </Label>
                  <Input
                    id={`credential-${field.key}`}
                    type={field.secret ? 'password' : 'text'}
                    autoComplete={field.secret ? 'new-password' : 'off'}
                    value={credentials[field.key] ?? ''}
                    onChange={(e) =>
                      setCredentials({
                        ...credentials,
                        [field.key]: e.target.value,
                      })
                    }
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={closeForm}>
                Cancel
              </Button>
              <Button onClick={create} disabled={creating}>
                {creating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Create
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {loading ? (
        <div className="text-muted-foreground flex items-center justify-center py-16">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : integrations.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 text-center">
            <Plug className="text-muted-foreground/50 mb-3 h-10 w-10" />
            <p className="text-muted-foreground text-sm">
              No integrations yet. Create one to connect your CRM or ERP.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {integrations.map((i) => (
            <Card key={i.id}>
              <CardContent className="flex items-center justify-between gap-4 p-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-foreground font-medium">{i.name}</p>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs ${i.status === 'connected' ? 'text-status-good bg-green-500/10' : 'bg-muted text-muted-foreground'}`}
                    >
                      {i.status}
                    </span>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {i.provider} · {i.base_url ?? 'no URL'}
                  </p>
                  {i.last_test_result && (
                    <p
                      className={`text-xs ${i.last_test_result.ok ? 'text-status-good' : 'text-status-critical'}`}
                    >
                      {i.last_test_result.ok
                        ? 'Connected'
                        : i.last_test_result.error}{' '}
                      {i.last_test_result.responseTime
                        ? `(${i.last_test_result.responseTime} ms)`
                        : ''}
                    </p>
                  )}
                </div>
                <div className="flex gap-2">
                  {canEdit && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => test(i.id)}
                    >
                      <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" /> Test
                    </Button>
                  )}
                  {canEdit && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => remove(i.id)}
                      className="text-destructive hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
