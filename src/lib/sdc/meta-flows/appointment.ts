// ============================================================
// KareOps Connect (SDC Phase 9F) — the appointment request Flow.
//
// Non-clinical: a date, an offered time and the requester's name, plus consent to be contacted. No reason,
// notes, symptoms or free text other than the name. Every screen transition and field is validated here; a
// field that is not on the allowlist for its screen refuses the request. Availability and the request itself
// come from Dental's existing booking service (availability, clinic hours, holidays, notice, horizon, daily
// limit, dentist scope, the per-clinic write lock), through the signed bridge in dental.ts. Every request is a
// guest request: always staff-approved, and the patient is never inferred from Flow input.
//
// Screens (the Flow JSON in docs uses exactly these ids):
//   APPOINTMENT  pick a date              → data_exchange { date }
//   SLOT         pick a time              → data_exchange { date, slot }
//   DETAILS      name + consent, submit   → data_exchange { date, slot, full_name, consent }
//   SUCCESS      terminal (extension_message_response)
// ============================================================

export const APPOINTMENT_SCREENS = ['APPOINTMENT', 'SLOT', 'DETAILS'] as const;
export type AppointmentScreen = (typeof APPOINTMENT_SCREENS)[number];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLOT = /^([a-f0-9]{24})_(\d{10})$/;
const CONTROL = /[\u0000-\u001F\u007F]/;
const MAX_SLOTS = 20;

export interface DentalOptions { clinic_name: string; dates: string[] }
export interface DentalSlot { dentist_id: string; dentist_name: string; start_at: string }
export type DentalRequestResult = { status: 'pending' } | { error: 'slot_unavailable' | 'booking_unavailable' | 'duplicate' | 'rate_limited' | 'invalid' | 'unavailable' };

/** Dental's booking operations as seen from the Flow (see dental.ts). Each throws only when Dental is unreachable. */
export interface DentalBooking {
  options(): Promise<DentalOptions | null>;
  slots(date: string): Promise<DentalSlot[] | null>;
  request(input: { full_name: string; dentist_id: string; start_at: string }): Promise<DentalRequestResult>;
}

export type Exchange =
  | { kind: 'init' }
  | { kind: 'date'; date: string }
  | { kind: 'slot'; date: string; slot: string }
  | { kind: 'submit'; date: string; slot: string; full_name: string };

type Data = Record<string, unknown>;

const onlyKeys = (data: Data, allowed: string[]) => Object.keys(data).every(key => allowed.includes(key));

/** Strict mapping of (action, screen, data) to one supported exchange, or null (refused). */
export function parseExchange(action: unknown, screen: unknown, data: unknown): Exchange | null {
  const fields = data && typeof data === 'object' && !Array.isArray(data) ? data as Data : {};
  if (action === 'INIT' || action === 'BACK') return { kind: 'init' };
  if (action !== 'data_exchange') return null;
  const date = typeof fields.date === 'string' && DATE.test(fields.date) ? fields.date : null;
  const slot = typeof fields.slot === 'string' && SLOT.test(fields.slot) ? fields.slot : null;
  if (screen === 'APPOINTMENT') return date && onlyKeys(fields, ['date']) ? { kind: 'date', date } : null;
  if (screen === 'SLOT') return date && slot && onlyKeys(fields, ['date', 'slot']) ? { kind: 'slot', date, slot } : null;
  if (screen === 'DETAILS') {
    const name = typeof fields.full_name === 'string' ? fields.full_name.trim().replace(/\s+/g, ' ') : '';
    const consent = fields.consent === true || fields.consent === 'true';
    if (!date || !slot || !consent || name.length < 2 || name.length > 80 || /[<>{}]/.test(name) || CONTROL.test(name) ||
        /https?:|www\.|\d{6,}/i.test(name) || !onlyKeys(fields, ['date', 'slot', 'full_name', 'consent'])) return null;
    return { kind: 'submit', date, slot, full_name: name };
  }
  return null;
}

const dateLabel = (date: string) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' })
  .format(new Date(`${date}T12:00:00+05:30`));
const timeLabel = (iso: string) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true })
  .format(new Date(iso));
