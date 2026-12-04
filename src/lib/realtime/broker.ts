import { Client } from 'pg';

export type RealtimeOp = 'INSERT' | 'UPDATE' | 'DELETE';

export interface NativeRealtimeEvent {
  seq: number;
  table: string;
  op: RealtimeOp;
  account_id: string;
  new: Record<string, unknown> | null;
  old: Record<string, unknown> | null;
  ts: number;
}

type Subscriber = (event: NativeRealtimeEvent) => void;

const CHANNEL_NAME = 'businzcalls_realtime';
const MAX_TOTAL_SUBSCRIBERS = 500;
const MAX_SUBSCRIBERS_PER_ACCOUNT = 50;
const EVENT_BUFFER_LIMIT = 500;

class NativeRealtimeBroker {
  private subscribers = new Map<string, Set<Subscriber>>();
  private recentEvents: NativeRealtimeEvent[] = [];
  private listenerClient: Client | null = null;
  private connecting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 500;

  get totalSubscribers(): number {
    let count = 0;
    for (const set of this.subscribers.values()) {
      count += set.size;
    }
    return count;
  }

  subscribe(
    accountId: string,
    fn: Subscriber,
    sinceSeq?: number
  ): { ok: true; unsubscribe: () => void } | { ok: false; reason: string } {
    if (this.totalSubscribers >= MAX_TOTAL_SUBSCRIBERS) {
      return { ok: false, reason: 'Too many active realtime connections' };
    }

    let accountSet = this.subscribers.get(accountId);
    if (!accountSet) {
      accountSet = new Set();
      this.subscribers.set(accountId, accountSet);
    }
    if (accountSet.size >= MAX_SUBSCRIBERS_PER_ACCOUNT) {
      return { ok: false, reason: 'Account realtime connection limit reached' };
    }

    accountSet.add(fn);
    void this.ensureListener();

    if (typeof sinceSeq === 'number' && Number.isFinite(sinceSeq)) {
      for (const evt of this.recentEvents) {
        if (evt.account_id === accountId && evt.seq > sinceSeq) {
          try {
            fn(evt);
          } catch {
            // ignore subscriber error during replay
          }
        }
      }
    }

    return {
      ok: true,
      unsubscribe: () => {
        const set = this.subscribers.get(accountId);
        if (!set) return;
        set.delete(fn);
        if (set.size === 0) {
          this.subscribers.delete(accountId);
        }
        if (this.totalSubscribers === 0) {
          void this.stopListener();
        }
      },
    };
  }

  publish(event: NativeRealtimeEvent): void {
    this.recentEvents.push(event);
    if (this.recentEvents.length > EVENT_BUFFER_LIMIT) {
      this.recentEvents.splice(0, this.recentEvents.length - EVENT_BUFFER_LIMIT);
    }

    const accountSet = this.subscribers.get(event.account_id);
    if (!accountSet) return;

    for (const fn of accountSet) {
      try {
        fn(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private async ensureListener(): Promise<void> {
    if (this.listenerClient || this.connecting || this.totalSubscribers === 0) {
      return;
    }
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) return;

    this.connecting = true;
    const client = new Client({ connectionString });
    client.on('notification', (msg) => {
      if (msg.channel !== CHANNEL_NAME || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload) as NativeRealtimeEvent;
        if (parsed && typeof parsed.account_id === 'string' && typeof parsed.table === 'string') {
          this.publish(parsed);
        }
      } catch {
        // ignore malformed payload
      }
    });

    client.on('error', () => {
      this.scheduleReconnect(client);
    });
    client.on('end', () => {
      this.scheduleReconnect(client);
    });

    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL_NAME}`);
      this.listenerClient = client;
      this.backoffMs = 500;
    } catch {
      await client.end().catch(() => {});
      this.scheduleReconnect(client);
    } finally {
      this.connecting = false;
    }
  }

  private scheduleReconnect(failedClient: Client): void {
    if (this.listenerClient === failedClient) {
      this.listenerClient = null;
    }
    if (this.totalSubscribers === 0 || this.reconnectTimer) return;

    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureListener();
    }, delay);
  }

  async stopListener(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const client = this.listenerClient;
    this.listenerClient = null;
    if (client) {
      await client.end().catch(() => {});
    }
  }
}

const globalForBroker = globalThis as unknown as {
  __bcRealtimeBroker?: NativeRealtimeBroker;
};

export function getRealtimeBroker(): NativeRealtimeBroker {
  if (!globalForBroker.__bcRealtimeBroker) {
    globalForBroker.__bcRealtimeBroker = new NativeRealtimeBroker();
  }
  return globalForBroker.__bcRealtimeBroker;
}
