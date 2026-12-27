"use client";

// KareOps Connect (SDC Phase 9H) — guarded marketing campaigns on the broadcasts page of SDC deployments.
// Draft → preview (audience with exclusions by reason, template, maximum spend) → explicit admin approval →
// schedule or start → progress and budget. Every action is re-checked on the server; prices, ceilings and
// per-campaign maximums are set only by the operator in the database. No recipient contact data is shown.

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2, Megaphone, PauseCircle, PlayCircle, Plus, Search, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { startVisiblePoll } from "@/lib/visible-poll";

type Status = "draft" | "approved" | "scheduled" | "running" | "paused" | "completed" | "cancelled";
interface Audience { type: "all" | "tags"; tag_ids: string[]; exclude_tag_ids: string[] }
interface Campaign {
  id: string; name: string; status: Status; revision: number; template_name: string; template_language: string;
  template_content_hash: string | null; variables: string[]; audience: Audience; spend_limit_micros: number | null;
  scheduled_at: string | null; execution: "simulation" | "live" | null; eligible_count: number | null;
  max_spend_micros: number | null; unit_micros: number | null; approved_at: string | null; pause_reason: string | null;
  started_at: string | null; completed_at: string | null; cancelled_at: string | null; created_at: string;
}
interface ListBody {
  can_edit: boolean; can_manage: boolean; clinic_opt_in: boolean; available: boolean;
  deployment: { enabled: boolean; execution: "simulation" | "live" | null; paused: boolean; reason: string | null };
  settings: { paused: boolean; segment_tag_ids: string[]; frequency_days: number } | null;
  campaigns: Campaign[];
  templates: { name: string; language: string; status: string | null; body: string | null; allowlisted: boolean }[];
  segments: { id: string; name: string }[];
  tags: { id: string; name: string; clinical: boolean }[];
}
interface Preview {
  revision: number;
  template: { name: string; language: string; category: string | null; header: string | null; body: string | null; footer: string | null;
    buttons: { type: string; text: string }[]; content_hash: string | null; rendered_body: string | null };
  audience: { eligible_count: number; considered: number; exclusions: Record<string, number>; audience_hash: string | null };
  spend: { execution: "simulation" | "live" | null; unit_micros: number | null; max_spend_micros: number | null; spend_limit_micros: number | null;
    campaign_limit_micros: number | null; daily_remaining_micros: number | null; monthly_remaining_micros: number | null; rate_card_ref: string | null };
  blockers: { code: string; message: string }[];
}
interface Detail {
  campaign: Campaign;
  progress: Record<string, number> & { total: number; reasons: Record<string, number> };
  budget: { execution: string | null; max_spend_micros: number | null; held_micros: number; hold_active: boolean; hold_released_reason: string | null;
    reserved_micros: number; settled_micros: number; remaining_micros: number; unconfirmed_attempts: number };
}
interface ConsentRow { id: string; name: string | null; phone_last4: string; whatsapp: string | null; marketing: string | null }

const REASONS: Record<string, string> = {
  contact_missing: "Contact deleted", invalid_phone: "No valid number", whatsapp_opted_out: "WhatsApp STOP",
  marketing_opted_out: "Opted out of promotions", no_marketing_consent: "No marketing consent", no_whatsapp_opt_in: "No WhatsApp opt-in",
  excluded_segment: "Excluded segment", not_in_segment: "No longer in segment", not_test_recipient: "Not an approved test number",
  frequency_cap: "Messaged by a recent campaign", duplicate_phone: "Duplicate number", phone_changed: "Number changed since approval",
  campaign_cancelled: "Campaign cancelled", outcome_unknown: "Outcome unknown (never resent)", meta_rejected: "Rejected by WhatsApp",
  meta_failed: "Delivery failed",
};
const OPTED_OUT = ["whatsapp_opted_out", "marketing_opted_out", "no_marketing_consent"];
const inr = (micros: number | null | undefined) => (micros == null ? "—" : `₹${(micros / 1_000_000).toFixed(2)}`);
const STATUS_STYLE: Record<Status, string> = {
  draft: "text-muted-foreground", approved: "text-sky-300", scheduled: "text-sky-300", running: "text-emerald-300",
  paused: "text-amber-300", completed: "text-foreground", cancelled: "text-muted-foreground",
};
const variableCount = (body: string | null | undefined) => Math.max(0, ...[...String(body ?? "").matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])));

