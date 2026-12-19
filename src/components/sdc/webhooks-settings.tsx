'use client';

// ============================================================
// KareOps Connect (SDC Phase 6A.1) — Settings → Webhooks (admin only).
//
// Register, edit, enable/disable, rotate and delete webhook endpoints
// with the admin's own session (no API key). The signing secret is
// shown once — at creation or after a rotation — and never again;
// the server keeps only ciphertext. Delivery diagnostics are the
// columns the deliverer already maintains: last successful delivery,
// consecutive failures and the auto-disable flag. No polling: the list
// loads on open and after each change, plus a manual Refresh.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Copy, Loader2, Pencil, Plus, RefreshCw, RotateCw, Trash2, Webhook } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { RequireRole } from '@/components/auth/require-role';
import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { WEBHOOK_EVENTS, WEBHOOK_EVENT_DESCRIPTIONS, type WebhookEvent } from '@/lib/webhooks/events';

/** The four events the Sai Dental server consumes. */
export const DENTAL_WEBHOOK_EVENTS: readonly WebhookEvent[] = [
  'sdc.message.status_updated',
  'sdc.contact.inbound',
  'contact.opted_out',
  'contact.opted_in',
];

interface Endpoint {
  id: string;
  url: string;
  events: string[];
  is_active: boolean;
  last_delivery_at: string | null;
  failure_count: number;
  created_at: string;
}

type Health = { label: string; tone: 'ok' | 'wait' | 'warn' | 'off'; detail: string };

const TONE: Record<Health['tone'], string> = {
  ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  wait: 'border-border bg-muted text-muted-foreground',
  warn: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  off: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300',
};

function fmt(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Exported for tests. Diagnostics come only from the stored columns. */
export function endpointHealth(e: Endpoint, maxFailures: number): Health {
  if (!e.is_active) {
    return e.failure_count >= maxFailures
      ? { label: 'Auto-disabled', tone: 'off', detail: `Stopped after ${e.failure_count} failed deliveries in a row. Fix the receiver, then enable it again.` }
      : { label: 'Disabled', tone: 'off', detail: 'Paused by an admin. Nothing is delivered.' };
  }
  if (e.failure_count > 0) {
    return { label: 'Failing', tone: 'warn', detail: `${e.failure_count} failed deliveries in a row; it is disabled automatically at ${maxFailures}.` };
  }
  if (!e.last_delivery_at) {
    return { label: 'Awaiting first delivery', tone: 'wait', detail: 'Registered. Nothing has been delivered yet.' };
  }
  return { label: 'Delivering', tone: 'ok', detail: `Last successful delivery ${fmt(e.last_delivery_at)}.` };
}

async function call(path: string, init?: RequestInit): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  try {
    const res = await fetch(path, { cache: 'no-store', ...init, headers: { 'Content-Type': 'application/json' } });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, body };
  } catch {
    return { ok: false, body: { error: 'Network error. Check the connection and try again.' } };
  }
}

export function WebhooksSettings() {
  return (
    <RequireRole
      min="admin"
      fallback={
        <section className="space-y-6">
          <SettingsPanelHead title="Webhooks" description="Only account admins and owners can manage webhooks." />
        </section>
      }
    >
      <WebhooksPanel />
    </RequireRole>
  );
}

