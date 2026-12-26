"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useRealtime } from "@/hooks/use-realtime";
import { fetchAllPages } from "@/lib/supabase/paged-query";
import { applyUnreadChange, type UnreadChange } from "@/lib/inbox/unread-set";

/**
 * Count of conversations with at least one unread inbound message for
 * the current user. Used by the sidebar to surface a green dot on the
 * Inbox nav entry when the user is elsewhere in the app.
 */
export function useTotalUnread(): number {
  const [total, setTotal] = useState(0);

  const unreadIdsRef = useRef<Set<string>>(new Set());
  const pendingChanges = useRef<UnreadChange[] | null>([]);
  useRealtime({
    onConversationEvent: change => {
      pendingChanges.current?.push(change);
      applyUnreadChange(unreadIdsRef.current, change);
      setTotal(unreadIdsRef.current.size);
    },
  });

  useEffect(() => {
    const supabase = createClient();
    const controller = new AbortController();
    pendingChanges.current = [];

    // Initial load. RLS scopes this to the signed-in user automatically —
    // no explicit user_id filter needed here.
    (async () => {
      let rows: { id: string }[];
      try {
        rows = await fetchAllPages<{ id: string }>((from, to) =>
          supabase
            .from("conversations")
            .select("id")
            .gt("unread_count", 0)
            .order("id")
            .range(from, to)
            .abortSignal(controller.signal),
        );
      } catch {
        if (!controller.signal.aborted) pendingChanges.current = null;
        return;
      }
      if (controller.signal.aborted) return;
      const unreadIds = new Set(rows.map(row => row.id));
      for (const change of pendingChanges.current ?? []) applyUnreadChange(unreadIds, change);
      pendingChanges.current = null;
      unreadIdsRef.current = unreadIds;
      setTotal(unreadIds.size);
    })();

    return () => controller.abort();
  }, []);

  return total;
}
