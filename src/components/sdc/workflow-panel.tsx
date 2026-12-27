"use client"

// KareOps Connect (SDC Phase 9E) — published-workflow lifecycle for one
// automation (publish, retire, preview, versions, runs) and the account's
// emergency pause. Shown only on an SDC deployment. The builder remains
// the draft; only a published, immutable version is ever executed, and
// only when SDC_WORKFLOW_AUTOMATION is on. Every action is re-checked on
// the server (publish/retire/pause need admin).

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { GitCommitHorizontal, Loader2, PauseCircle, PlayCircle } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useKareOpsPolicy } from "@/hooks/use-kareops-policy"

interface Issue { path?: string; message?: string }
interface Version { id: string; version: number; status: string; published_at: string | null; retired_at?: string | null }
interface WorkflowStateView {
  runtime: boolean
  current: Version | null
  versions: Version[]
  draft: { valid: boolean; issues: Issue[]; matches_published: boolean }
}
interface RunView {
  id: string
  status: string
  end_reason: string | null
  steps_executed: number
  messages_sent: number
  created_at: string
  run_at: string | null
  version: { version: number } | null
  contact: { name: string | null } | null
}
interface PreviewStep { node: string; type: string; outcome: string }

const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : "—")

async function call<T>(url: string, init?: RequestInit): Promise<{ ok: true; body: T } | { ok: false; error: string; issues?: Issue[] }> {
  try {
    const res = await fetch(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } })
    const body = await res.json().catch(() => null)
    if (!res.ok) return { ok: false, error: body?.error ?? `Request failed (${res.status}).`, issues: body?.issues }
    return { ok: true, body: body as T }
  } catch {
    return { ok: false, error: "The request could not be completed." }
  }
}

export function useSdcDeployment(): boolean {
  const { view } = useKareOpsPolicy()
  return Boolean(view?.outbound_messaging?.deployment)
}

