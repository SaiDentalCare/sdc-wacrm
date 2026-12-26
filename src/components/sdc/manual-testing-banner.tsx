"use client";

// KareOps Connect — shown on every dashboard page while the deployment
// runs in manual testing mode (src/lib/sdc/testing-mode.ts). The server
// enforces the mode; this only makes it impossible to miss, together with
// the WhatsApp number messages are currently sent from.

import { useEffect, useState } from "react";
import { FlaskConical } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useKareOpsPolicy } from "@/hooks/use-kareops-policy";

type Sender =
  | { state: "valid"; number: string | null; name: string | null }
  | { state: "none" }
  | { state: "invalid" }
  | { state: "unavailable" };

type ConfigView = {
  connected?: boolean;
  reason?: string;
  phone_info?: { display_phone_number?: string; verified_name?: string };
};

const PROBE_COOLDOWN_MS = 60_000;

function toSender(body: ConfigView | null): Sender {
  if (!body) return { state: "unavailable" };
  if (body.connected) {
    return { state: "valid", number: body.phone_info?.display_phone_number ?? null, name: body.phone_info?.verified_name ?? null };
  }
  if (body.reason === "no_config") return { state: "none" };
  return body.reason === "meta_api_error" || body.reason === "token_corrupted" ? { state: "invalid" } : { state: "unavailable" };
}

export function ManualTestingBanner() {
  const { view } = useKareOpsPolicy();
  const testing = view?.manual_testing;
  const [sender, setSender] = useState<Sender | null>(null);
  useEffect(() => {
    if (!testing?.enabled) return;
    const controller = new AbortController();
    let running = false;
    let nextProbeAt = 0;
    // This status endpoint can call Meta. Brief focus changes and navigation
    // do not need another provider check.
    async function probe() {
      if (running || document.hidden || !navigator.onLine || Date.now() < nextProbeAt) return;
      running = true;
      nextProbeAt = Date.now() + PROBE_COOLDOWN_MS;
      try {
        const response = await fetch("/api/whatsapp/config", { cache: "no-store", signal: controller.signal });
        if (response.status === 429) {
          const hint = response.headers.get("Retry-After") ?? "";
          const until = /^\d+$/.test(hint) ? Date.now() + Number(hint) * 1000 : Date.parse(hint);
          if (Number.isFinite(until)) nextProbeAt = Math.max(nextProbeAt, until);
        }
        const body = response.ok ? await response.json() as ConfigView : null;
        if (!controller.signal.aborted) setSender(toSender(body));
      } catch {
        if (!controller.signal.aborted) setSender(toSender(null));
      } finally {
        running = false;
      }
    }
    window.addEventListener("focus", probe);
    window.addEventListener("online", probe);
    void probe();
    return () => {
      controller.abort();
      window.removeEventListener("focus", probe);
      window.removeEventListener("online", probe);
    };
  }, [testing?.enabled]);

  if (!testing?.enabled) {
    // Testing mode off: still say when the deployment keeps automated
    // messaging switched off, so nobody waits for a reply that won't come.
    if (!view || view.automated_messaging?.enabled !== false) return null;
    return (
      <Alert className="mb-4" role="status" data-testid="automation-lock-notice">
        <FlaskConical />
        <AlertTitle>Automated messaging is off</AlertTitle>
        <AlertDescription>
          Automations, flows, AI auto-replies and scheduled runs are switched off for this deployment (KAREOPS_AUTOMATED_MESSAGING and KAREOPS_GENERAL_AUTOMATION).
          Saved configurations are kept and do not run. Messages you send yourself work normally.
        </AlertDescription>
      </Alert>
    );
  }

  const senderText =
    sender === null
      ? "checking…"
      : sender.state === "valid"
        ? [sender.number ?? "number not reported", sender.name ? `(${sender.name})` : ""].join(" ").trim()
        : sender.state === "none"
          ? "no WhatsApp number saved in Settings → WhatsApp"
          : sender.state === "invalid"
            ? "saved credentials are not accepted by Meta"
            : "could not be checked";

  return (
    <Alert className="mb-4 border-amber-500/60 bg-amber-50 text-amber-950 dark:bg-amber-950/40 dark:text-amber-100" role="status">
      <FlaskConical />
      <AlertTitle>Manual testing mode</AlertTitle>
      <AlertDescription>
        <span className="block">
          Sending from: <strong className="font-mono">{senderText}</strong>
          {sender?.state === "valid" ? " · credentials valid; registration, subscription and webhook status are in Settings → WhatsApp" : ""}
        </span>
        <span className="block">
          Text messages and approved utility templates go only to{" "}
          {testing.recipients.length === 0
            ? "no one (no test numbers are configured)"
            : `${testing.recipients.length} test number${testing.recipients.length === 1 ? "" : "s"} (${testing.recipients.join(", ")})`}
          . Automations, flows, AI replies, broadcasts, marketing and media are switched off.
        </span>
      </AlertDescription>
    </Alert>
  );
}
