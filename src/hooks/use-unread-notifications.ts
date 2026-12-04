'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { getNativeRealtimeClient } from '@/lib/realtime/client-stream';
import { unreadCountChange } from '@/lib/notifications/unread-count';
import type { Notification } from '@/types';

export function useUnreadNotifications(): number {
  const { accountId } = useAuth();
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    const client = getNativeRealtimeClient();

    const loadCount = async () => {
      try {
        const res = await fetch('/api/notifications?countOnly=1', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { unreadCount?: number };
        if (!cancelled) setCount(data.unreadCount ?? 0);
      } catch {
        // non-fatal
      }
    };

    void loadCount();

    const unsub = client.subscribeTable('notifications', (evt) => {
      const change = unreadCountChange(
        {
          eventType: evt.op,
          new: (evt.new ?? {}) as Partial<Notification>,
          old: (evt.old ?? {}) as Partial<Notification>,
        },
        accountId
      );
      if (change.kind === 'refetch') {
        void loadCount();
      } else if (change.delta !== 0) {
        setCount((n) => Math.max(0, n + change.delta));
      }
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [accountId]);

  return accountId ? count : 0;
}
