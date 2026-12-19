"use client";

// KareOps Connect — shown on every dashboard page while the deployment
// runs in manual testing mode (src/lib/sdc/testing-mode.ts). The server
// enforces the mode; this only makes it impossible to miss, together with
// the WhatsApp number messages are currently sent from.

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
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
  // The shell outlives page changes: re-check on return to the tab, and on
  // navigation until a sender is known, so a number saved in Settings shows
  // without a reload.
  const pathname = usePathname();
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const onFocus = () => setFocusTick((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const known = sender?.state === "valid";
  const navKey = known ? "" : pathname;

  useEffect(() => {
    if (!testing?.enabled) return;
    let cancelled = false;
    // Credentials check only (GET /{phone_number_id}); registration, WABA
    // subscription and webhook routing are shown in Settings → WhatsApp.
    fetch("/api/whatsapp/config", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<ConfigView>) : null))
      .catch(() => null)
      .then((body) => {
        if (!cancelled) setSender(toSender(body));
      });
    return () => {
      cancelled = true;
    };
  }, [testing?.enabled, navKey, focusTick]);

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
