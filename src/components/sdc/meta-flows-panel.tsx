"use client"

// KareOps Connect (SDC Phase 9F) — Meta-native WhatsApp Forms (Meta Flows).
//
// Distinct from the internal chatbot Flows listed on this page: a Meta
// Flow is a form Meta renders inside WhatsApp, built and published by the
// operator in Meta's Flow Builder. Connect records its id, syncs Meta's
// metadata read-only, and publishes a version for use only when Meta
// reports it PUBLISHED, error-free, on this deployment's endpoint URI.
// Admin only; every action is re-checked on the server.

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { ClipboardList, Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useKareOpsPolicy } from "@/hooks/use-kareops-policy"

interface Readiness {
  switch_on: boolean
  sending_ready: boolean
  private_keys: number
  private_key_error: string | null
  token_secret: boolean
  dental_origin: string | null
  endpoint_uri: string | null
}
interface Definition {
  id: string
  version: number
  meta_flow_id: string
  status: "draft" | "published" | "retired"
  cta: string
  body_text: string
  meta_status: string | null
  meta_validation_errors: unknown
  meta_endpoint_uri: string | null
  meta_synced_at: string | null
  published_at: string | null
}
interface Session { id: string; definition_id: string; status: string; screen: string | null; failure_code: string | null; created_at: string; expires_at: string }
interface ResponseRow { session_id: string; kind: string; action: string | null; screen: string | null; outcome: string; code: string | null; created_at: string }
interface Listing { readiness: Readiness; definitions: Definition[]; sessions: Session[]; responses: ResponseRow[] }

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—")
const errorCount = (value: unknown) => (typeof value === "number" ? value : Array.isArray(value) ? value.length : 0)

