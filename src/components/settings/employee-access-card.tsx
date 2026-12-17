'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  Loader2,
  Plus,
  Search,
  Shield,
  Smartphone,
  UserCog,
  Users,
} from 'lucide-react';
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
  employee_code: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  role: 'owner' | 'admin' | 'manager' | 'employee';
  access_mode: AccessMode;
  permissions: Partial<Record<string, boolean>>;
  assigned_whatsapp_config_ids: string[];
  reporting_manager_id: string | null;
  reporting_manager_name?: string | null;
  team_id: string | null;
  team_name?: string | null;
  is_active: boolean;
  has_login: boolean;
  last_activity_at: string | null;
}

interface TeamRecord {
  id: string;
  name: string;
  description: string | null;
  manager_employee_id: string | null;
  manager_name: string | null;
  is_archived: boolean;
  member_count: number;
  whatsapp_assignments: Array<{
    whatsapp_config_id: string;
    display_name: string | null;
    access_level: 'read_only' | 'reply' | 'manage';
  }>;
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
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [accounts, setAccounts] = useState<WhatsappAccountOption[]>([]);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [modeFilter, setModeFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [managerFilter, setManagerFilter] = useState<string>('all');
  const [waFilter, setWaFilter] = useState<string>('all');

  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<EmployeeRecord | null>(null);

  const [fullName, setFullName] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'manager' | 'employee'>('employee');
  const [accessMode, setAccessMode] = useState<AccessMode>('whatsapp_only');
  const [reportingManagerId, setReportingManagerId] = useState<string>('');
  const [teamId, setTeamId] = useState<string>('');
  const [assignedIds, setAssignedIds] = useState<string[]>([]);
  const [customPerms, setCustomPerms] = useState<Partial<Record<PermissionKey, boolean>>>({});

  const [teamModalOpen, setTeamModalOpen] = useState(false);
  const [teamName, setTeamName] = useState('');
  const [teamManagerId, setTeamManagerId] = useState('');
  const [teamWaIds, setTeamWaIds] = useState<string[]>([]);
  const [savingTeam, setSavingTeam] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [empRes, accRes, teamRes] = await Promise.all([
        fetch('/api/account/employees', { cache: 'no-store' }),
        fetch('/api/whatsapp/accounts', { cache: 'no-store' }),
        fetch('/api/account/teams', { cache: 'no-store' }),
      ]);
      if (empRes.ok) {
        const d = await empRes.json();
        setEmployees(Array.isArray(d.employees) ? d.employees : []);
      }
      if (accRes.ok) {
        const d = await accRes.json();
        setAccounts(Array.isArray(d.accounts) ? d.accounts : []);
      }
      if (teamRes.ok) {
        const d = await teamRes.json();
        setTeams(Array.isArray(d.teams) ? d.teams : []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const managerOptions = useMemo(
    () =>
      employees.filter(
        (e) =>
          e.is_active &&
          (e.role === 'owner' || e.role === 'admin' || e.role === 'manager')
      ),
    [employees]
  );

  const filteredEmployees = useMemo(() => {
    const q = search.trim().toLowerCase();
    return employees.filter((emp) => {
      if (q) {
        const hay = `${emp.full_name} ${emp.email ?? ''} ${emp.phone ?? ''} ${emp.employee_code ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (roleFilter !== 'all' && emp.role !== roleFilter) return false;
      if (modeFilter !== 'all' && emp.access_mode !== modeFilter) return false;
      if (statusFilter === 'active' && !emp.is_active) return false;
      if (statusFilter === 'inactive' && emp.is_active) return false;
      if (managerFilter !== 'all' && emp.reporting_manager_id !== managerFilter) return false;
      if (waFilter !== 'all' && !emp.assigned_whatsapp_config_ids.includes(waFilter)) return false;
      return true;
    });
  }, [employees, search, roleFilter, modeFilter, statusFilter, managerFilter, waFilter]);

  function openNew() {
    setEditing(null);
    setFullName('');
    setEmployeeCode('');
    setPhone('');
    setEmail('');
    setRole('employee');
    setAccessMode('whatsapp_only');
    setReportingManagerId('');
    setTeamId('');
    setAssignedIds([]);
    setCustomPerms({});
    setDialogOpen(true);
  }

  function openEdit(emp: EmployeeRecord) {
    setEditing(emp);
    setFullName(emp.full_name);
    setEmployeeCode(emp.employee_code ?? '');
    setPhone(emp.phone ?? '');
    setEmail(emp.email ?? '');
    setRole(emp.role === 'owner' ? 'admin' : emp.role);
    setAccessMode(emp.access_mode);
    setReportingManagerId(emp.reporting_manager_id ?? '');
    setTeamId(emp.team_id ?? '');
    setAssignedIds(emp.assigned_whatsapp_config_ids ?? []);
    const perms: Partial<Record<PermissionKey, boolean>> = {};
    for (const key of PERMISSION_KEYS) {
      if (typeof emp.permissions?.[key] === 'boolean') {
        perms[key] = emp.permissions[key];
      }
    }
    setCustomPerms(perms);
    setDialogOpen(true);
  }

  async function handleSave() {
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
          employee_code: employeeCode.trim() || null,
          phone: phone.trim() || null,
          email: email.trim() || null,
          role,
          access_mode: accessMode,
          reporting_manager_id: reportingManagerId || null,
          team_id: teamId || null,
          assigned_whatsapp_config_ids: assignedIds,
          permissions: customPerms,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to save employee');
        return;
      }
      toast.success(editing ? 'Employee updated' : 'Employee added');
      setDialogOpen(false);
      void loadData();
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleActive(emp: EmployeeRecord) {
    const verb = emp.is_active ? 'Deactivate' : 'Activate';
    const confirmed = window.confirm(
      `${verb} ${emp.full_name}? ${emp.is_active ? 'This immediately revokes their workspace sessions.' : 'This counts toward your workspace employee quota.'}`
    );
    if (!confirmed) return;

    const res = await fetch(`/api/account/employees/${emp.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !emp.is_active }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(json.error || `Failed to ${verb.toLowerCase()} employee`);
      return;
    }
    toast.success(`Employee ${emp.is_active ? 'deactivated' : 'activated'}`);
    void loadData();
  }

  async function handleCreateTeam(e: React.FormEvent) {
    e.preventDefault();
    if (!teamName.trim()) return;
    setSavingTeam(true);
    try {
      const res = await fetch('/api/account/teams', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: teamName.trim(),
          manager_employee_id: teamManagerId || null,
          whatsapp_assignments: teamWaIds.map((id) => ({
            whatsapp_config_id: id,
            access_level: 'reply',
          })),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to create team');
        return;
      }
      toast.success('Team created');
      setTeamModalOpen(false);
      setTeamName('');
      setTeamManagerId('');
      setTeamWaIds([]);
      void loadData();
    } finally {
      setSavingTeam(false);
    }
  }

  function accountLabel(id: string) {
    const acc = accounts.find((a) => a.id === id);
    return acc?.display_name || acc?.display_phone_number || id.slice(0, 8);
  }

  return (
    <Card className="mt-6">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <Shield className="h-4 w-4 text-primary" />
            Employees, Teams & WhatsApp Access
          </CardTitle>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Configure roles, reporting managers, teams, WhatsApp assignments, and granular permissions.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setTeamModalOpen(true)}>
            <Users className="mr-1.5 h-3.5 w-3.5" />
            New Team
          </Button>
          <Button size="sm" onClick={openNew}>
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            Add Employee
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {teams.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {teams
              .filter((t) => !t.is_archived)
              .map((team) => (
                <Badge key={team.id} variant="outline" className="py-1 text-xs">
                  {team.name} · {team.member_count} members
                  {team.manager_name ? ` · Mgr: ${team.manager_name}` : ''}
                  {team.whatsapp_assignments.length > 0
                    ? ` · ${team.whatsapp_assignments.length} WA`
                    : ''}
                </Badge>
              ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="text-muted-foreground absolute left-2.5 top-2.5 h-3.5 w-3.5" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, email, ID..."
              className="h-8 pl-8 text-xs"
            />
          </div>
          <select
            className="h-8 rounded-md border bg-background px-2 text-xs"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
          >
            <option value="all">All Roles</option>
            <option value="owner">Owner</option>
            <option value="admin">Admin</option>
            <option value="manager">Manager</option>
            <option value="employee">Employee</option>
          </select>
          <select
            className="h-8 rounded-md border bg-background px-2 text-xs"
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value)}
          >
            <option value="all">All Modes</option>
            <option value="whatsapp_only">WhatsApp Only</option>
            <option value="limited_access">Limited Access</option>
            <option value="custom_access">Custom Access</option>
            <option value="full_access">Full Access</option>
          </select>
          <select
            className="h-8 rounded-md border bg-background px-2 text-xs"
            value={managerFilter}
            onChange={(e) => setManagerFilter(e.target.value)}
          >
            <option value="all">All Managers</option>
            {managerOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.full_name}
              </option>
            ))}
          </select>
          <div className="flex gap-1.5">
            <select
              className="h-8 flex-1 rounded-md border bg-background px-2 text-xs"
              value={waFilter}
              onChange={(e) => setWaFilter(e.target.value)}
            >
              <option value="all">All WA</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.display_name || a.display_phone_number || a.id.slice(0, 6)}
                </option>
              ))}
            </select>
            <select
              className="h-8 rounded-md border bg-background px-2 text-xs"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </div>
        </div>

        {loading ? (
          <div className="text-muted-foreground flex items-center gap-2 py-4 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading employees...
          </div>
        ) : filteredEmployees.length === 0 ? (
          <p className="text-muted-foreground py-4 text-sm">No matching employees found.</p>
        ) : (
          <div className="border-border/70 overflow-x-auto rounded-xl border">
            <table className="w-full text-left text-xs">
              <thead className="bg-muted/40 border-b text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Employee</th>
                  <th className="px-4 py-2.5 font-medium">Contact</th>
                  <th className="px-4 py-2.5 font-medium">Role / Mode</th>
                  <th className="px-4 py-2.5 font-medium">Manager / Team</th>
                  <th className="px-4 py-2.5 font-medium">WhatsApp</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {filteredEmployees.map((emp) => (
                  <tr key={emp.id} className="hover:bg-muted/20 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2.5">
                        <div className="bg-primary/10 text-primary flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold uppercase">
                          {emp.full_name.slice(0, 2)}
                        </div>
                        <div>
                          <div className="font-medium">{emp.full_name}</div>
                          {emp.employee_code && (
                            <div className="text-muted-foreground text-[11px]">ID: {emp.employee_code}</div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div>{emp.email || '—'}</div>
                      <div className="text-muted-foreground">{emp.phone || '—'}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary" className="rounded-full capitalize">
                          {emp.role}
                        </Badge>
                        <Badge variant="outline" className="rounded-full">{MODE_LABELS[emp.access_mode]}</Badge>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div>{emp.reporting_manager_name ? `Mgr: ${emp.reporting_manager_name}` : '—'}</div>
                      <div className="text-muted-foreground">{emp.team_name ?? 'No team'}</div>
                    </td>
                    <td className="px-4 py-3">
                      {emp.assigned_whatsapp_config_ids.length === 0 ? (
                        <span className="text-muted-foreground">None</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {emp.assigned_whatsapp_config_ids.map((cid) => (
                            <Badge key={cid} variant="outline" className="rounded-full text-[10px]">
                              <Smartphone className="mr-1 h-2.5 w-2.5" />
                              {accountLabel(cid)}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={emp.is_active ? 'default' : 'destructive'} className="rounded-full">
                        {emp.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {emp.role !== 'owner' && (
                        <div className="flex justify-end gap-1">
                          <Button variant="outline" size="sm" onClick={() => openEdit(emp)}>
                            <UserCog className="mr-1 h-3 w-3" /> Edit
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void handleToggleActive(emp)}
                          >
                            {emp.is_active ? 'Deactivate' : 'Activate'}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] w-full overflow-y-auto p-6 sm:!max-w-3xl">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit Employee Access' : 'Add Employee'}</DialogTitle>
            <DialogDescription>
              Configure workspace role, reporting manager, team, WhatsApp numbers, and permissions.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Full Name</Label>
                <Input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Sales Rep Name" />
              </div>
              <div className="space-y-1.5">
                <Label>Email</Label>
                <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Employee ID</Label>
                <Input value={employeeCode} onChange={(e) => setEmployeeCode(e.target.value)} placeholder="EMP-001" />
              </div>
              <div className="space-y-1.5">
                <Label>Mobile Number</Label>
                <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 98..." />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Role</Label>
                <Select value={role} onValueChange={(v) => setRole(v as 'admin' | 'manager' | 'employee')}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="employee">Employee</SelectItem>
                    <SelectItem value="manager">Manager</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Access Mode</Label>
                <Select value={accessMode} onValueChange={(v) => setAccessMode(v as AccessMode)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="whatsapp_only">WhatsApp Only (No Login)</SelectItem>
                    <SelectItem value="limited_access">Limited Access</SelectItem>
                    <SelectItem value="custom_access">Custom Access</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Reporting Manager</Label>
                <Select
                  value={reportingManagerId || '__none__'}
                  onValueChange={(v) => setReportingManagerId(!v || v === '__none__' ? '' : v)}
                >
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">None</SelectItem>
                    {managerOptions
                      .filter((m) => m.id !== editing?.id)
                      .map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.full_name} ({m.role})
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Team</Label>
                <Select
                  value={teamId || '__none__'}
                  onValueChange={(v) => setTeamId(!v || v === '__none__' ? '' : v)}
                >
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">No team</SelectItem>
                    {teams
                      .filter((t) => !t.is_archived)
                      .map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Assigned WhatsApp Accounts</Label>
              <div className="grid gap-2 sm:grid-cols-2">
                {accounts.map((acc) => {
                  const checked = assignedIds.includes(acc.id);
                  return (
                    <label key={acc.id} className="hover:bg-muted/40 flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-xs transition-colors">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => {
                          setAssignedIds((prev) =>
                            v ? [...prev, acc.id] : prev.filter((x) => x !== acc.id)
                          );
                        }}
                      />
                      <span className="truncate font-medium">{acc.display_name || acc.display_phone_number || acc.id}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            {accessMode === 'custom_access' && (
              <div className="space-y-1.5">
                <Label>Custom Permissions</Label>
                <div className="grid gap-2 sm:grid-cols-2">
                  {PERMISSION_KEYS.filter((k) => k !== 'billing.manage').map((key) => (
                    <label key={key} className="hover:bg-muted/40 flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs transition-colors">
                      <Checkbox
                        checked={Boolean(customPerms[key])}
                        onCheckedChange={(v) =>
                          setCustomPerms((prev) => ({ ...prev, [key]: Boolean(v) }))
                        }
                      />
                      <div>
                        <div className="font-medium">{PERMISSION_LABELS[key].label}</div>
                        <div className="text-muted-foreground">{PERMISSION_LABELS[key].description}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleSave()} disabled={saving}>
              {saving ? 'Saving...' : 'Save Employee'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={teamModalOpen} onOpenChange={setTeamModalOpen}>
        <DialogContent className="w-full sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Create Team</DialogTitle>
            <DialogDescription>
              Group employees under a manager and assign shared WhatsApp numbers.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateTeam} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Team Name</Label>
              <Input value={teamName} onChange={(e) => setTeamName(e.target.value)} placeholder="Enterprise Sales" required />
            </div>
            <div className="space-y-1.5">
              <Label>Team Manager</Label>
              <Select
                value={teamManagerId || '__none__'}
                onValueChange={(v) => setTeamManagerId(!v || v === '__none__' ? '' : v)}
              >
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">Select manager...</SelectItem>
                  {managerOptions.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.full_name} ({m.role})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Team WhatsApp Accounts</Label>
              <div className="space-y-1.5">
                {accounts.map((acc) => (
                  <label key={acc.id} className="hover:bg-muted/40 flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-xs transition-colors">
                    <Checkbox
                      checked={teamWaIds.includes(acc.id)}
                      onCheckedChange={(v) =>
                        setTeamWaIds((prev) =>
                          v ? [...prev, acc.id] : prev.filter((x) => x !== acc.id)
                        )
                      }
                    />
                    <span className="font-medium">{acc.display_name || acc.display_phone_number || acc.id}</span>
                  </label>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setTeamModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingTeam}>
                {savingTeam ? 'Creating...' : 'Create Team'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