async function send(url: string, method: string, body?: unknown): Promise<{ ok: boolean; json: Record<string, unknown> | null }> {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) toast.error(String(json?.error ?? `Request failed (${res.status}).`));
  return { ok: res.ok, json };
}

export function SdcCampaigns() {
  const [list, setList] = useState<ListBody | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Campaign | "new" | null>(null);

  const load = useCallback(() => fetch("/api/sdc/campaigns", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() as Promise<ListBody> : Promise.reject(new Error("unavailable"))))
    .then((body) => { setList(body); setFailed(false); })
    .catch(() => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <p className="text-sm text-red-400">Campaigns could not be loaded.</p>;
  if (!list) return <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>;

  const { deployment } = list;
  return (
    <div className="space-y-6">
      <section className="space-y-2 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <ShieldCheck className="mt-0.5 h-5 w-5 text-primary" />
            <div>
              <h1 className="text-lg font-semibold text-foreground">Marketing campaigns</h1>
              <p className="text-xs text-muted-foreground">
                Only contacts with explicit marketing consent, an allowlisted Meta-approved marketing template, an admin-approved audience and
                maximum spend. Stage: <span className="font-medium text-foreground">{deployment.execution ?? "off"}</span>
                {deployment.execution === "simulation" && " (no WhatsApp message is sent and nothing is charged)"}. Production is blocked.
              </p>
            </div>
          </div>
          {list.can_edit && list.available && (
            <Button size="sm" onClick={() => { setEditing("new"); setSelected(null); }} disabled={!deployment.enabled}>
              <Plus className="mr-1 h-4 w-4" /> New campaign
            </Button>
          )}
        </div>
        {!deployment.enabled && <p className="text-xs text-amber-300">{deployment.reason}</p>}
        {deployment.paused && <p className="text-xs text-amber-300">Paused deployment-wide by the operator (SDC_MARKETING_PAUSED): nothing starts or sends.</p>}
        {!list.clinic_opt_in && <p className="text-xs text-amber-300">Marketing is not switched on for this clinic. An admin can enable it in the KareOps policy settings.</p>}
        {!list.available && <p className="text-xs text-amber-300">Campaign storage is unavailable. The operator must apply sdc_011.</p>}
      </section>

      {list.can_manage && list.settings && <CampaignSettings list={list} onSaved={load} />}

      {editing && (
        <CampaignEditor list={list} campaign={editing === "new" ? null : editing}
          onDone={(id) => { setEditing(null); if (id) setSelected(id); void load(); }} />
      )}

      {selected && !editing && (
        <CampaignDetail key={selected} id={selected} canEdit={list.can_edit} canManage={list.can_manage} segments={list.segments}
          onEdit={(campaign) => setEditing(campaign)} onChanged={load} onClose={() => setSelected(null)} />
      )}

      <section className="rounded-lg border border-border bg-card">
        {list.campaigns.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center">
            <Megaphone className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">No campaigns yet.</p>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow><TableHead>Name</TableHead><TableHead>Status</TableHead><TableHead>Template</TableHead><TableHead>Recipients</TableHead><TableHead>Max spend</TableHead><TableHead>Created</TableHead></TableRow>
            </TableHeader>
            <TableBody>
              {list.campaigns.map((campaign) => (
                <TableRow key={campaign.id} className="cursor-pointer" onClick={() => { setSelected(campaign.id); setEditing(null); }}>
                  <TableCell className="font-medium">{campaign.name}</TableCell>
                  <TableCell className={STATUS_STYLE[campaign.status]}>{campaign.status}{campaign.pause_reason ? ` · ${campaign.pause_reason.replaceAll("_", " ")}` : ""}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{campaign.template_name} · {campaign.template_language}</TableCell>
                  <TableCell>{campaign.eligible_count ?? "—"}</TableCell>
                  <TableCell>{campaign.execution === "live" ? inr(campaign.max_spend_micros) : campaign.execution === "simulation" ? "simulation" : "—"}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{new Date(campaign.created_at).toLocaleString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      {list.can_manage && list.available && <MarketingConsent />}
    </div>
  );
}

function CampaignSettings({ list, onSaved }: { list: ListBody; onSaved: () => Promise<void> }) {
  const settings = list.settings!;
  const [busy, setBusy] = useState(false);
  const [segments, setSegments] = useState<string[]>(settings.segment_tag_ids);
  const [days, setDays] = useState(String(settings.frequency_days));
  async function save(patch: Record<string, unknown>, message: string) {
    setBusy(true);
    try { if ((await send("/api/sdc/campaigns/settings", "PUT", patch)).ok) { toast.success(message); await onSaved(); } } finally { setBusy(false); }
  }
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">Campaign settings</h2>
        <Button size="sm" variant={settings.paused ? "outline" : "destructive"} disabled={busy}
          onClick={() => save({ paused: !settings.paused }, settings.paused ? "Campaigns resumed." : "All campaigns paused for this clinic.")}>
          {settings.paused ? <PlayCircle className="mr-1 h-4 w-4" /> : <PauseCircle className="mr-1 h-4 w-4" />}
          {settings.paused ? "Resume campaigns" : "Emergency pause"}
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <p className="font-medium text-foreground">Approved marketing segments</p>
          <p className="text-muted-foreground">Only non-clinical tags. Tags naming treatments, conditions or other health information can never segment marketing.</p>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {list.tags.map((tag) => (
              <label key={tag.id} className={`flex items-center gap-2 ${tag.clinical ? "text-muted-foreground line-through" : "text-foreground"}`}>
                <input type="checkbox" disabled={tag.clinical || busy} checked={segments.includes(tag.id)}
                  onChange={(e) => setSegments(e.target.checked ? [...segments, tag.id] : segments.filter((id) => id !== tag.id))} />
                {tag.name}{tag.clinical && " (clinical, not allowed)"}
              </label>
            ))}
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ segment_tag_ids: segments }, "Segments saved.")}>Save segments</Button>
        </div>
        <div className="space-y-1">
          <p className="font-medium text-foreground">Frequency cap</p>
          <p className="text-muted-foreground">At most one campaign message per contact and number within this many days, across all campaigns.</p>
          <div className="flex items-center gap-2">
            <Input className="w-20" type="number" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} disabled={busy} />
            <span>days</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => save({ frequency_days: Number(days) }, "Frequency cap saved.")}>Save</Button>
          </div>
        </div>
      </div>
    </section>
  );
}