const slotId = (slot: DentalSlot) => `${slot.dentist_id}_${Math.floor(Date.parse(slot.start_at) / 1000)}`;
const cleanName = (name: string) => String(name || '').replace(CONTROL, '').slice(0, 60) || 'Dentist';

export interface ExchangeResult {
  response: Record<string, unknown>;
  /** The guest request was accepted by Dental (pending staff approval). */
  submitted?: boolean;
  code?: string;
}

async function appointmentScreen(dental: DentalBooking, note?: string): Promise<ExchangeResult> {
  const options = await dental.options();
  if (!options) return { response: { screen: 'APPOINTMENT', data: { clinic_name: 'the clinic', dates: [], error_message: 'Online requests are not available right now. Please call the clinic.' } }, code: 'booking_unavailable' };
  const dates = options.dates.filter(date => DATE.test(date)).slice(0, 14).map(date => ({ id: date, title: dateLabel(date) }));
  const data: Data = { clinic_name: cleanName(options.clinic_name), dates };
  if (!dates.length) data.error_message = 'No online times are available. Please call the clinic.';
  else if (note) data.error_message = note;
  return { response: { screen: 'APPOINTMENT', data } };
}

async function slotScreen(dental: DentalBooking, date: string, note?: string): Promise<ExchangeResult> {
  const slots = await dental.slots(date);
  if (slots === null) return appointmentScreen(dental, 'Times could not be loaded. Try again.');
  const offered = slots.filter(slot => /^[a-f0-9]{24}$/.test(slot.dentist_id) && Number.isFinite(Date.parse(slot.start_at))).slice(0, MAX_SLOTS);
  if (!offered.length) return appointmentScreen(dental, 'That day has no open times. Choose another date.');
  return {
    response: {
      screen: 'SLOT',
      data: {
        date, date_label: dateLabel(date),
        slots: offered.map(slot => ({ id: slotId(slot), title: timeLabel(slot.start_at), description: cleanName(slot.dentist_name) })),
        ...(note ? { error_message: note } : {}),
      },
    },
  };
}

/** Answer one validated exchange. Dental re-checks the slot under its write lock on submit. */
export async function appointmentExchange(exchange: Exchange, dental: DentalBooking, flowToken: string): Promise<ExchangeResult> {
  if (exchange.kind === 'init') return appointmentScreen(dental);
  if (exchange.kind === 'date') return slotScreen(dental, exchange.date);
  if (exchange.kind === 'slot') {
    const slots = await dental.slots(exchange.date);
    const chosen = slots?.find(slot => slotId(slot) === exchange.slot);
    if (!chosen) return slotScreen(dental, exchange.date, 'That time is no longer available. Choose another time.');
    return { response: { screen: 'DETAILS', data: { date: exchange.date, slot: exchange.slot, summary: `${dateLabel(exchange.date)} · ${timeLabel(chosen.start_at)} · ${cleanName(chosen.dentist_name)}` } } };
  }
  // Submit: one Dental call (inside Meta's 10 s), which re-checks the slot under the clinic's write lock.
  const [, dentistId, seconds] = SLOT.exec(exchange.slot) as RegExpExecArray;
  const chosen = { dentist_id: dentistId, start_at: new Date(Number(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') };
  const result = await dental.request({ full_name: exchange.full_name, dentist_id: chosen.dentist_id, start_at: chosen.start_at });
  if ('status' in result) {
    return { submitted: true, response: { screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: flowToken, request: 'appointment', status: 'pending' } } } } };
  }
  if (result.error === 'slot_unavailable') return { ...(await slotScreen(dental, exchange.date, 'That time was just taken. Choose another time.')), code: result.error };
  const note = result.error === 'duplicate' ? 'You already have a request waiting for that day. The clinic will contact you.'
    : result.error === 'rate_limited' ? 'Too many requests from this number today. Please call the clinic.'
    : 'The request could not be sent. Please call the clinic.';
  return { response: { screen: 'DETAILS', data: { date: exchange.date, slot: exchange.slot, summary: `${dateLabel(exchange.date)} · ${timeLabel(chosen.start_at)}`, error_message: note } }, code: result.error };
}
