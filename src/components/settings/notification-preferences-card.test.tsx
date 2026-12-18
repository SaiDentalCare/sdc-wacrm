import { describe, expect, it, vi, beforeEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";

import messages from "@app-messages";

const state = vi.hoisted(() => ({ user: { id: "u1" } as { id: string } | null, accountId: "acc1" as string | null, enabled: true }));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: state.user, accountId: state.accountId }) }));
vi.mock("@/hooks/use-browser-notifications", () => ({ useNotificationSoundPref: () => state.enabled }));

import { NotificationPreferencesCard } from "./notification-preferences-card";

const render = () =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <NotificationPreferencesCard />
    </NextIntlClientProvider>,
  );

describe("Settings → Inbox → Notification preferences", () => {
  beforeEach(() => {
    state.user = { id: "u1" };
    state.accountId = "acc1";
    state.enabled = true;
  });

  it("shows the toggle (on by default), the description and the test button", () => {
    const html = render();
    expect(html).toContain("Notification preferences");
    expect(html).toContain("Play a sound when a new WhatsApp message arrives or a message is synchronized from the WhatsApp Business app.");
    expect(html).toContain("Notification sound");
    expect(html).toContain("Play test sound");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="switch"/);
  });

  it("reflects an off preference", () => {
    state.enabled = false;
    expect(render()).toMatch(/aria-checked="false"/);
  });

  it("cannot be changed until the user and workspace are known", () => {
    state.accountId = null;
    expect(render()).toMatch(/data-disabled|disabled=""/);
  });
});
