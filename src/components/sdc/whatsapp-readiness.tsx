"use client";

// KareOps Connect — shows the read-only probe as four separate facts, and
// what manual testing mode will not do on the clinic's behalf.

import { CheckCircle2, CircleHelp, TriangleAlert } from "lucide-react";

import { readinessRows, type ReadinessProbe } from "@/lib/sdc/whatsapp-readiness";

const ICON = {
  ok: <CheckCircle2 className="size-3.5 shrink-0 text-emerald-400" aria-hidden />,
  warn: <TriangleAlert className="size-3.5 shrink-0 text-amber-400" aria-hidden />,
  unknown: <CircleHelp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />,
};

export function WhatsAppReadiness({ probe, webhookUrl, manualTesting }: { probe: ReadinessProbe; webhookUrl: string; manualTesting: boolean }) {
  return (
    <div className="mt-3 space-y-1.5 rounded border border-border bg-card/60 px-3 py-2 text-xs" data-testid="whatsapp-readiness">
      <p className="font-medium text-foreground">As reported by Meta (read-only)</p>
      <ul className="space-y-1">
        {readinessRows(probe, webhookUrl).map((row) => (
          <li key={row.key} className="flex items-start gap-1.5">
            {ICON[row.tone]}
            <span>
              <span className="font-medium text-foreground">{row.label}:</span>{" "}
              <span className="text-muted-foreground">{row.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      {manualTesting && (
        <p className="pt-1 text-amber-300">
          Manual testing mode never registers the number, changes app subscriptions or edits webhooks. Fix any warning above in Meta
          (App Dashboard → WhatsApp → Configuration, or the Graph API), then click Verify with Meta again.
        </p>
      )}
    </div>
  );
}
