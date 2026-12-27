"use client";

// KareOps Connect (SDC Phase 9G) — guarded AI assistance, shown above the
// AI setup form on SDC deployments. Admins see readiness, the operator's
// approved model and prices, usage, reserved (held) cost, remaining budget,
// actionable blockers, the feature switches, the emergency pause and the
// knowledge approvals. Every action is re-checked on the server; pricing and
// caps can only be changed by the operator in the database.

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2, PauseCircle, PlayCircle, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useKareOpsPolicy } from "@/hooks/use-kareops-policy";

type Feature = "reply_suggestion" | "rewrite" | "translate";
type Category = "faq" | "business_hours" | "services" | "booking_policy";

interface Approval {
  provider: string; model: string; enabled: boolean; paused: boolean; expired: boolean; execution_mode: string;
  has_data_processing_ref: boolean; approval_ref: string; currency: string; input_micros_per_mtok: number;
  output_micros_per_mtok: number; max_input_tokens: number; max_output_tokens: number; features: string[]; expires_at: string;
  daily_micros: number; monthly_micros: number; daily_tokens: number; monthly_tokens: number;
  daily_micros_used: number; monthly_micros_used: number; daily_tokens_used: number; monthly_tokens_used: number;
  held_micros: number; unresolved: number; unknown: number; attempts: number;
  daily_micros_remaining: number; monthly_micros_remaining: number;
}
interface Overview {
  deployment: { enabled: boolean; execution: string | null; paused: boolean; productionBlocked: boolean; timeoutMs: number; reason: string | null };
  policy: { external_ai_enabled: boolean };
  config: { configured: boolean; provider: string | null; model: string | null; active: boolean; has_key: boolean; provider_supported: boolean };
  settings: ({ paused: boolean; paused_at: string | null } & Record<Feature, boolean>) | null;
  approvals: Approval[] | null;
  knowledge: { approved: number; stale: number; documents: { id: string; title: string; category: Category | null; approved_at: string | null; stale: boolean }[] } | null;
  features: Record<Feature, boolean>;
  blockers: { code: string; message: string }[];
}

const FEATURES: { key: Feature; label: string; help: string }[] = [
  { key: "reply_suggestion", label: "Reply suggestions", help: "Drafts the next reply from the last few text messages and approved clinic knowledge." },
  { key: "rewrite", label: "Rewrite staff text", help: "Improves the wording of the message a staff member typed." },
  { key: "translate", label: "Translate staff text", help: "Translates the staff message into English, Hindi or Telugu." },
];
const CATEGORIES: [Category, string][] = [["faq", "FAQ"], ["business_hours", "Business hours"], ["services", "Services"], ["booking_policy", "Booking policy"]];
const money = (micros: number, currency: string) => `${(micros / 1_000_000).toFixed(4)} ${currency}`;

