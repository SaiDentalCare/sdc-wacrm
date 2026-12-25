"use client";

// KareOps Connect (SDC W3) — the account's feature policy for the UI.
// Controls stay hidden until the policy has loaded (fail closed). The
// server enforces the same policy on every route, so this is only about
// not offering actions that would be refused.

import { useCallback, useEffect, useState } from "react";

export interface KareOpsPolicyView {
  outbound_messaging?: {
    deployment: string | null;
    enabled: boolean;
    reason: string | null;
    serviceWindowOnly: boolean;
    testSenderOnly: boolean;
    mediaEnabled: boolean;
    acceptanceMode?: 'simulation' | 'meta_test_text' | 'live_business' | null;
    simulatedWindowOpen?: boolean;
    templateSimulation?: boolean;
    reactionSimulation?: boolean;
    aiDraftSimulation?: boolean;
    scenarios?: string[];
    budget?: { daily_used: number; daily_limit: number; monthly_used: number; monthly_limit: number; unresolved: number } | null;
  };
  effective: { marketing_enabled: boolean; outbound_media_enabled: boolean; external_ai_enabled: boolean };
  overrides: { marketing_enabled: boolean | null; outbound_media_enabled: boolean | null; external_ai_enabled: boolean | null };
  defaults: { marketing_enabled: boolean; outbound_media_enabled: boolean; external_ai_enabled: boolean };
  updated_at: string | null;
  can_manage: boolean;
  /** Deployment-level manual testing mode (KAREOPS_MANUAL_TESTING). */
  manual_testing?: { enabled: boolean; recipients: string[] };
  /** Automations, flows and AI auto-replies may run (KAREOPS_AUTOMATED_MESSAGING + KAREOPS_GENERAL_AUTOMATION). */
  automated_messaging?: { enabled: boolean };
}

let cached: KareOpsPolicyView | null = null;
let inflight: Promise<KareOpsPolicyView | null> | null = null;
const listeners = new Set<(view: KareOpsPolicyView | null) => void>();

function publish(view: KareOpsPolicyView | null) {
  cached = view;
  for (const listener of listeners) listener(view);
}

async function load(force = false): Promise<KareOpsPolicyView | null> {
  if (cached && !force) return cached;
  if (inflight && !force) return inflight;
  inflight = fetch("/api/kareops/policy", { cache: "no-store" })
    .then(async (res) => (res.ok ? ((await res.json()) as KareOpsPolicyView) : null))
    .catch(() => null)
    .then((view) => {
      inflight = null;
      publish(view);
      return view;
    });
  return inflight;
}

export async function saveKareOpsPolicy(
  patch: Partial<Record<keyof KareOpsPolicyView["overrides"], boolean | null>>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await fetch("/api/kareops/policy", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = (await res.json().catch(() => null)) as (KareOpsPolicyView & { error?: string }) | null;
  if (!res.ok || !body) return { ok: false, error: body?.error ?? "The policy could not be saved." };
  publish(body);
  return { ok: true };
}

export function useKareOpsPolicy() {
  const [view, setView] = useState<KareOpsPolicyView | null>(cached);
  useEffect(() => {
    listeners.add(setView);
    void load();
    return () => {
      listeners.delete(setView);
    };
  }, []);
  const refresh = useCallback(() => load(true), []);
  const effective = view?.effective;
  return {
    view,
    loaded: view !== null,
    marketingEnabled: effective?.marketing_enabled === true,
    outboundMediaEnabled: effective?.outbound_media_enabled === true,
    externalAiEnabled: effective?.external_ai_enabled === true,
    refresh,
  };
}
