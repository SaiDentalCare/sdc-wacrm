import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { Conversation, Message } from "@/types";

type RowByTable = { messages: Message; conversations: Conversation };
type InboxTable = keyof RowByTable;
export type InboxRealtimeEvent<T> = { eventType: "INSERT" | "UPDATE" | "DELETE"; new: T; old: Partial<T> };
type Listener<T> = { change: (event: InboxRealtimeEvent<T>) => void; connected: (value: boolean) => void };
type ChannelEntry<T> = { channel: RealtimeChannel; connected: boolean; listeners: Set<Listener<T>> };

const tables = {
  messages: new Map<string, ChannelEntry<Message>>(),
  conversations: new Map<string, ChannelEntry<Conversation>>(),
};

export function subscribeInboxTable<K extends InboxTable>(
  db: SupabaseClient, scope: string, table: K, listener: Listener<RowByTable[K]>,
) {
  // The server still filters rows with each table's Realtime RLS policies.
  const entries = tables[table] as Map<string, ChannelEntry<RowByTable[K]>>;
  let entry = entries.get(scope);
  if (!entry) {
    const channel = db.channel(`dashboard:${scope}:${table}`);
    const created: ChannelEntry<RowByTable[K]> = { channel, connected: false, listeners: new Set([listener]) };
    entries.set(scope, created);
    channel.on("postgres_changes", { event: "*", schema: "public", table }, payload => {
      for (const subscriber of created.listeners) subscriber.change(payload as unknown as InboxRealtimeEvent<RowByTable[K]>);
    }).subscribe(status => {
      created.connected = status === "SUBSCRIBED";
      for (const subscriber of created.listeners) subscriber.connected(created.connected);
    });
    entry = created;
  } else {
    entry.listeners.add(listener);
    listener.connected(entry.connected);
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && entries.get(scope) === entry) {
      entries.delete(scope);
      void db.removeChannel(entry.channel);
    }
  };
}
