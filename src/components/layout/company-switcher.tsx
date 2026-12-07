'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Building2, ChevronDown } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

interface MembershipOption {
  account_id: string;
  account_name: string;
  role: string;
}

export function CompanySwitcher({
  currentName,
  collapsed,
}: {
  currentName: string;
  collapsed?: boolean;
}) {
  const router = useRouter();
  const [memberships, setMemberships] = useState<MembershipOption[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/account/memberships', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return;
        setActiveId(data.activeAccountId ?? null);
        setMemberships(Array.isArray(data.memberships) ? data.memberships : []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  if (memberships.length <= 1 || collapsed) {
    return null;
  }

  const switchCompany = async (accountId: string) => {
    if (accountId === activeId) return;
    const res = await fetch('/api/account/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error || 'Could not switch company');
      return;
    }
    router.push('/dashboard');
    router.refresh();
  };

  return (
    <div className="mb-2 px-1">
      <DropdownMenu>
        <DropdownMenuTrigger className="border-sidebar-border hover:bg-sidebar-accent flex w-full items-center justify-between rounded-md border px-2.5 py-1.5 text-xs">
          <span className="flex min-w-0 items-center gap-1.5">
            <Building2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium">{currentName}</span>
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {memberships.map((m) => (
            <DropdownMenuItem
              key={m.account_id}
              onClick={() => switchCompany(m.account_id)}
              className="flex items-center justify-between text-xs"
            >
              <span className="truncate">{m.account_name}</span>
              <span className="text-muted-foreground capitalize">{m.role}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
