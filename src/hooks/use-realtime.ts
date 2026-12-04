'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import { getNativeRealtimeClient } from '@/lib/realtime/client-stream';
import type { Message, Conversation } from '@/types';

interface RealtimeEvent<T> {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  new: T;
  old: Partial<T>;
}

interface UseRealtimeOptions {
  channelName: string;
  onMessageEvent?: (event: RealtimeEvent<Message>) => void;
  onConversationEvent?: (event: RealtimeEvent<Conversation>) => void;
  enabled?: boolean;
}

export function useRealtime({
  channelName,
  onMessageEvent,
  onConversationEvent,
  enabled = true,
}: UseRealtimeOptions) {
  const [isConnected, setIsConnected] = useState(false);
  const unsubRef = useRef<(() => void) | null>(null);

  const onMessageRef = useRef(onMessageEvent);
  const onConversationRef = useRef(onConversationEvent);
  useEffect(() => {
    onMessageRef.current = onMessageEvent;
    onConversationRef.current = onConversationEvent;
  });

  useEffect(() => {
    if (!enabled) return;

    const client = getNativeRealtimeClient();
    const unsubConn = client.subscribeConnection(setIsConnected);
    const unsubMsg = client.subscribeTable('messages', (evt) => {
      onMessageRef.current?.({
        eventType: evt.op,
        new: (evt.new ?? {}) as unknown as Message,
        old: (evt.old ?? {}) as unknown as Partial<Message>,
      });
    });
    const unsubConv = client.subscribeTable('conversations', (evt) => {
      onConversationRef.current?.({
        eventType: evt.op,
        new: (evt.new ?? {}) as unknown as Conversation,
        old: (evt.old ?? {}) as unknown as Partial<Conversation>,
      });
    });

    const cleanup = () => {
      unsubConn();
      unsubMsg();
      unsubConv();
    };
    unsubRef.current = cleanup;

    return () => {
      cleanup();
      unsubRef.current = null;
      setIsConnected(false);
    };
  }, [channelName, enabled]);

  const unsubscribe = useCallback(() => {
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = null;
      setIsConnected(false);
    }
  }, []);

  return { isConnected, unsubscribe };
}
