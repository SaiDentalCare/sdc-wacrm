"use client";

// KareOps Connect (SDC W3) — clinic feature policy, shown at the top of
// Settings → WhatsApp. Admins and owners can change it; everyone else
// sees it read-only. Enforcement is server-side on every route.

import { useState } from "react";
import { toast } from "sonner";
import { ShieldCheck } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { saveKareOpsPolicy, useKareOpsPolicy, type KareOpsPolicyView } from "@/hooks/use-kareops-policy";

type Field = keyof KareOpsPolicyView["overrides"];

const ROWS: { field: Field; label: string; help: string }[] = [
  {
    field: "marketing_enabled",
    label: "Marketing and broadcasts",
    help: "Broadcast campaigns and marketing-category templates. Off for clinic operations.",
  },
  {
    field: "outbound_media_enabled",
    label: "Outbound media",
    help: "Sending images, video, audio, documents and media-header templates. Patient documents are shared through the patient portal instead.",
  },
  {
    field: "external_ai_enabled",
    label: "External AI providers",
    help: "AI drafts, auto-replies, the playground and knowledge embeddings send conversation text to an outside provider.",
  },
];

export function KareOpsPolicyPanel() {
  const { view } = useKareOpsPolicy();
  const [saving, setSaving] = useState<Field | null>(null);

  if (!view) return null;

  const change = async (field: Field, value: boolean) => {
    setSaving(field);
    const result = await saveKareOpsPolicy({ [field]: value });
    setSaving(null);
    if (result.ok) toast.success("Clinic policy updated");
    else toast.error(result.error);
  };

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4" /> Clinic messaging policy
        </CardTitle>
        <CardDescription>
          Applies to the inbox, the public API, automations, flows and broadcasts. Contacts who send STOP are never
          messaged until they send START.
          {!view.can_manage && " Only admins and owners can change these settings."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {ROWS.map(({ field, label, help }) => (
          <div key={field} className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{label}</p>
              <p className="text-xs text-muted-foreground">
                {help}
                {view.overrides[field] === null && " (deployment default)"}
              </p>
            </div>
            <Switch
              checked={view.effective[field]}
              disabled={!view.can_manage || saving !== null}
              onCheckedChange={(checked: boolean) => void change(field, checked)}
              aria-label={label}
            />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
