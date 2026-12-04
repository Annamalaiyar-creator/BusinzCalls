'use client';

import { useEffect, useRef, useState } from 'react';
import { getNativeRealtimeClient } from '@/lib/realtime/client-stream';
import { applyUnreadChange, type UnreadChange } from '@/lib/inbox/unread-set';

export function useTotalUnread(): number {
  const [total, setTotal] = useState(0);
  const unreadIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const client = getNativeRealtimeClient();

    (async () => {
      try {
        const res = await fetch('/api/inbox/unread-count', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { ids?: string[] };
        if (cancelled) return;
        const unreadIds = unreadIdsRef.current;
        unreadIds.clear();
        for (const id of data.ids ?? []) unreadIds.add(id);
        setTotal(unreadIds.size);
      } catch {
        // non-fatal
      }
    })();

    const unsub = client.subscribeTable('conversations', (evt) => {
      const unreadIds = unreadIdsRef.current;
      applyUnreadChange(unreadIds, {
        eventType: evt.op,
        new: evt.new,
        old: evt.old,
      } as unknown as UnreadChange);
      setTotal(unreadIds.size);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  return total;
}
