'use client';

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { getNativeRealtimeClient } from '@/lib/realtime/client-stream';
import type { Message } from '@/types';
import {
  DEFAULT_NOTIFICATION_LABELS,
  buildNotificationContent,
  conversationHref,
  getNotificationPermission,
  pickContactDisplayName,
  readBrowserNotifyPref,
  shouldNotifyForMessage,
  subscribeBrowserNotifyPref,
  viewedConversationFromLocation,
  type NotificationLabels,
} from '@/lib/notifications/browser-notify';

const serverSnapshot = () => false;

export function useBrowserNotifyPref(): boolean {
  return useSyncExternalStore(
    subscribeBrowserNotifyPref,
    readBrowserNotifyPref,
    serverSnapshot
  );
}

export function useBrowserNotifications(): void {
  const enabled = useBrowserNotifyPref();
  const router = useRouter();
  const t = useTranslations('Settings.browserNotifications.labels');

  const labelsRef = useRef<NotificationLabels>(DEFAULT_NOTIFICATION_LABELS);
  useEffect(() => {
    labelsRef.current = {
      fallbackTitle: t('fallbackTitle'),
      image: t('image'),
      audio: t('audio'),
      video: t('video'),
      document: t('document'),
      location: t('location'),
      template: t('template'),
    };
  });

  const seenRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!enabled) return;
    if (getNotificationPermission() === 'unsupported') return;

    let cancelled = false;
    const client = getNativeRealtimeClient();

    const notify = async (msg: Message) => {
      let contact: {
        name?: string | null;
        wa_username?: string | null;
        phone?: string | null;
      } | null = null;
      try {
        const res = await fetch(
          `/api/inbox/conversations/${encodeURIComponent(msg.conversation_id)}`,
          { credentials: 'same-origin', cache: 'no-store' }
        );
        if (res.ok) {
          const data = (await res.json()) as {
            conversation?: { contact?: typeof contact };
          };
          contact = data.conversation?.contact ?? null;
        }
      } catch {
        // non-fatal fallback
      }
      if (cancelled) return;

      const { title, body } = buildNotificationContent(
        msg,
        pickContactDisplayName(contact),
        labelsRef.current
      );

      try {
        const notification = new Notification(title, {
          body,
          tag: msg.conversation_id,
          icon: '/icon',
        });
        notification.onclick = () => {
          window.focus();
          router.push(conversationHref(msg.conversation_id));
          notification.close();
        };
      } catch (err) {
        console.error('[useBrowserNotifications] failed to show:', err);
      }
    };

    const unsub = client.subscribeTable('messages', (evt) => {
      if (evt.op !== 'INSERT') return;
      if (getNotificationPermission() !== 'granted') return;
      const msg = (evt.new ?? {}) as unknown as Message;
      const shouldNotify = shouldNotifyForMessage(msg, {
        documentVisible: document.visibilityState === 'visible',
        viewingConversationId: viewedConversationFromLocation(
          window.location.pathname,
          window.location.search
        ),
        seen: seenRef.current,
      });
      if (!shouldNotify) return;
      void notify(msg);
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [enabled, router]);
}