function WebhooksPanel() {
  const [rows, setRows] = useState<Endpoint[]>([]);
  const [maxFailures, setMaxFailures] = useState(15);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Endpoint | 'new' | null>(null);
  const [revealed, setRevealed] = useState<{ secret: string; title: string } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'delete' | 'rotate'; row: Endpoint } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const apply = useCallback(({ ok, body }: { ok: boolean; body: Record<string, unknown> }) => {
    if (ok) {
      setRows((body.webhooks as Endpoint[]) ?? []);
      if (typeof body.maxConsecutiveFailures === 'number') setMaxFailures(body.maxConsecutiveFailures);
    } else {
      toast.error(String(body.error ?? 'Could not load webhooks.'));
    }
    setLoading(false);
  }, []);

  const load = useCallback(() => call('/api/account/webhooks').then(apply), [apply]);

  useEffect(() => {
    void call('/api/account/webhooks').then(apply);
  }, [apply]);

  const replace = (row: Endpoint) => setRows((prev) => prev.map((r) => (r.id === row.id ? row : r)));

  async function toggle(row: Endpoint, next: boolean) {
    setBusy(row.id);
    const { ok, body } = await call(`/api/account/webhooks/${row.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ is_active: next }),
    });
    setBusy(null);
    if (!ok) return void toast.error(String(body.error ?? 'Could not update the webhook.'));
    replace(body.webhook as Endpoint);
    toast.success(next ? 'Webhook enabled' : 'Webhook disabled');
  }

  async function runConfirmed() {
    if (!confirm) return;
    const { kind, row } = confirm;
    setBusy(row.id);
    const { ok, body } =
      kind === 'delete'
        ? await call(`/api/account/webhooks/${row.id}`, { method: 'DELETE' })
        : await call(`/api/account/webhooks/${row.id}/rotate`, { method: 'POST' });
    setBusy(null);
    setConfirm(null);
    if (!ok) return void toast.error(String(body.error ?? 'The change failed.'));
    if (kind === 'delete') {
      setRows((prev) => prev.filter((r) => r.id !== row.id));
      toast.success('Webhook deleted');
    } else {
      replace(body.webhook as Endpoint);
      setRevealed({ secret: String(body.secret), title: 'New signing secret' });
    }
  }

  return (
    <section className="animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead
        title="Webhooks"
        description="Send signed events to another system, such as the Sai Dental server. Each delivery carries an X-Wacrm-Signature header made with the endpoint's signing secret."
        action={
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => {
                setLoading(true);
                void load();
              }}
              disabled={loading} aria-label="Refresh webhooks">
              <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />
              Refresh
            </Button>
            <Button onClick={() => setEditing('new')}>
              <Plus className="size-4" />
              Add endpoint
            </Button>
          </div>
        }
      />

      {loading && rows.length === 0 ? (
        <div className="flex justify-center py-10">
          <Loader2 className="text-primary size-6 animate-spin" />
        </div>
      ) : rows.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center py-10 text-center">
            <Webhook className="text-muted-foreground size-6" />
            <p className="text-muted-foreground mt-2 text-sm">No webhook endpoints yet.</p>
            <p className="text-muted-foreground mt-1 max-w-md text-xs">
              To connect Sai Dental, add its webhook URL (shown in Sai Dental → Settings → KareOps Connect) with the four
              dental events, then paste the signing secret into the dental server&apos;s environment.
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <ul className="divide-border divide-y">
              {rows.map((row) => {
                const health = endpointHealth(row, maxFailures);
                return (
                  <li key={row.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground truncate font-mono text-xs">{row.url}</span>
                        <Badge className={`text-[10px] ${TONE[health.tone]}`}>{health.label}</Badge>
                      </div>
                      <p className="text-muted-foreground mt-1 text-xs">{health.detail}</p>
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {row.events.map((e) => (
                          <Badge key={e} className="border-border bg-muted text-muted-foreground font-mono text-[10px]">
                            {e}
                          </Badge>
                        ))}
                      </div>
                      <p className="text-muted-foreground mt-1.5 text-xs">Added {fmt(row.created_at)}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Switch
                        checked={row.is_active}
                        disabled={busy === row.id}
                        onCheckedChange={(next) => void toggle(row, next)}
                        aria-label={row.is_active ? 'Disable webhook' : 'Enable webhook'}
                      />
                      <Button variant="ghost" size="icon" aria-label="Edit webhook" onClick={() => setEditing(row)}>
                        <Pencil className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Rotate signing secret"
                        disabled={busy === row.id}
                        onClick={() => setConfirm({ kind: 'rotate', row })}
                      >
                        <RotateCw className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Delete webhook"
                        disabled={busy === row.id}
                        onClick={() => setConfirm({ kind: 'delete', row })}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      <p className="text-muted-foreground text-xs">
        Endpoints must use https and a public address. Local and private addresses are refused, so to test against a
        server on your own machine, expose it through an https tunnel and register the tunnel URL.
      </p>

      <EndpointDialog
        target={editing}
        onClose={() => setEditing(null)}
        onSaved={(row, secret) => {
          setEditing(null);
          if (secret) {
            setRows((prev) => [row, ...prev]);
            setRevealed({ secret, title: 'Webhook added' });
          } else {
            replace(row);
            toast.success('Webhook updated');
          }
        }}
      />

      <AlertDialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.kind === 'delete' ? 'Delete this webhook?' : 'Rotate the signing secret?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === 'delete'
                ? 'Deliveries to this URL stop immediately. This cannot be undone.'
                : 'The current secret stops working immediately. Update the receiver (for Sai Dental, its KAREOPS webhook secret setting) with the new one straight away, or deliveries will be rejected.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={confirm?.kind === 'delete' ? 'destructive' : 'default'}
              onClick={() => void runConfirmed()}
              disabled={!!busy}
            >
              {confirm?.kind === 'delete' ? 'Delete' : 'Rotate secret'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <SecretDialog revealed={revealed} onClose={() => setRevealed(null)} />
    </section>
  );
}

function EndpointDialog({
  target,
  onClose,
  onSaved,
}: {
  target: Endpoint | 'new' | null;
  onClose: () => void;
  onSaved: (row: Endpoint, secret?: string) => void;
}) {
  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-lg">
        {target ? (
          <EndpointForm key={target === 'new' ? 'new' : target.id} target={target} onClose={onClose} onSaved={onSaved} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function EndpointForm({
  target,
  onClose,
  onSaved,
}: {
  target: Endpoint | 'new';
  onClose: () => void;
  onSaved: (row: Endpoint, secret?: string) => void;
}) {
  const isNew = target === 'new';
  const [url, setUrl] = useState(isNew ? '' : target.url);
  const [events, setEvents] = useState<string[]>(isNew ? [...DENTAL_WEBHOOK_EVENTS] : target.events);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    const { ok, body } = isNew
      ? await call('/api/account/webhooks', { method: 'POST', body: JSON.stringify({ url, events }) })
      : await call(`/api/account/webhooks/${target.id}`, { method: 'PATCH', body: JSON.stringify({ url, events }) });
    setSaving(false);
    if (!ok) return void toast.error(String(body.error ?? 'Could not save the webhook.'));
    onSaved(body.webhook as Endpoint, isNew ? String(body.secret) : undefined);
  }

  const toggle = (event: string, on: boolean) =>
    setEvents((prev) => (on ? [...prev, event] : prev.filter((e) => e !== event)));

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isNew ? 'Add webhook endpoint' : 'Edit webhook endpoint'}</DialogTitle>
        <DialogDescription>
          {isNew
            ? 'The signing secret is shown once after you add the endpoint.'
            : 'Changing the URL or events keeps the current signing secret.'}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="webhook-url">Endpoint URL</Label>
          <Input
            id="webhook-url"
            value={url}
            inputMode="url"
            placeholder="https://clinic.example.com/api/integrations/connect/webhook"
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label>Events</Label>
            <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setEvents([...DENTAL_WEBHOOK_EVENTS])}>
              Use the Sai Dental events
            </Button>
          </div>
          <div className="border-border max-h-64 space-y-2 overflow-y-auto rounded-md border p-3">
            {WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="flex cursor-pointer items-start gap-2.5">
                <Checkbox checked={events.includes(event)} onCheckedChange={(c) => toggle(event, c === true)} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="text-foreground block font-mono text-xs">
                    {event}
                    {DENTAL_WEBHOOK_EVENTS.includes(event) ? <span className="text-primary ml-1.5 font-sans">dental</span> : null}
                  </span>
                  <span className="text-muted-foreground block text-xs">{WEBHOOK_EVENT_DESCRIPTIONS[event]}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={() => void save()} disabled={saving || !url.trim() || events.length === 0}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : null}
          {isNew ? 'Add endpoint' : 'Save'}
        </Button>
      </DialogFooter>
    </>
  );
}

function SecretDialog({ revealed, onClose }: { revealed: { secret: string; title: string } | null; onClose: () => void }) {
  async function copy() {
    if (!revealed) return;
    try {
      await navigator.clipboard.writeText(revealed.secret);
      toast.success('Signing secret copied');
    } catch {
      toast.error('Copy failed. Select the text and copy it manually.');
    }
  }
  return (
    <Dialog open={!!revealed} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{revealed?.title}</DialogTitle>
          <DialogDescription>
            Copy the signing secret now. It is shown only once and cannot be displayed again; rotate it if it is lost.
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input readOnly value={revealed?.secret ?? ''} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
          <Button type="button" variant="outline" onClick={() => void copy()}>
            <Copy className="size-4" />
            Copy
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
