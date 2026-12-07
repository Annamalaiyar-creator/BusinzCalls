'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AccountRole } from '@/lib/auth/roles';
import type {
  AccessMode,
  EmployeeNavSection,
  PermissionMap,
} from '@/lib/auth/permissions';

export interface UserAccessState {
  loading: boolean;
  error: string | null;
  role: AccountRole | null;
  accessMode: AccessMode | null;
  permissions: Partial<PermissionMap>;
  assignedWhatsappConfigIds: string[];
  restrictedEmployeeView: boolean;
  allowedSections: EmployeeNavSection[];
}

export function useAccess() {
  const [state, setState] = useState<UserAccessState>({
    loading: true,
    error: null,
    role: null,
    accessMode: null,
    permissions: {},
    assignedWhatsappConfigIds: [],
    restrictedEmployeeView: false,
    allowedSections: ['my_inbox', 'my_leads', 'my_ai', 'profile'],
  });

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/account/me/access', { cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setState((prev) => ({
          ...prev,
          loading: false,
          error: data.error || 'Access check failed',
        }));
        return;
      }
      const data = await res.json();
      setState({
        loading: false,
        error: null,
        role: data.role ?? null,
        accessMode: data.accessMode ?? null,
        permissions: data.permissions ?? {},
        assignedWhatsappConfigIds: data.assignedWhatsappConfigIds ?? [],
        restrictedEmployeeView: Boolean(data.restrictedEmployeeView),
        allowedSections: data.allowedSections ?? [
          'my_inbox',
          'my_leads',
          'my_ai',
          'profile',
        ],
      });
    } catch {
      setState((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/account/me/access', { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok) {
          setState((prev) => ({
            ...prev,
            loading: false,
            error: data.error || 'Access check failed',
          }));
          return;
        }
        setState({
          loading: false,
          error: null,
          role: data.role ?? null,
          accessMode: data.accessMode ?? null,
          permissions: data.permissions ?? {},
          assignedWhatsappConfigIds: data.assignedWhatsappConfigIds ?? [],
          restrictedEmployeeView: Boolean(data.restrictedEmployeeView),
          allowedSections: data.allowedSections ?? [
            'my_inbox',
            'my_leads',
            'my_ai',
            'profile',
          ],
        });
      })
      .catch(() => {
        if (active) setState((prev) => ({ ...prev, loading: false }));
      });
    return () => {
      active = false;
    };
  }, []);

  return { ...state, refresh };
}
