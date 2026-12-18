// KareOps Connect (Phase 3B) — marks an outgoing message that was sent from
// the WhatsApp Business app or a linked device (coexistence), recorded from
// Meta's echo webhook. KareOps did not send it, so the outbound allowlist,
// consent and policy checks did not apply to it.
import { Smartphone } from "lucide-react";

export function BusinessAppBadge() {
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded-full bg-primary-foreground/20 px-1.5 py-px text-[9px] font-medium leading-none text-primary-foreground"
      title="Sent from the WhatsApp Business app (not through KareOps Connect)"
      data-testid="business-app-badge"
    >
      <Smartphone className="h-2.5 w-2.5" aria-hidden />
      WhatsApp Business app
    </span>
  );
}
