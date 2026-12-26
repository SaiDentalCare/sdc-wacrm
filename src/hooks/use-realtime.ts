"use client";

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { createClient } from "@/lib/supabase/client";
import { subscribeInboxTable, type InboxRealtimeEvent } from "@/lib/inbox/realtime-channel";
import type { Message, Conversation } from "@/types";

interface UseRealtimeOptions {
  onMessageEvent?: (event: InboxRealtimeEvent<Message>) => void;
  onConversationEvent?: (event: InboxRealtimeEvent<Conversation>) => void;
  enabled?: boolean;
}

export function useRealtime({ onMessageEvent, onConversationEvent, enabled = true }: UseRealtimeOptions) {
  const { user, accountId } = useAuth();
  const scope = user && accountId ? `${user.id}:${accountId}` : null;
  const [isConnected, setIsConnected] = useState(false);
  const messages = Boolean(onMessageEvent);
  const conversations = Boolean(onConversationEvent);

  const onMessageRef = useRef(onMessageEvent);
  const onConversationRef = useRef(onConversationEvent);
  useEffect(() => {
    onMessageRef.current = onMessageEvent;
    onConversationRef.current = onConversationEvent;
  });

  useEffect(() => {
    if (!enabled || !scope || (!messages && !conversations)) return;
    const db = createClient();
    let messageConnected = !messages;
    let conversationConnected = !conversations;
    const report = () => setIsConnected(messageConnected && conversationConnected);
    const stopMessages = messages ? subscribeInboxTable(db, scope, "messages", {
      change: event => onMessageRef.current?.(event),
      connected: connected => { messageConnected = connected; report(); },
    }) : undefined;
    const stopConversations = conversations ? subscribeInboxTable(db, scope, "conversations", {
      change: event => onConversationRef.current?.(event),
      connected: connected => { conversationConnected = connected; report(); },
    }) : undefined;
    return () => {
      stopMessages?.();
      stopConversations?.();
      setIsConnected(false);
    };
  }, [scope, messages, conversations, enabled]);

  return { isConnected };
}