function CampaignEditor({ list, campaign, onDone }: { list: ListBody; campaign: Campaign | null; onDone: (id: string | null) => void }) {
  const allowed = list.templates.filter((row) => row.allowlisted && String(row.status).toUpperCase() === "APPROVED");
  const [name, setName] = useState(campaign?.name ?? "");
  const [template, setTemplate] = useState(campaign ? `${campaign.template_name}:${campaign.template_language}` : allowed[0] ? `${allowed[0].name}:${allowed[0].language}` : "");
  const [values, setValues] = useState<string[]>(campaign?.variables ?? []);
  const [audience, setAudience] = useState<Audience>(campaign?.audience ?? { type: "all", tag_ids: [], exclude_tag_ids: [] });
  const [limit, setLimit] = useState(campaign?.spend_limit_micros ? String(campaign.spend_limit_micros / 1_000_000) : "");
  const [busy, setBusy] = useState(false);
  const chosen = allowed.find((row) => `${row.name}:${row.language}` === template) ?? null;
  const count = variableCount(chosen?.body);
  const toggle = (key: "tag_ids" | "exclude_tag_ids", id: string, on: boolean) =>
    setAudience({ ...audience, [key]: on ? [...audience[key], id] : audience[key].filter((value) => value !== id) });

  async function save() {
    if (!chosen) { toast.error("Choose an allowlisted, approved marketing template."); return; }
    const rupees = limit.trim() ? Number(limit) : null;
    if (rupees !== null && !(rupees > 0)) { toast.error("The spending limit is an amount in rupees."); return; }
    const body = {
      name, template_name: chosen.name, template_language: chosen.language,
      variables: Array.from({ length: count }, (_, i) => values[i] ?? ""),
      audience: audience.type === "all" ? { type: "all", exclude_tag_ids: audience.exclude_tag_ids } : audience,
      spend_limit_micros: rupees === null ? null : Math.round(rupees * 1_000_000),
    };
    setBusy(true);
    try {
      const { ok, json } = await send(campaign ? `/api/sdc/campaigns/${campaign.id}` : "/api/sdc/campaigns", campaign ? "PUT" : "POST", body);
      if (ok) {
        toast.success(campaign && campaign.status !== "draft" ? "Saved. The approval was cleared: review and approve again." : "Draft saved.");
        onDone(String((json?.campaign as Campaign | undefined)?.id ?? campaign?.id ?? ""));
      }
    } finally { setBusy(false); }
  }

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
      <h2 className="text-sm font-semibold text-foreground">{campaign ? "Edit campaign" : "New campaign"}</h2>
      {campaign && campaign.status !== "draft" && <p className="text-amber-300">Saving changes clears the approval and the recipient snapshot.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1"><span className="font-medium text-foreground">Name</span>
          <Input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} disabled={busy} /></label>
        <label className="space-y-1"><span className="font-medium text-foreground">Marketing template</span>
          <select className="w-full rounded border border-border bg-muted px-2 py-1.5" value={template} disabled={busy} onChange={(e) => setTemplate(e.target.value)}>
            {allowed.length === 0 && <option value="">No allowlisted marketing template is synced</option>}
            {allowed.map((row) => <option key={`${row.name}:${row.language}`} value={`${row.name}:${row.language}`}>{row.name} · {row.language}</option>)}
          </select></label>
      </div>
      {chosen?.body && <p className="whitespace-pre-wrap rounded border border-border p-2 text-muted-foreground">{chosen.body}</p>}
      {count > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {Array.from({ length: count }, (_, i) => (
            <label key={i} className="space-y-1"><span className="text-foreground">{`{{${i + 1}}}`} — the same short value for every recipient, no links</span>
              <Input value={values[i] ?? ""} maxLength={60} disabled={busy}
                onChange={(e) => { const next = [...values]; next[i] = e.target.value; setValues(next); }} /></label>
          ))}
        </div>
      )}
      <div className="space-y-1">
        <p className="font-medium text-foreground">Audience</p>
        <label className="mr-4"><input type="radio" checked={audience.type === "all"} onChange={() => setAudience({ ...audience, type: "all", tag_ids: [] })} /> All contacts with marketing consent</label>
        <label><input type="radio" checked={audience.type === "tags"} disabled={list.segments.length === 0} onChange={() => setAudience({ ...audience, type: "tags" })} /> Approved segments</label>
        {list.segments.length > 0 && (
          <div className="grid gap-1 sm:grid-cols-2">
            {list.segments.map((segment) => (
              <div key={segment.id} className="flex items-center gap-3">
                <span className="min-w-0 flex-1 truncate">{segment.name}</span>
                {audience.type === "tags" && <label><input type="checkbox" checked={audience.tag_ids.includes(segment.id)} onChange={(e) => toggle("tag_ids", segment.id, e.target.checked)} /> include</label>}
                <label><input type="checkbox" checked={audience.exclude_tag_ids.includes(segment.id)} onChange={(e) => toggle("exclude_tag_ids", segment.id, e.target.checked)} /> exclude</label>
              </div>
            ))}
          </div>
        )}
      </div>
      <label className="block space-y-1"><span className="font-medium text-foreground">Campaign spending limit (₹, optional, live stage)</span>
        <Input className="w-40" type="number" min={0} step="0.01" value={limit} onChange={(e) => setLimit(e.target.value)} disabled={busy} /></label>
      <div className="flex gap-2">
        <Button size="sm" onClick={save} disabled={busy || !name.trim() || !chosen}>{busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}Save draft</Button>
        <Button size="sm" variant="ghost" onClick={() => onDone(null)} disabled={busy}>Cancel</Button>
      </div>
    </section>
  );
}

