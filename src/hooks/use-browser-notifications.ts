"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import type { Message } from "@/types";
import { createChimePlayer, type ChimePlayer } from "@/lib/notifications/chime";
import {
  SOUND_CLAIM_SETTLE_MS,
  SOUND_THROTTLE_MS,
  confirmSoundClaim,
  notificationSoundStorage,
  readSoundPref,
  shouldPlaySound,
  soundClaimKey,
  soundPrefKey,
  subscribeSoundPref,
  tryClaimSound,
} from "@/lib/notifications/notification-sound";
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
} from "@/lib/notifications/browser-notify";

const serverSnapshot = () => false;

/**
 * The device-scoped "browser notifications" opt-in, kept in sync with
 * localStorage across this tab (settings toggle) and other tabs.
 */
export function useBrowserNotifyPref(): boolean {
  return useSyncExternalStore(
    subscribeBrowserNotifyPref,
    readBrowserNotifyPref,
    serverSnapshot,
  );
}

/**
 * KareOps Connect: the notification-sound preference of the signed-in
 * user in the current workspace (on by default; localStorage). Live
 * across this tab and other tabs. False until user and workspace are known.
 */
export function useNotificationSoundPref(): boolean {
  const { user, accountId } = useAuth();
  const key = soundPrefKey(user?.id, accountId);
  return useSyncExternalStore(
    subscribeSoundPref,
    () => readSoundPref(key),
    serverSnapshot,
  );
}

const SOUND_GESTURES = ["pointerdown", "keydown", "touchstart"] as const;

/**
 * Desktop notifications for new inbound customer messages. Mount ONCE
 * per signed-in dashboard tab (the dashboard shell does this via
 * <BrowserNotificationsListener />) so alerts fire on any page.
 *
 * Listens for realtime INSERTs on `messages` — RLS scopes the stream to
 * the caller's account, same as useTotalUnread / useRealtime. Only
 * live events are considered: there is no initial fetch, so an existing
 * backlog never produces a burst of alerts on page load.
 *
 * Own channel name so it coexists with the inbox page's subscription
 * and the sidebar's unread counters.
 *
 * Fires only while a dashboard tab is open — there is no service worker
 * or Web Push here, so a closed browser stays quiet.
 */
