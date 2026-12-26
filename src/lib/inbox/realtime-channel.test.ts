import { expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { subscribeInboxTable } from "./realtime-channel";

it("shares one table subscription per scope and closes it only when the last listener leaves", () => {
  const channels: Array<{ emit: (payload: unknown) => void; status: (value: string) => void }> = [];
  const db = {
    channel: vi.fn(() => {
      const handlers = { emit: (_payload: unknown) => {}, status: (_value: string) => {} };
      channels.push(handlers);
      const channel = {
        on: (_event: string, _filter: unknown, listener: typeof handlers.emit) => {
          handlers.emit = listener;
          return channel;
        },
        subscribe: (listener: typeof handlers.status) => { handlers.status = listener; return channel; },
      };
      return channel;
    }),
    removeChannel: vi.fn(),
  };
  const client = db as unknown as SupabaseClient;
  const first = { change: vi.fn(), connected: vi.fn() };
  const second = { change: vi.fn(), connected: vi.fn() };
  const third = { change: vi.fn(), connected: vi.fn() };
  const stopFirst = subscribeInboxTable(client, "member:clinic-a", "conversations", first);
  channels[0].status("SUBSCRIBED");
  const stopSecond = subscribeInboxTable(client, "member:clinic-a", "conversations", second);
  const stopThird = subscribeInboxTable(client, "member:clinic-b", "conversations", third);
  expect(db.channel).toHaveBeenCalledTimes(2);
  expect(second.connected).toHaveBeenCalledWith(true);
  const event = { eventType: "UPDATE", new: { id: "synthetic" }, old: {} };
  channels[0].emit(event);
  expect(first.change).toHaveBeenCalledWith(event);
  expect(second.change).toHaveBeenCalledWith(event);
  expect(third.change).not.toHaveBeenCalled();
  stopFirst();
  expect(db.removeChannel).not.toHaveBeenCalled();
  stopSecond();
  expect(db.removeChannel).toHaveBeenCalledTimes(1);
  channels[0].emit(event);
  expect(second.change).toHaveBeenCalledTimes(1);
  stopThird();
  expect(db.removeChannel).toHaveBeenCalledTimes(2);
});