function CampaignDetail({ id, canEdit, canManage, segments, onEdit, onChanged, onClose }: {
  id: string; canEdit: boolean; canManage: boolean; segments: ListBody["segments"];
  onEdit: (campaign: Campaign) => void; onChanged: () => Promise<void>; onClose: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [when, setWhen] = useState("");

  const load = useCallback(() => fetch(`/api/sdc/campaigns/${id}`, { cache: "no-store" })
    .then((res) => (res.ok ? res.json() as Promise<Detail> : null))
    .then((body) => { if (body) setDetail(body); })
    .catch(() => undefined), [id]);
  useEffect(() => { void load(); }, [load]);
  const running = detail?.campaign.status === "running";
  useEffect(() => { if (running) return startVisiblePoll(load, 10_000); }, [running, load]);

  async function act(action: string, extra: Record<string, unknown> = {}, message = "Done.") {
    setBusy(action);
    try {
      const { ok, json } = await send(`/api/sdc/campaigns/${id}/actions`, "POST", { action, ...extra });
      if (!ok) return;
      if (action === "preview") { setPreview(json?.preview as Preview); setReviewed(false); return; }
      toast.success(message);
      setPreview(null);
      await Promise.all([load(), onChanged()]);
    } finally { setBusy(null); }
  }
  async function remove() {
    setBusy("delete");
    try { if ((await send(`/api/sdc/campaigns/${id}`, "DELETE")).ok) { toast.success("Draft deleted."); onClose(); await onChanged(); } } finally { setBusy(null); }
  }

  const optedOut = useMemo(() => OPTED_OUT.reduce((sum, key) => sum + (detail?.progress.reasons[key] ?? 0), 0), [detail]);
  if (!detail) return <div className="flex h-32 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>;
  const { campaign, progress, budget } = detail;
  const status = campaign.status;
  const segmentName = (tagId: string) => segments.find((segment) => segment.id === tagId)?.name ?? "segment";
  const button = (action: string, label: string, extra?: Record<string, unknown>, message?: string, variant: "default" | "outline" | "destructive" = "outline") => (
    <Button size="sm" variant={variant} disabled={busy !== null} onClick={() => act(action, extra, message)}>
      {busy === action && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}{label}
    </Button>
  );

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{campaign.name}</h2>
          <p className="text-muted-foreground">
            <span className={STATUS_STYLE[status]}>{status}</span>{campaign.pause_reason && ` · paused: ${campaign.pause_reason.replaceAll("_", " ")}`}
            {" · "}revision {campaign.revision} · {campaign.template_name} ({campaign.template_language})
            {" · "}{campaign.audience.type === "all" ? "all consented contacts" : campaign.audience.tag_ids.map(segmentName).join(", ")}
            {campaign.audience.exclude_tag_ids.length > 0 && ` · excluding ${campaign.audience.exclude_tag_ids.map(segmentName).join(", ")}`}
            {campaign.scheduled_at && status === "scheduled" && ` · starts ${new Date(campaign.scheduled_at).toLocaleString()}`}
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>

      <div className="flex flex-wrap gap-2">
        {canEdit && ["draft", "approved", "scheduled"].includes(status) && <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => onEdit(campaign)}>Edit</Button>}
        {canEdit && status === "draft" && button("preview", "Preview audience and spend")}
        {canEdit && status === "draft" && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={remove}>Delete draft</Button>}
        {canManage && ["approved", "scheduled"].includes(status) && button("start", "Start now", {}, "Campaign started.", "default")}
        {canManage && ["approved", "scheduled"].includes(status) && (
          <span className="flex items-center gap-1">
            <Input type="datetime-local" className="h-8 w-52" value={when} onChange={(e) => setWhen(e.target.value)} />
            {button("schedule", "Schedule", { scheduled_at: when ? new Date(when).toISOString() : null }, "Campaign scheduled.")}
          </span>
        )}
        {canEdit && ["running", "scheduled"].includes(status) && button("pause", "Pause", {}, "Campaign paused.")}
        {canManage && status === "paused" && button("resume", "Resume", {}, "Campaign resumed.", "default")}
        {canManage && status === "running" && button("dispatch", "Send next batch now", {}, "Batch processed.")}
        {canEdit && ["approved", "scheduled", "running", "paused"].includes(status) && button("cancel", "Cancel campaign", {}, "Campaign cancelled.", "destructive")}
      </div>

      {preview && (
        <div className="space-y-3 rounded border border-border p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <h3 className="font-medium text-foreground">Message preview</h3>
              {preview.template.header && <p className="font-semibold text-foreground">{preview.template.header}</p>}
              <p className="whitespace-pre-wrap text-foreground">{preview.template.rendered_body ?? "Template not synced."}</p>
              {preview.template.footer && <p className="text-muted-foreground">{preview.template.footer}</p>}
              {preview.template.buttons.map((b, i) => <p key={i} className="text-sky-300">[{b.text}]</p>)}
              <p className="text-muted-foreground">{preview.template.category} · content {preview.template.content_hash?.slice(0, 12) ?? "—"}</p>
            </div>
            <div className="space-y-1">
              <h3 className="font-medium text-foreground">Audience</h3>
              <p><span className="text-lg font-semibold text-foreground">{preview.audience.eligible_count}</span> eligible recipients (deduplicated by number)</p>
              <ul className="space-y-0.5 text-muted-foreground">
                {Object.entries(preview.audience.exclusions).map(([reason, n]) => <li key={reason}>{n} excluded · {REASONS[reason] ?? reason}</li>)}
              </ul>
              <h3 className="pt-2 font-medium text-foreground">Estimated maximum spend</h3>
              {preview.spend.execution === "live" ? (
                <ul className="space-y-0.5 text-muted-foreground">
                  <li><span className="font-semibold text-foreground">{inr(preview.spend.max_spend_micros)}</span> = {preview.audience.eligible_count} × {inr(preview.spend.unit_micros)} (operator-approved marketing ceiling)</li>
                  <li>Campaign limit {inr(preview.spend.spend_limit_micros)} · per-campaign maximum {inr(preview.spend.campaign_limit_micros)}</li>
                  <li>Sender budget remaining: {inr(preview.spend.daily_remaining_micros)} today, {inr(preview.spend.monthly_remaining_micros)} this month · rate card {preview.spend.rate_card_ref}</li>
                </ul>
              ) : <p className="text-muted-foreground">Simulation: no message is sent and nothing is charged.</p>}
            </div>
          </div>
          {preview.blockers.length > 0 ? (
            <ul className="space-y-1 text-amber-300">{preview.blockers.map((b) => <li key={b.code}>Action needed: {b.message}</li>)}</ul>
          ) : canManage ? (
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-foreground">
                <Switch checked={reviewed} onCheckedChange={(checked: boolean) => setReviewed(checked)} aria-label="Reviewed" />
                I reviewed this message, the {preview.audience.eligible_count} recipients and the maximum spend.
              </label>
              <Button size="sm" disabled={!reviewed || busy !== null} onClick={() => act("approve", {
                revision: preview.revision, template_content_hash: preview.template.content_hash, audience_hash: preview.audience.audience_hash,
                eligible_count: preview.audience.eligible_count, max_spend_micros: preview.spend.max_spend_micros,
              }, "Campaign approved.")}>
                {busy === "approve" && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}Approve campaign
              </Button>
            </div>
          ) : <p className="text-muted-foreground">Ready for an admin to approve.</p>}
        </div>
      )}

      {campaign.approved_at && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded border border-border p-3">
            <h3 className="mb-1 font-medium text-foreground">Progress ({progress.total} recipients)</h3>
            <div className="grid grid-cols-3 gap-1 text-muted-foreground">
              {([["Queued", progress.queued + progress.sending], ["Submitted", progress.submitted], ["Delivered", progress.delivered], ["Read", progress.read],
                ["Failed", progress.failed], ["Opted out", optedOut], ["Skipped (other)", progress.skipped - optedOut], ["Unknown", progress.unknown],
                ["Cancelled", progress.cancelled]] as [string, number][]).map(([label, value]) => (
                <span key={label}><span className={`font-semibold ${label === "Unknown" && value > 0 ? "text-amber-300" : "text-foreground"}`}>{value}</span> {label.toLowerCase()}</span>
              ))}
            </div>
            {Object.keys(progress.reasons).length > 0 && (
              <ul className="mt-2 space-y-0.5 text-muted-foreground">
                {Object.entries(progress.reasons).map(([reason, n]) => <li key={reason}>{n} · {REASONS[reason] ?? reason}</li>)}
              </ul>
            )}
            {progress.unknown > 0 && <p className="mt-1 text-amber-300">Unknown outcomes are never resent; they stay reserved until delivery reconciliation or the operator settles them.</p>}
          </div>
          <div className="rounded border border-border p-3">
            <h3 className="mb-1 font-medium text-foreground">Budget</h3>
            {budget.execution === "live" ? (
              <ul className="space-y-0.5 text-muted-foreground">
                <li>Approved maximum: {inr(budget.max_spend_micros)}</li>
                <li>Held for this campaign: {inr(budget.held_micros)}{budget.hold_active ? "" : budget.hold_released_reason ? ` (released: ${budget.hold_released_reason})` : " (not held yet)"}</li>
                <li>Reserved, awaiting settlement: {inr(budget.reserved_micros)}{budget.unconfirmed_attempts > 0 && ` · ${budget.unconfirmed_attempts} unconfirmed`}</li>
                <li>Settled from Meta billing: {inr(budget.settled_micros)}</li>
                <li>Remaining in the hold: {inr(budget.remaining_micros)}</li>
              </ul>
            ) : <p className="text-muted-foreground">Simulation: no budget is reserved and nothing is charged.</p>}
          </div>
        </div>
      )}
    </section>
  );
}