export function useBrowserNotifications(): void {
  const enabled = useBrowserNotifyPref();
  const router = useRouter();
  // KareOps Connect: the notification sound shares this hook's one
  // `messages` channel (no extra subscription). The channel is open while
  // either feature is on; each feature reads its flag through a ref, so a
  // toggle applies at once without re-subscribing.
  const { user, accountId } = useAuth();
  const userId = user?.id ?? null;
  const soundEnabled = useNotificationSoundPref();
  const browserActive = enabled && getNotificationPermission() !== "unsupported";
  const listening = browserActive || soundEnabled;
  const browserRef = useRef(browserActive);
  const soundRef = useRef(soundEnabled);
  useEffect(() => {
    browserRef.current = browserActive;
    soundRef.current = soundEnabled;
  });
  const playerRef = useRef<ChimePlayer | null>(null);
  const soundSeenRef = useRef<Map<string, number>>(new Map());
  const lastSoundAtRef = useRef(0);
  const tabIdRef = useRef<string>("");
  const t = useTranslations("Settings.browserNotifications.labels");

  // Translated labels, read inside the async Realtime callback. Kept in
  // a ref (assigned in an effect, not during render) so a locale change
  // doesn't tear down and re-open the channel.
  const labelsRef = useRef<NotificationLabels>(DEFAULT_NOTIFICATION_LABELS);
  useEffect(() => {
    labelsRef.current = {
      fallbackTitle: t("fallbackTitle"),
      image: t("image"),
      audio: t("audio"),
      video: t("video"),
      document: t("document"),
      location: t("location"),
      template: t("template"),
    };
  });

  // Message ids already handled, for replay dedupe. Survives re-renders,
  // pruned by shouldNotifyForMessage.
  const seenRef = useRef<Map<string, number>>(new Map());

  // Sound player for this user and workspace. Audio starts only after a
  // gesture in this tab (browser autoplay rules); until then this tab
  // stays silent and another unlocked tab plays instead. Torn down on
  // sign-out, workspace change or when the preference is turned off.
  useEffect(() => {
    if (!soundEnabled || !userId || !accountId) return;
    const player = createChimePlayer();
    playerRef.current = player;
    soundSeenRef.current = new Map();
    const onGesture = () => {
      void player.unlock().then((ready) => {
        if (ready) for (const type of SOUND_GESTURES) window.removeEventListener(type, onGesture, true);
      });
    };
    for (const type of SOUND_GESTURES) window.addEventListener(type, onGesture, { capture: true, passive: true });
    return () => {
      for (const type of SOUND_GESTURES) window.removeEventListener(type, onGesture, true);
      if (playerRef.current === player) playerRef.current = null;
      player.dispose();
    };
  }, [soundEnabled, userId, accountId]);

  useEffect(() => {
    if (!listening) return;

    const supabase = createClient();
    let cancelled = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    if (!tabIdRef.current) tabIdRef.current = Math.random().toString(36).slice(2);
    const claimKey = soundClaimKey(userId, accountId);

    const playSound = (msg: Message) => {
      const player = playerRef.current;
      if (!player || !player.isReady()) return;
      if (!shouldPlaySound(msg, { seen: soundSeenRef.current })) return;
      const now = Date.now();
      if (now - lastSoundAtRef.current < SOUND_THROTTLE_MS) return;
      const storage = notificationSoundStorage();
      const claim = { id: msg.id, tab: tabIdRef.current, at: now };
      if (!tryClaimSound(storage, claimKey, claim)) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (cancelled || !soundRef.current) return;
        if (!confirmSoundClaim(storage, claimKey, claim)) return;
        if (playerRef.current?.play()) lastSoundAtRef.current = Date.now();
      }, SOUND_CLAIM_SETTLE_MS + Math.floor(Math.random() * 40));
      timers.add(timer);
    };

    const notify = async (msg: Message) => {
      // One small select to put the contact's name in the title. A
      // failure here just means the generic fallback title.
      const { data } = await supabase
        .from("conversations")
        .select("contact:contacts(name, wa_username, phone)")
        .eq("id", msg.conversation_id)
        .maybeSingle();
      if (cancelled) return;

      const contact = (data as {
        contact?: { name?: string | null; wa_username?: string | null; phone?: string | null } | null;
      } | null)?.contact;
      const { title, body } = buildNotificationContent(
        msg,
        pickContactDisplayName(contact),
        labelsRef.current,
      );

      try {
        const notification = new Notification(title, {
          body,
          // One alert per conversation: a second message from the same
          // customer replaces the first instead of stacking.
          tag: msg.conversation_id,
          icon: "/icon",
        });
        notification.onclick = () => {
          window.focus();
          router.push(conversationHref(msg.conversation_id));
          notification.close();
        };
      } catch (err) {
        // Some browsers throw from the constructor (e.g. Android Chrome
        // requires a service worker). Non-fatal.
        console.error("[useBrowserNotifications] failed to show:", err);
      }
    };

    const channel = supabase
      .channel("browser-notifications")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "messages" },
        (payload) => {
          const msg = payload.new as Message;
          if (soundRef.current) playSound(msg);
          // Re-check every time: the user can revoke permission in the
          // browser without the preference flipping.
          if (!browserRef.current || getNotificationPermission() !== "granted") return;
          const shouldNotify = shouldNotifyForMessage(msg, {
            documentVisible: document.visibilityState === "visible",
            viewingConversationId: viewedConversationFromLocation(
              window.location.pathname,
              window.location.search,
            ),
            seen: seenRef.current,
          });
          if (!shouldNotify) return;
          void notify(msg);
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      supabase.removeChannel(channel);
    };
  }, [listening, router, userId, accountId]);
}
