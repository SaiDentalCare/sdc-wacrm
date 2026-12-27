"use client";

// KareOps Connect (SDC W3) — the account's feature policy for the UI.
// Controls stay hidden until the policy has loaded (fail closed). The
// server enforces the same policy on every route, so this is only about
// not offering actions that would be refused.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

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
    /** SDC 9B.1/9B.2: allowlisted utility templates on the unfunded Meta test sender, or budgeted on the live sender. */
    utilityTemplates?: boolean;
    liveUtilityTemplates?: boolean;
    utilityTemplateAllowlist?: string[];
    /** SDC 9C/9D: Dental welcome and reminder automation readiness on this deployment. */
    welcomeAutomation?: boolean;
    reminderTemplates?: boolean;
    /** SDC 9E/9F: published workflow messages and the Meta-native appointment request form. */
    workflowAutomation?: boolean;
    workflowTemplates?: boolean;
    metaFlows?: boolean;
    reactionSimulation?: boolean;
    aiDraftSimulation?: boolean;
    scenarios?: string[];
    budget?: { daily_used: number; daily_limit: number; monthly_used: number; monthly_limit: number; unresolved: number;
      service_ceiling?: number; template_ceiling?: number | null } | null;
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
  /** SDC 9G: guarded AI drafts on an SDC deployment; null elsewhere (upstream draft behaviour). */
  ai_assist?: {
    available: boolean;
    execution: 'mock' | 'external' | null;
    paused: boolean;
    features: { reply_suggestion: boolean; rewrite: boolean; translate: boolean };
  } | null;
  /** SDC 9H: guarded marketing campaigns on an SDC deployment; null elsewhere (upstream broadcasts). */
  campaigns?: { visible: boolean; execution: 'simulation' | 'live' | null; paused: boolean; reason: string | null } | null;
}

type PolicyPatch = Partial<Record<keyof KareOpsPolicyView["overrides"], boolean | null>>;
type SaveResult = { ok: true } | { ok: false; error: string };
const POLICY_FRESH_MS = 60_000;

const PolicyContext = createContext<{
  view: KareOpsPolicyView | null;
  load: (force?: boolean) => Promise<KareOpsPolicyView | null>;
  save: (patch: PolicyPatch) => Promise<SaveResult>;
} | null>(null);

// The shell keys this provider by the authenticated user and account.
// All consumers share one request and the previous scope is disposed on switch.
export function KareOpsPolicyProvider({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const [view, setView] = useState<KareOpsPolicyView | null>(null);
  const cache = useRef<{ view: KareOpsPolicyView; at: number } | null>(null);
  const pending = useRef<{ controller: AbortController; request: Promise<KareOpsPolicyView | null> } | null>(null);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      pending.current?.controller.abort();
      pending.current = null;
      lifetime.current = null;
    };
  }, []);

  const publish = useCallback((next: KareOpsPolicyView | null) => {
    cache.current = next ? { view: next, at: Date.now() } : null;
    setView(next);
  }, []);

  const load = useCallback(async (force = false) => {
    if (!enabled) return null;
    if (pending.current) return pending.current.request;
    if (!force && cache.current && Date.now() - cache.current.at < POLICY_FRESH_MS) return cache.current.view;
    const controller = new AbortController();
    const request = fetch("/api/kareops/policy", { cache: "no-store", signal: controller.signal })
      .then(async res => res.ok ? await res.json() as KareOpsPolicyView : null)
      .catch(() => null)
      .then(next => {
        if (controller.signal.aborted) return null;
        if (pending.current?.controller === controller) pending.current = null;
        publish(next);
        return next;
      });
    pending.current = { controller, request };
    return request;
  }, [enabled, publish]);

  const save = useCallback(async (patch: PolicyPatch): Promise<SaveResult> => {
    const signal = lifetime.current?.signal;
    if (!enabled || !signal) return { ok: false, error: "The account session is unavailable." };
    try {
      const res = await fetch("/api/kareops/policy", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
        signal,
      });
      const body = await res.json().catch(() => null) as (KareOpsPolicyView & { error?: string }) | null;
      if (!res.ok || !body || signal.aborted) return { ok: false, error: body?.error ?? "The policy could not be saved." };
      pending.current?.controller.abort();
      pending.current = null;
      publish(body);
      return { ok: true };
    } catch {
      return { ok: false, error: "The policy could not be saved." };
    }
  }, [enabled, publish]);

  const value = useMemo(() => ({ view, load, save }), [view, load, save]);
  return <PolicyContext.Provider value={value}>{children}</PolicyContext.Provider>;
}

export function useKareOpsPolicy() {
  const policy = useContext(PolicyContext);
  const load = policy?.load;
  useEffect(() => { void load?.(); }, [load]);
  const refresh = useCallback(() => load?.(true), [load]);
  const view = policy?.view ?? null;
  const effective = view?.effective;
  return {
    view,
    loaded: view !== null,
    marketingEnabled: effective?.marketing_enabled === true,
    outboundMediaEnabled: effective?.outbound_media_enabled === true,
    externalAiEnabled: effective?.external_ai_enabled === true,
    refresh,
    save: policy?.save,
  };
}
