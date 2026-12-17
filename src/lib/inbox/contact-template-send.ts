import type { MessageTemplate } from "@/types";
import type { TemplateSendValues } from "@/components/inbox/template-picker";
import { claimDashboardSend, postDashboardSend } from "@/lib/sdc/dashboard-send";

const ALREADY_SENDING = "This template is already being sent.";

export function contactTemplateSendBody(
  contactId: string,
  template: Pick<MessageTemplate, "name" | "language">,
  values: TemplateSendValues,
) {
  return {
    contact_id: contactId,
    message_type: "template",
    template_name: template.name,
    template_language: template.language,
    template_message_params: {
      body: values.body,
      headerText: values.headerText,
      buttonParams: values.buttonParams,
    },
    template_params: values.body,
  };
}

export type ContactTemplateSendResult =
  | { ok: true; conversationId: string | null }
  | { ok: false; reason: string };

export async function sendContactTemplate(
  contactId: string,
  template: Pick<MessageTemplate, "name" | "language">,
  values: TemplateSendValues,
  fetchImpl: typeof fetch = fetch,
): Promise<ContactTemplateSendResult> {
  // KareOps Connect (SDC W1): one Idempotency-Key per send, reused for
  // network retries; an identical send already in flight is dropped.
  const body = contactTemplateSendBody(contactId, template, values);
  const ticket = claimDashboardSend(body);
  if (!ticket) return { ok: false, reason: ALREADY_SENDING };
  let res: Response;
  try {
    res = await postDashboardSend(body, { fetchImpl });
  } finally {
    ticket.release();
  }
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, reason: payload?.error || `HTTP ${res.status}` };
  }
  const conversationId =
    typeof payload?.conversation_id === "string" ? payload.conversation_id : null;
  return { ok: true, conversationId };
}
