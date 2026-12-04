'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { getNativeRealtimeClient } from '@/lib/realtime/client-stream';
import {
  derivePresence,
  type PresenceRow,
  type PresenceStatus,
  type StoredPresence,
} from '@/lib/presence';

const RE_DERIVE_MS = 15_000;

type PresenceMap = Map<string, PresenceRow>;

interface UsePresenceResult {
  getPresence: (userId: string) => PresenceStatus;
  getRow: (userId: string) => PresenceRow | undefined;
  now: number;
}

export function usePresence(enabled = true): UsePresenceResult {
  const { accountId } = useAuth();
  const [rows, setRows] = useState<PresenceMap>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const active = enabled && !!accountId;

  useEffect(() => {
    if (!active || !accountId) return;

    let cancelled = false;
    const client = getNativeRealtimeClient();

    const applyRow = (row: {
      user_id: string;
      status: StoredPresence;
      last_seen_at: string;
    }) => {
      setRows((prev) => {
        const next = new Map(prev);
        next.set(row.user_id, {
          status: row.status,
          last_seen_at: row.last_seen_at,
        });
        return next;
      });
    };

    const unsub = client.subscribeTable('member_presence', (evt) => {
      if (evt.op === 'DELETE') {
        const old = evt.old as { user_id?: string } | null;
        if (!old?.user_id) return;
        setRows((prev) => {
          if (!prev.has(old.user_id!)) return prev;
          const next = new Map(prev);
          next.delete(old.user_id!);
          return next;
        });
        return;
      }
      const nextRow = evt.new as {
        user_id?: string;
        status?: StoredPresence;
        last_seen_at?: string;
      } | null;
      if (nextRow?.user_id && nextRow.status && nextRow.last_seen_at) {
        applyRow({
          user_id: nextRow.user_id,
          status: nextRow.status,
          last_seen_at: nextRow.last_seen_at,
        });
      }
    });

    fetch('/api/account/presence', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as {
          rows?: Array<{ user_id: string; status: StoredPresence; last_seen_at: string }>;
        };
      })
      .then((data) => {
        if (cancelled || !data?.rows) return;
        setRows((prev) => {
          const next = new Map(prev);
          for (const r of data.rows ?? []) {
            const existing = next.get(r.user_id);
            if (
              !existing ||
              new Date(r.last_seen_at) >= new Date(existing.last_seen_at)
            ) {
              next.set(r.user_id, {
                status: r.status,
                last_seen_at: r.last_seen_at,
              });
            }
          }
          return next;
        });
      })
      .catch(() => {});

    const tick = setInterval(() => setNow(Date.now()), RE_DERIVE_MS);

    return () => {
      cancelled = true;
      clearInterval(tick);
      unsub();
    };
  }, [active, accountId]);

  const getRow = useCallback(
    (userId: string): PresenceRow | undefined => rows.get(userId),
    [rows]
  );

  const getPresence = useCallback(
    (userId: string): PresenceStatus => {
      const row = rows.get(userId);
      return derivePresence(row?.status, row?.last_seen_at, now);
    },
    [rows, now]
  );

  return { getPresence, getRow, now };
}