export function SdcWorkflowSheet({ automationId }: { automationId: string }) {
  const { view } = useKareOpsPolicy()
  const canManage = view?.can_manage === true
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<WorkflowStateView | null>(null)
  const [runs, setRuns] = useState<RunView[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [sample, setSample] = useState("")
  const [preview, setPreview] = useState<{ source: string; steps: PreviewStep[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  // State is set only in the fetch's callback, never synchronously in the effect.
  const load = useCallback(() => Promise.all([
    call<WorkflowStateView>(`/api/sdc/workflows/${automationId}`),
    call<{ runs: RunView[] }>(`/api/sdc/workflows/${automationId}/runs`),
  ]).then(([s, r]) => {
    if (s.ok) { setState(s.body); setError(null) } else setError(s.error)
    if (r.ok) setRuns(r.body.runs)
  }), [automationId])

  useEffect(() => { if (open) void load() }, [open, load])

  async function act(action: "publish" | "retire") {
    setBusy(action)
    const res = await call<{ unchanged?: boolean; retired?: number; cancelled?: number }>(`/api/sdc/workflows/${automationId}`, {
      method: "POST", body: JSON.stringify({ action }),
    })
    setBusy(null)
    if (!res.ok) {
      toast.error(res.issues?.[0]?.message ?? res.error)
      return
    }
    if (action === "publish") toast.success(res.body.unchanged ? "The published version already matches the saved draft." : "Published a new workflow version.")
    else toast.success(`Retired. ${res.body.cancelled ?? 0} pending run(s) cancelled.`)
    void load()
  }

  async function runPreview() {
    setBusy("preview")
    const res = await call<{ source: string; steps: PreviewStep[] }>(`/api/sdc/workflows/${automationId}`, {
      method: "POST", body: JSON.stringify({ action: "preview", sample: { message_text: sample } }),
    })
    setBusy(null)
    if (!res.ok) { toast.error(res.issues?.[0]?.message ?? res.error); return }
    setPreview(res.body)
  }

  return (
    <>
    <Button variant="outline" className="flex-shrink-0" onClick={() => setOpen(true)} aria-label="Published workflow">
      <GitCommitHorizontal className="h-4 w-4" />
      <span className="hidden sm:inline">Workflow</span>
    </Button>
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Published workflow</SheetTitle>
          <SheetDescription>
            Only a published version runs, and only while workflow automation is on for this deployment. Save the builder before publishing: the saved draft is what gets published.
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-6 text-sm">
          {error && <p className="text-red-400">{error}</p>}
          {!state && !error && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          {state && (
            <>
              <section className="space-y-1">
                <p>Runtime: <strong>{state.runtime ? "on" : "off (nothing runs)"}</strong></p>
                <p>
                  Live version: <strong>{state.current ? `v${state.current.version}` : "none"}</strong>
                  {state.current && ` · published ${when(state.current.published_at)}`}
                </p>
                <p>
                  Saved draft: <strong>{state.draft.valid ? (state.draft.matches_published ? "matches the live version" : "valid, not published") : "has problems"}</strong>
                </p>
                {!state.draft.valid && (
                  <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-300">
                    {state.draft.issues.slice(0, 10).map((issue, i) => (
                      <li key={i}>{issue.message}{issue.path ? ` (${issue.path})` : ""}</li>
                    ))}
                  </ul>
                )}
              </section>
              {canManage && (
                <section className="flex gap-2">
                  <Button onClick={() => act("publish")} disabled={busy !== null || !state.draft.valid}>
                    {busy === "publish" && <Loader2 className="h-4 w-4 animate-spin" />}Publish
                  </Button>
                  <Button variant="outline" onClick={() => act("retire")} disabled={busy !== null || !state.current}>
                    {busy === "retire" && <Loader2 className="h-4 w-4 animate-spin" />}Retire
                  </Button>
                </section>
              )}
              <section className="space-y-2">
                <h3 className="font-medium">Preview (no messages, no changes)</h3>
                <div className="flex gap-2">
                  <Input value={sample} onChange={(e) => setSample(e.target.value)} placeholder="Sample inbound message" className="bg-muted" />
                  <Button variant="outline" onClick={runPreview} disabled={busy !== null}>Run</Button>
                </div>
                {preview && (
                  <ol className="list-decimal space-y-0.5 pl-5 text-xs text-muted-foreground">
                    <li className="list-none -ml-5 text-[11px] uppercase">From the {preview.source} version</li>
                    {preview.steps.map((step, i) => <li key={i}>{step.type}: {step.outcome}</li>)}
                  </ol>
                )}
              </section>
              <section className="space-y-1">
                <h3 className="font-medium">Versions</h3>
                {state.versions.length === 0 && <p className="text-xs text-muted-foreground">Never published.</p>}
                <ul className="space-y-0.5 text-xs text-muted-foreground">
                  {state.versions.map((v) => <li key={v.id}>v{v.version} · {v.status} · {when(v.published_at)}</li>)}
                </ul>
              </section>
              <section className="space-y-1">
                <div className="flex items-center justify-between">
                  <h3 className="font-medium">Recent runs</h3>
                  <Button variant="ghost" size="sm" onClick={() => void load()}>Refresh</Button>
                </div>
                {runs.length === 0 && <p className="text-xs text-muted-foreground">No runs yet.</p>}
                <ul className="space-y-1 text-xs">
                  {runs.map((run) => (
                    <li key={run.id} className="rounded border border-border px-2 py-1">
                      <span className="font-medium">{run.status}</span>
                      {run.end_reason && <span className="text-muted-foreground"> · {run.end_reason}</span>}
                      <div className="text-muted-foreground">
                        {run.contact?.name ?? "Contact"} · v{run.version?.version ?? "?"} · {run.steps_executed} step(s), {run.messages_sent} message(s) · {when(run.created_at)}
                        {run.status === "waiting" && ` · resumes ${when(run.run_at)}`}
                      </div>
                    </li>
                  ))}
                </ul>
                {runs.some((run) => run.status === "unknown") && (
                  <p className="text-[11px] text-amber-300">
                    An unknown outcome means a message may have been delivered. It is never resent automatically; check the conversation.
                  </p>
                )}
              </section>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
    </>
  )
}

export function SdcWorkflowPauseCard() {
  const { view } = useKareOpsPolicy()
  const canManage = view?.can_manage === true
  const [state, setState] = useState<{ runtime: boolean; available: boolean; paused?: boolean; paused_at?: string | null; reason?: string | null } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => call<typeof state>("/api/sdc/workflows/controls").then((res) => { if (res.ok) setState(res.body) }), [])
  useEffect(() => { void load() }, [load])

  async function toggle(paused: boolean) {
    setBusy(true)
    const res = await call<{ paused: boolean; cancelled: number }>("/api/sdc/workflows/controls", {
      method: "PUT", body: JSON.stringify({ paused, reason: paused ? "Paused from the automations page" : null }),
    })
    setBusy(false)
    if (!res.ok) { toast.error(res.error); return }
    toast.success(paused ? `Workflows paused. ${res.body.cancelled} pending run(s) cancelled.` : "Workflows resumed for new events.")
    void load()
  }

  if (!state) return null
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm">
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          Published workflows: {!state.runtime ? "off on this deployment" : state.paused ? "paused" : "running"}
        </p>
        <p className="text-xs text-muted-foreground">
          {state.paused
            ? `Paused ${when(state.paused_at)}. Pending runs were cancelled and are not sent later.`
            : "Pausing stops every workflow immediately, before its next message, and cancels pending runs."}
        </p>
      </div>
      {canManage && state.available && (
        <Button variant={state.paused ? "default" : "outline"} onClick={() => toggle(!state.paused)} disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : state.paused ? <PlayCircle className="h-4 w-4" /> : <PauseCircle className="h-4 w-4" />}
          {state.paused ? "Resume" : "Pause all"}
        </Button>
      )}
    </div>
  )
}