export function SdcAiAssistPanel() {
  const { view, refresh: reloadPolicy } = useKareOpsPolicy();
  const isSdc = Boolean(view?.outbound_messaging?.deployment);
  const canManage = view?.can_manage === true;
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [categories, setCategories] = useState<Record<string, Category>>({});

  const load = useCallback(() => fetch("/api/sdc/ai-assist", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((body) => setOverview(body?.overview ?? null))
    .catch(() => setOverview(null)), []);
  useEffect(() => { if (isSdc && canManage) void load(); }, [isSdc, canManage, load]);

  async function call(label: string, url: string, method: string, body: Record<string, unknown>, success: string) {
    setBusy(label);
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => null);
      if (!res.ok) { toast.error(json?.error ?? `Request failed (${res.status}).`); return; }
      toast.success(success);
      if (json?.overview) setOverview(json.overview); else await load();
      void reloadPolicy();
    } finally {
      setBusy(null);
    }
  }

  if (!isSdc || !canManage || !overview) return null;
  const { deployment, settings, config } = overview;
  const approval = overview.approvals?.find((row) => row.provider === config.provider) ?? null;
  const paused = settings?.paused === true;

  return (
    <section className="mb-6 space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 text-primary" />
          <div>
            <h2 className="text-sm font-semibold text-foreground">Guarded AI drafts</h2>
            <p className="text-xs text-muted-foreground">
              Staff ask for a draft, review and edit it, and send it themselves. AI never sends a message, sees clinical records or acts on its own.
              Execution: <span className="font-medium text-foreground">{deployment.execution ?? "off"}</span>
              {deployment.execution === "mock" && " (no provider request is made)"}. Production execution is blocked.
            </p>
          </div>
        </div>
        {settings && (
          <Button
            size="sm"
            variant={paused ? "outline" : "destructive"}
            disabled={busy !== null}
            onClick={() => call("pause", "/api/sdc/ai-assist", "PUT", { paused: !paused },
              paused ? "AI assistance resumed." : "AI assistance paused for this clinic.")}
          >
            {busy === "pause" ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : paused ? <PlayCircle className="mr-1 h-4 w-4" /> : <PauseCircle className="mr-1 h-4 w-4" />}
            {paused ? "Resume AI assistance" : "Emergency pause"}
          </Button>
        )}
      </div>

      {overview.blockers.length > 0 ? (
        <ul className="space-y-1 text-xs text-amber-300">
          {overview.blockers.map((blocker) => <li key={blocker.code}>Action needed: {blocker.message}</li>)}
        </ul>
      ) : (
        <p className="text-xs text-emerald-300">Ready: drafts can be requested within the approved budget.</p>
      )}

      {settings && (
        <div className="grid gap-3 sm:grid-cols-3">
          {FEATURES.map(({ key, label, help }) => (
            <div key={key} className="flex items-start justify-between gap-3 rounded border border-border p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{label}</p>
                <p className="text-xs text-muted-foreground">{help}</p>
                <p className={`mt-1 text-[11px] ${overview.features[key] ? "text-emerald-300" : "text-muted-foreground"}`}>
                  {overview.features[key] ? "Available" : approval && !approval.features.includes(key) ? "Not in the operator approval" : "Unavailable"}
                </p>
              </div>
              <Switch
                checked={settings[key]}
                disabled={busy !== null}
                aria-label={label}
                onCheckedChange={(checked: boolean) => void call(`feature:${key}`, "/api/sdc/ai-assist", "PUT", { [key]: checked }, "AI setting saved.")}
              />
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-3 text-xs sm:grid-cols-2">
        <div className="rounded border border-border p-3">
          <h3 className="mb-1 font-medium text-foreground">Approved model</h3>
          {approval ? (
            <ul className="space-y-0.5 text-muted-foreground">
              <li>{approval.provider} · {approval.model} · {approval.execution_mode}{approval.enabled ? "" : " · disabled"}{approval.paused ? " · paused by operator" : ""}{approval.expired ? " · expired" : ""}</li>
              <li>Price per 1M tokens: input {money(approval.input_micros_per_mtok, approval.currency)}, output {money(approval.output_micros_per_mtok, approval.currency)}</li>
              <li>Limits per request: {approval.max_input_tokens} input, {approval.max_output_tokens} output tokens · timeout {Math.round(deployment.timeoutMs / 1000)} s</li>
              <li>Approval {approval.approval_ref} · expires {new Date(approval.expires_at).toLocaleString()}</li>
            </ul>
          ) : (
            <p className="text-muted-foreground">
              {config.configured ? `No operator approval for ${config.provider ?? "this provider"}.` : "No AI provider configured."} The configured model is {config.model ?? "not set"}.
            </p>
          )}
        </div>
        <div className="rounded border border-border p-3">
          <h3 className="mb-1 font-medium text-foreground">Budget (India time)</h3>
          {approval ? (
            <ul className="space-y-0.5 text-muted-foreground">
              <li>Today: {money(approval.daily_micros_used, approval.currency)} of {money(approval.daily_micros, approval.currency)} · {approval.daily_tokens_used} of {approval.daily_tokens} tokens</li>
              <li>This month: {money(approval.monthly_micros_used, approval.currency)} of {money(approval.monthly_micros, approval.currency)} · {approval.monthly_tokens_used} of {approval.monthly_tokens} tokens</li>
              <li>Remaining: {money(approval.daily_micros_remaining, approval.currency)} today, {money(approval.monthly_micros_remaining, approval.currency)} this month</li>
              <li>Reserved (held): {money(approval.held_micros, approval.currency)} over {approval.unresolved} request(s){approval.unknown > 0 && <span className="text-amber-300"> · {approval.unknown} unknown outcome(s) awaiting operator reconciliation</span>}</li>
            </ul>
          ) : (
            <p className="text-muted-foreground">No budget until the operator records an approval.</p>
          )}
        </div>
      </div>

      {overview.knowledge && overview.knowledge.documents.length > 0 && (
        <div className="space-y-1 text-xs">
          <h3 className="font-medium text-foreground">Approved clinic knowledge ({overview.knowledge.approved} approved{overview.knowledge.stale > 0 ? `, ${overview.knowledge.stale} changed since approval` : ""})</h3>
          <p className="text-muted-foreground">Approve only non-clinical clinic information: FAQs, business hours, services and booking policy. Never patient, treatment, prescription or invoice details. Editing a document removes it from drafts until it is approved again.</p>
          <ul className="space-y-1">
            {overview.knowledge.documents.map((doc) => {
              const chosen = categories[doc.id] ?? doc.category ?? "faq";
              return (
                <li key={doc.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-foreground">{doc.title}</span>
                  <span className={doc.stale ? "text-amber-300" : doc.category ? "text-emerald-300" : "text-muted-foreground"}>
                    {doc.stale ? "changed, re-approve" : doc.category ? `approved as ${CATEGORIES.find(([c]) => c === doc.category)?.[1]}` : "not approved"}
                  </span>
                  <select
                    aria-label={`Category for ${doc.title}`}
                    value={chosen}
                    disabled={busy !== null}
                    onChange={(e) => setCategories({ ...categories, [doc.id]: e.target.value as Category })}
                    className="rounded border border-border bg-muted px-1.5 py-0.5 text-xs"
                  >
                    {CATEGORIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  <Button size="sm" variant="outline" disabled={busy !== null}
                    onClick={() => call(`approve:${doc.id}`, "/api/sdc/ai-assist/knowledge", "POST", { document_id: doc.id, category: chosen }, "Knowledge approved for drafts.")}>
                    Approve
                  </Button>
                  {doc.category && (
                    <Button size="sm" variant="ghost" disabled={busy !== null}
                      onClick={() => call(`revoke:${doc.id}`, "/api/sdc/ai-assist/knowledge", "DELETE", { document_id: doc.id }, "Approval removed.")}>
                      Revoke
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
