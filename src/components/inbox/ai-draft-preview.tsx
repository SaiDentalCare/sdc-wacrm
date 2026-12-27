"use client";

// KareOps Connect (SDC Phase 9G) — review panel for an AI draft.
//
// The draft is never sent from here. Staff edit it, regenerate or discard
// it, or choose "Use draft", which only copies the text into the composer;
// the composer's normal Send button and its guarded pipeline do the rest.

import { Check, Loader2, RotateCcw, Sparkles, X } from "lucide-react";

import { Button } from "@/components/ui/button";

export interface AiDraftPreviewProps {
  text: string;
  label: string;
  /** "mock", "external" or "simulated": shown so staff know where the text came from. */
  source: string | null;
  busy: boolean;
  onChange: (text: string) => void;
  onUse: () => void;
  onRegenerate: () => void;
  onDiscard: () => void;
}

export function AiDraftPreview({ text, label, source, busy, onChange, onUse, onRegenerate, onDiscard }: AiDraftPreviewProps) {
  return (
    <section aria-label="AI draft for review" className="mb-2 rounded-xl border border-primary/30 bg-primary/5 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <Sparkles className="h-3.5 w-3.5 text-primary" />
        <span className="font-medium text-foreground">{label}</span>
        {source && <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">{source}</span>}
        <span className="text-muted-foreground">Review and edit. Nothing is sent until you choose Use draft and press Send.</span>
      </div>
      <textarea
        value={text}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        maxLength={4096}
        aria-label="AI draft text"
        className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary/50"
      />
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDiscard}>
          <X className="mr-1 h-3.5 w-3.5" />Discard
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRegenerate}>
          {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1 h-3.5 w-3.5" />}Regenerate
        </Button>
        <Button type="button" size="sm" disabled={busy || !text.trim()} onClick={onUse}>
          <Check className="mr-1 h-3.5 w-3.5" />Use draft
        </Button>
      </div>
    </section>
  );
}