const METHODS: [string, string][] = [["written_form", "Signed form"], ["electronic_form", "Electronic form"], ["verbal_recorded", "Recorded verbal consent"], ["whatsapp_message", "WhatsApp message"]];

function MarketingConsent() {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<ConsentRow[]>([]);
  const [method, setMethod] = useState("written_form");
  const [reference, setReference] = useState("");
  const [capturedAt, setCapturedAt] = useState("");
  const [busy, setBusy] = useState(false);
  async function search() {
    const res = await fetch(`/api/sdc/campaigns/consent?q=${encodeURIComponent(q)}`, { cache: "no-store" }).catch(() => null);
    setRows(res?.ok ? ((await res.json()).contacts as ConsentRow[]) : []);
  }
  async function record(contactId: string, status: "opted_in" | "opted_out") {
    setBusy(true);
    try {
      const body = status === "opted_out" ? { contact_id: contactId, status }
        : { contact_id: contactId, status, opt_in: { method, reference, captured_at: capturedAt ? new Date(capturedAt).toISOString() : null } };
      if ((await send("/api/sdc/campaigns/consent", "PUT", body)).ok) { toast.success("Marketing consent recorded."); await search(); }
    } finally { setBusy(false); }
  }
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
      <h2 className="text-sm font-semibold text-foreground">Marketing consent</h2>
      <p className="text-muted-foreground">
        Separate from WhatsApp consent: record an opt-in only with the patient&apos;s explicit agreement to receive promotions and its evidence.
        A WhatsApp STOP, &quot;STOP PROMOTIONS&quot; or an opt-out here ends it; a later START does not restore it.
      </p>
      <div className="flex gap-2">
        <Input className="w-64" placeholder="Name or last digits" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void search(); }} />
        <Button size="sm" variant="outline" onClick={search}><Search className="mr-1 h-4 w-4" />Find</Button>
      </div>
      {rows.length > 0 && (
        <>
          <div className="grid gap-2 sm:grid-cols-3">
            <select className="rounded border border-border bg-muted px-2 py-1.5" value={method} onChange={(e) => setMethod(e.target.value)}>
              {METHODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <Input placeholder="Evidence reference (form no.)" value={reference} onChange={(e) => setReference(e.target.value)} />
            <Input type="datetime-local" value={capturedAt} onChange={(e) => setCapturedAt(e.target.value)} aria-label="When the patient agreed" />
          </div>
          <ul className="space-y-1">
            {rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-3 py-1.5">
                <span className="min-w-0 flex-1 truncate text-foreground">{row.name ?? "Unnamed"} · •••{row.phone_last4}</span>
                <span className="text-muted-foreground">WhatsApp {row.whatsapp ?? "not recorded"} · marketing {row.marketing ?? "none"}</span>
                <Button size="sm" variant="outline" disabled={busy || !reference.trim() || !capturedAt} onClick={() => record(row.id, "opted_in")}>Record opt-in</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => record(row.id, "opted_out")}>Record opt-out</Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