export function SdcMetaFlowsPanel() {
  const { view } = useKareOpsPolicy()
  const isSdc = Boolean(view?.outbound_messaging?.deployment)
  const canManage = view?.can_manage === true
  const [listing, setListing] = useState<Listing | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [form, setForm] = useState({ meta_flow_id: "", cta: "Request appointment", body_text: "Tap below to request an appointment. The clinic will confirm it." })

  const load = useCallback(async () => {
    const res = await fetch("/api/sdc/meta-flows", { cache: "no-store" }).catch(() => null)
    if (res?.ok) setListing(await res.json())
  }, [])
  useEffect(() => { if (isSdc && canManage) void load() }, [isSdc, canManage, load])

  async function post(url: string, body: Record<string, unknown>, label: string, success: string) {
    setBusy(label)
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const json = await res.json().catch(() => null)
      if (!res.ok) { toast.error(json?.error ?? `Request failed (${res.status}).`); return }
      toast.success(success)
      void load()
    } finally {
      setBusy(null)
    }
  }

  if (!isSdc || !canManage || !listing) return null
  const r = listing.readiness
  const checks: [string, boolean, string?][] = [
    ["Deployment switch SDC_META_FLOWS", r.switch_on],
    ["Sending ready (acceptance mode and budget)", r.sending_ready],
    ["Flow private key", r.private_keys > 0, r.private_key_error ?? (r.private_keys > 1 ? `${r.private_keys} keys (rotation)` : undefined)],
    ["Flow session secret", r.token_secret],
    ["Dental booking origin", Boolean(r.dental_origin), r.dental_origin ?? undefined],
  ]

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4">
      <div className="flex items-start gap-3">
        <ClipboardList className="mt-0.5 h-5 w-5 text-primary" />
        <div>
          <h2 className="text-sm font-semibold text-foreground">WhatsApp forms (Meta Flows)</h2>
          <p className="text-xs text-muted-foreground">
            The appointment request form is built and published by the operator in Meta. It is separate from the chatbot flows below. Every request it creates waits for clinic approval in Dental.
          </p>
        </div>
      </div>

      <ul className="grid gap-1 text-xs sm:grid-cols-2">
        {checks.map(([label, ok, detail]) => (
          <li key={label} className={ok ? "text-emerald-300" : "text-amber-300"}>
            {ok ? "Ready" : "Missing"}: {label}{detail ? ` — ${detail}` : ""}
          </li>
        ))}
        <li className="text-muted-foreground sm:col-span-2">Endpoint URI for Meta: <code>{r.endpoint_uri ?? "set NEXT_PUBLIC_SITE_URL (https)"}</code></li>
      </ul>

      <div className="grid gap-2 sm:grid-cols-[1fr_1fr]">
        <Input placeholder="Meta Flow id (numeric)" value={form.meta_flow_id} onChange={(e) => setForm({ ...form, meta_flow_id: e.target.value })} className="bg-muted" />
        <Input placeholder="Button text (max 30)" maxLength={30} value={form.cta} onChange={(e) => setForm({ ...form, cta: e.target.value })} className="bg-muted" />
        <Textarea placeholder="Message text" maxLength={1024} value={form.body_text} onChange={(e) => setForm({ ...form, body_text: e.target.value })} className="min-h-16 bg-muted sm:col-span-2" />
        <div className="sm:col-span-2">
          <Button
            variant="outline"
            disabled={busy !== null}
            onClick={() => post("/api/sdc/meta-flows", { flow_kind: "appointment_request", ...form }, "create", "Draft saved. Sync it with Meta, then publish.")}
          >
            {busy === "create" && <Loader2 className="h-4 w-4 animate-spin" />}Save draft version
          </Button>
        </div>
      </div>

      {listing.definitions.length > 0 && (
        <ul className="space-y-2 text-xs">
          {listing.definitions.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-foreground">v{d.version} · {d.status} · Meta {d.meta_flow_id}</p>
                <p className="text-muted-foreground">
                  Meta: {d.meta_status ?? "not synced"}{d.meta_synced_at ? ` (${when(d.meta_synced_at)})` : ""}
                  {errorCount(d.meta_validation_errors) > 0 && ` · ${errorCount(d.meta_validation_errors)} validation error(s)`}
                  {d.meta_endpoint_uri && r.endpoint_uri && d.meta_endpoint_uri !== r.endpoint_uri && " · endpoint URI differs"}
                </p>
                <p className="truncate text-muted-foreground">“{d.cta}” — {d.body_text}</p>
              </div>
              {d.status !== "retired" && (
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => post(`/api/sdc/meta-flows/${d.id}`, { action: "sync" }, `sync:${d.id}`, "Metadata refreshed from Meta.")}>Sync</Button>
              )}
              {d.status === "draft" && (
                <Button size="sm" disabled={busy !== null} onClick={() => post(`/api/sdc/meta-flows/${d.id}`, { action: "publish" }, `publish:${d.id}`, "Published for use in WhatsApp.")}>Publish</Button>
              )}
              {d.status !== "retired" && (
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => post(`/api/sdc/meta-flows/${d.id}`, { action: "retire" }, `retire:${d.id}`, "Retired. Open forms were cancelled.")}>Retire</Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {listing.sessions.length > 0 && (
        <div className="space-y-1 text-xs">
          <h3 className="font-medium text-foreground">Recent forms</h3>
          <ul className="space-y-1">
            {listing.sessions.map((s) => {
              const events = listing.responses.filter((row) => row.session_id === s.id).slice(0, 4)
              return (
                <li key={s.id} className="rounded border border-border px-3 py-1.5 text-muted-foreground">
                  <span className="font-medium text-foreground">{s.status}</span>
                  {s.screen && ` · ${s.screen}`}
                  {s.failure_code && <span className="text-amber-300"> · {s.failure_code}</span>}
                  {` · sent ${when(s.created_at)} · expires ${when(s.expires_at)}`}
                  {events.length > 0 && (
                    <div className="text-[11px]">
                      {events.map((e) => `${e.action ?? e.kind}${e.screen ? `@${e.screen}` : ""} → ${e.outcome}${e.code ? ` (${e.code})` : ""}`).join(" · ")}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </section>
  )
}
