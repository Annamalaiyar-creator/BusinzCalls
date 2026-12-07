'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Shield, Smartphone, Trash2, UserCog } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  PERMISSION_KEYS,
  PERMISSION_LABELS,
  type AccessMode,
  type PermissionKey,
} from '@/lib/auth/permissions';

interface EmployeeRecord {
  id: string;
  user_id: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: 'owner' | 'admin' | 'manager' | 'employee';
  access_mode: AccessMode;
  permissions: Partial<Record<string, boolean>>;
  assigned_whatsapp_config_ids: string[];
  is_active: boolean;
  has_login: boolean;
}

interface WhatsappAccountOption {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
}

const MODE_LABELS: Record<AccessMode, string> = {
  whatsapp_only: 'WhatsApp Only (No Login)',
  limited_access: 'Limited Access',
  custom_access: 'Custom Access',
  full_access: 'Full Access',
};

export function EmployeeAccessCard() {
  const [employees, setEmployees] = useState<EmployeeRecord[]>([]);
  const [accounts, setAccounts] = useState<WhatsappAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<EmployeeRecord | null>(null);

  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'manager' | 'employee'>('employee');
  const [accessMode, setAccessMode] = useState<AccessMode>('whatsapp_only');
  const [assignedIds, setAssignedIds] = useState<string[]>([]);
  const [customPerms, setCustomPerms] = useState<Partial<Record<PermissionKey, boolean>>>({});

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [empRes, accRes] = await Promise.all([
        fetch('/api/account/employees', { cache: 'no-store' }),
        fetch('/api/whatsapp/accounts', { cache: 'no-store' }),
      ]);
      if (empRes.ok) {
        const d = await empRes.json();
        setEmployees(Array.isArray(d.employees) ? d.employees : []);
      }
      if (accRes.ok) {
        const d = await accRes.json();
        setAccounts(Array.isArray(d.accounts) ? d.accounts : []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreate = () => {
    setEditing(null);
    setFullName('');
    setPhone('');
    setEmail('');
    setRole('employee');
    setAccessMode('whatsapp_only');
    setAssignedIds([]);
    setCustomPerms({});
    setDialogOpen(true);
  };

  const openEdit = (emp: EmployeeRecord) => {
    setEditing(emp);
    setFullName(emp.full_name);
    setPhone(emp.phone ?? '');
    setEmail(emp.email ?? '');
    setRole(emp.role === 'owner' ? 'admin' : emp.role);
    setAccessMode(emp.access_mode);
    setAssignedIds(emp.assigned_whatsapp_config_ids);
    setCustomPerms((emp.permissions ?? {}) as Partial<Record<PermissionKey, boolean>>);
    setDialogOpen(true);
  };

  const saveEmployee = async () => {
    if (!fullName.trim()) {
      toast.error('Employee name is required');
      return;
    }
    setSaving(true);
    try {
      const url = editing
        ? `/api/account/employees/${editing.id}`
        : '/api/account/employees';
      const method = editing ? 'PATCH' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          full_name: fullName.trim(),
          phone: phone.trim() || null,
          email: email.trim() || null,
          role,
          access_mode: accessMode,
          assigned_whatsapp_config_ids: assignedIds,
          permissions: accessMode === 'custom_access' ? customPerms : {},
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Failed to save employee');
        return;
      }
      toast.success(editing ? 'Employee updated' : 'Employee added');
      setDialogOpen(false);
      await loadData();
    } finally {
      setSaving(false);
    }
  };

  const deleteEmployee = async (id: string) => {
    const res = await fetch(`/api/account/employees/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error || 'Failed to remove employee');
      return;
    }
    toast.success('Employee removed');
    await loadData();
  };

  const toggleNumber = (id: string) => {
    setAssignedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserCog className="h-4 w-4" />
            Employee Access Modes & WhatsApp Assignments
          </CardTitle>
          <p className="text-muted-foreground mt-1 text-xs">
            Configure WhatsApp-only staff (no BusinzCalls login), Limited Access employees, or Custom Access permissions.
          </p>
        </div>
        <Button size="sm" onClick={openCreate}>
          <Plus className="mr-1.5 h-4 w-4" />
          Add Employee
        </Button>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
          </div>
        ) : employees.length === 0 ? (
          <p className="text-muted-foreground text-sm">No workspace employees configured.</p>
        ) : (
          <div className="divide-y">
            {employees.map((emp) => (
              <div
                key={emp.id}
                className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{emp.full_name}</span>
                    <Badge variant="outline" className="capitalize">
                      {emp.role}
                    </Badge>
                    <Badge variant="secondary">
                      {emp.access_mode === 'whatsapp_only' && (
                        <Smartphone className="mr-1 h-3 w-3" />
                      )}
                      {MODE_LABELS[emp.access_mode]}
                    </Badge>
                    {!emp.has_login && (
                      <Badge variant="outline" className="text-xs">
                        No Dashboard Login
                      </Badge>
                    )}
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {emp.assigned_whatsapp_config_ids.length} WhatsApp number(s) assigned
                    {emp.phone ? ` · ${emp.phone}` : ''}
                  </p>
                </div>
                {emp.role !== 'owner' && (
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => openEdit(emp)}>
                      <Shield className="mr-1 h-3.5 w-3.5" />
                      Permissions
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Remove employee"
                      onClick={() => deleteEmployee(emp.id)}
                    >
                      <Trash2 className="h-4 w-4 text-rose-500" />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editing ? `Edit ${editing.full_name}` : 'Add Workspace Employee'}
            </DialogTitle>
            <DialogDescription>
              Manage role, login access mode, assigned WhatsApp accounts, and granular permissions.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Full Name</Label>
                <Input
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. Karthik Sales"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Phone (optional)</Label>
                <Input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+91..."
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Role</Label>
                <Select
                  value={role}
                  onValueChange={(v) => setRole(v as 'admin' | 'manager' | 'employee')}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="employee">Employee</SelectItem>
                    <SelectItem value="manager">Manager</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Access Mode</Label>
                <Select
                  value={accessMode}
                  onValueChange={(v) => setAccessMode(v as AccessMode)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="whatsapp_only">WhatsApp Only (No Login)</SelectItem>
                    <SelectItem value="limited_access">Limited Access</SelectItem>
                    <SelectItem value="custom_access">Custom Access</SelectItem>
                    <SelectItem value="full_access">Full Access</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {accounts.length > 0 && (
              <div className="space-y-2">
                <Label>Assigned WhatsApp Accounts</Label>
                <div className="grid gap-2 rounded-md border p-3">
                  {accounts.map((acc) => (
                    <label
                      key={acc.id}
                      className="flex cursor-pointer items-center gap-2 text-sm"
                    >
                      <Checkbox
                        checked={assignedIds.includes(acc.id)}
                        onCheckedChange={() => toggleNumber(acc.id)}
                      />
                      <span>
                        {acc.display_name || acc.display_phone_number || acc.id}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {accessMode === 'custom_access' && (
              <div className="space-y-2">
                <Label>Granular Permissions</Label>
                <div className="grid max-h-56 gap-2 overflow-y-auto rounded-md border p-3">
                  {PERMISSION_KEYS.filter(
                    (k) =>
                      role === 'admin' ||
                      (k !== 'billing.manage' &&
                        k !== 'credentials.view' &&
                        k !== 'integrations.manage')
                  ).map((key) => {
                    const meta = PERMISSION_LABELS[key];
                    return (
                      <label
                        key={key}
                        className="flex cursor-pointer items-start gap-2 text-xs"
                      >
                        <Checkbox
                          checked={Boolean(customPerms[key])}
                          onCheckedChange={(checked) =>
                            setCustomPerms((prev) => ({
                              ...prev,
                              [key]: checked === true,
                            }))
                          }
                        />
                        <span>
                          <span className="font-medium">{meta.label}</span> —{' '}
                          <span className="text-muted-foreground">
                            {meta.description}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Cancel
            </Button>
            <Button disabled={saving} onClick={saveEmployee}>
              {saving && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Save Employee
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
