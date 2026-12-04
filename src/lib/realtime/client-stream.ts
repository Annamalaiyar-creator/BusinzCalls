'use client';

export type RealtimeOp = 'INSERT' | 'UPDATE' | 'DELETE';

export interface ClientRealtimeEvent {
  seq: number;
  table: string;
  op: RealtimeOp;
  account_id: string;
  new: Record<string, unknown> | null;
  old: Record<string, unknown> | null;
  ts: number;
}

type TableListener = (event: ClientRealtimeEvent) => void;
type ConnectionListener = (connected: boolean) => void;
type ResyncListener = () => void;

class NativeRealtimeClient {
  private source: EventSource | null = null;
  private listenersByTable = new Map<string, Set<TableListener>>();
  private connectionListeners = new Set<ConnectionListener>();
  private resyncListeners = new Set<ResyncListener>();
  private seenSeqs = new Set<number>();
  private seenOrder: number[] = [];
  private lastSeq = 0;
  private connected = false;
  private authRevoked = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;

  private get totalListeners(): number {
    let total = 0;
    for (const set of this.listenersByTable.values()) {
      total += set.size;
    }
    return total;
  }

  subscribeTable(table: string, listener: TableListener): () => void {
    let set = this.listenersByTable.get(table);
    if (!set) {
      set = new Set();
      this.listenersByTable.set(table, set);
    }
    set.add(listener);
    this.ensureConnected();

    return () => {
      const target = this.listenersByTable.get(table);
      if (target) {
        target.delete(listener);
        if (target.size === 0) {
          this.listenersByTable.delete(table);
        }
      }
      if (this.totalListeners === 0) {
        this.disconnect();
      }
    };
  }

  subscribeConnection(listener: ConnectionListener): () => void {
    this.connectionListeners.add(listener);
    listener(this.connected);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  subscribeResync(listener: ResyncListener): () => void {
    this.resyncListeners.add(listener);
    return () => {
      this.resyncListeners.delete(listener);
    };
  }

  private setConnected(val: boolean) {
    if (this.connected === val) return;
    this.connected = val;
    for (const fn of this.connectionListeners) {
      fn(val);
    }
  }

  private ensureConnected() {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }
    if (this.authRevoked || this.source || this.totalListeners === 0) return;

    const url =
      this.lastSeq > 0
        ? `/api/realtime/events?since=${this.lastSeq}`
        : '/api/realtime/events';

    const es = new EventSource(url, { withCredentials: true });
    this.source = es;

    es.addEventListener('connected', () => {
      this.backoffMs = 1000;
      this.setConnected(true);
    });

    es.addEventListener('auth_revoked', () => {
      this.authRevoked = true;
      this.disconnect();
    });

    es.addEventListener('resync_required', () => {
      for (const fn of this.resyncListeners) {
        try {
          fn();
        } catch {
          // isolate resync errors
        }
      }
    });

    es.addEventListener('db_change', (msg) => {
      try {
        const evt = JSON.parse((msg as MessageEvent<string>).data) as ClientRealtimeEvent;
        if (!evt || typeof evt.seq !== 'number') return;

        if (this.seenSeqs.has(evt.seq)) return;
        this.seenSeqs.add(evt.seq);
        this.seenOrder.push(evt.seq);
        if (this.seenOrder.length > 500) {
          const evicted = this.seenOrder.shift();
          if (evicted !== undefined) this.seenSeqs.delete(evicted);
        }
        if (evt.seq > this.lastSeq) this.lastSeq = evt.seq;

        const listeners = this.listenersByTable.get(evt.table);
        if (!listeners) return;
        for (const fn of listeners) {
          try {
            fn(evt);
          } catch {
            // isolate subscriber errors
          }
        }
      } catch {
        // ignore malformed event payload
      }
    });

    es.onerror = () => {
      this.setConnected(false);
      es.close();
      if (this.source === es) {
        this.source = null;
      }
      if (this.totalListeners > 0 && !this.reconnectTimer) {
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.ensureConnected();
        }, delay);
      }
    };
  }

  private disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.setConnected(false);
  }
}

let singleton: NativeRealtimeClient | null = null;

export function getNativeRealtimeClient(): NativeRealtimeClient {
  if (!singleton) {
    singleton = new NativeRealtimeClient();
  }
  return singleton;
}
