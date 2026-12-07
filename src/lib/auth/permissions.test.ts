import { describe, expect, it } from 'vitest';
import {
  getRestrictedEmployeeSections,
  isRestrictedEmployeeView,
  resolveEffectivePermissions,
} from './permissions';

describe('Employee Access Modes & Role-Based Permissions', () => {
  it('grants Owner full permissions within their workspace', () => {
    const perms = resolveEffectivePermissions({
      role: 'owner',
      accessMode: 'full_access',
    });
    expect(perms['credentials.view']).toBe(true);
    expect(perms['billing.manage']).toBe(true);
    expect(perms['integrations.manage']).toBe(true);
    expect(perms['members.manage']).toBe(true);
    expect(perms['monitoring.view']).toBe(true);
    expect(perms['ai.manage_global']).toBe(true);
    expect(isRestrictedEmployeeView({ role: 'owner', accessMode: 'full_access' })).toBe(false);
  });

  it('denies all dashboard permissions for WhatsApp Only employees (no login)', () => {
    const perms = resolveEffectivePermissions({
      role: 'employee',
      accessMode: 'whatsapp_only',
    });
    expect(Object.values(perms).every((v) => v === false)).toBe(true);
  });

  it('restricts Limited Access employees to My Inbox, My Leads, My AI, and Profile', () => {
    const perms = resolveEffectivePermissions({
      role: 'employee',
      accessMode: 'limited_access',
    });
    expect(perms['inbox.view_assigned']).toBe(true);
    expect(perms['inbox.reply']).toBe(true);
    expect(perms['inbox.takeover']).toBe(true);
    expect(perms['ai.view_drafts']).toBe(true);
    expect(perms['ai.edit_send_drafts']).toBe(true);
    expect(perms['leads.view_assigned']).toBe(true);

    // Restricted sensitive/admin permissions
    expect(perms['credentials.view']).toBe(false);
    expect(perms['billing.manage']).toBe(false);
    expect(perms['integrations.manage']).toBe(false);
    expect(perms['ai.manage_global']).toBe(false);
    expect(perms['inbox.view_all']).toBe(false);
    expect(perms['leads.manage_all']).toBe(false);
    expect(perms['members.manage']).toBe(false);
    expect(perms['monitoring.view']).toBe(false);

    expect(
      isRestrictedEmployeeView({ role: 'employee', accessMode: 'limited_access' })
    ).toBe(true);
    expect(getRestrictedEmployeeSections(perms)).toEqual([
      'my_inbox',
      'my_leads',
      'my_ai',
      'profile',
    ]);
  });

  it('allows Custom Access employee overrides without escalating to billing/credentials/integrations', () => {
    const perms = resolveEffectivePermissions({
      role: 'employee',
      accessMode: 'custom_access',
      customPermissions: {
        'ai.control_assigned_number': true,
        'billing.manage': true,
        'credentials.view': true,
        'integrations.manage': true,
      },
    });
    expect(perms['ai.control_assigned_number']).toBe(true);
    expect(perms['billing.manage']).toBe(false);
    expect(perms['credentials.view']).toBe(false);
    expect(perms['integrations.manage']).toBe(false);
  });

  it('grants Manager monitoring without unrestricted workspace-wide inbox/leads or billing/credentials', () => {
    const perms = resolveEffectivePermissions({
      role: 'manager',
      accessMode: 'full_access',
    });
    expect(perms['monitoring.view']).toBe(true);
    expect(perms['inbox.view_all']).toBe(false);
    expect(perms['leads.manage_all']).toBe(false);
    expect(perms['credentials.view']).toBe(false);
    expect(perms['billing.manage']).toBe(false);
    expect(perms['integrations.manage']).toBe(false);
  });
});
