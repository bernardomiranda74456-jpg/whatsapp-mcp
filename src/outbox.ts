/**
 * Sending, in two steps: a draft that is only stored, then a send that has to repeat the draft exactly.
 *
 * Off unless the ENABLE_SENDING var is "yes", and then only for numbers whose own switch is on (sendingAllowed). The rules live here, apart from WhatsApp, so they can be tested:
 * a draft works once, expires, only goes to a chat that already exists, and there is a daily limit.
 */
export interface Draft { id: string; jid: string; name: string; text: string; at: number }
export interface OutboxState { drafts: Draft[]; day: string; sent: number }

export const DRAFT_TTL_MS = 30 * 60_000;
export const DAILY_LIMIT = 20;
export const MAX_TEXT = 2_000;
const MAX_DRAFTS = 20;

/** A number's own switch: the first number starts on, any other starts off. Only the signed-in page changes it, never an agent. */
export const sendingAllowed = (stored: string | null | undefined, slot: number) => (stored ? stored === 'on' : slot === 1);

export const emptyOutbox = (): OutboxState => ({ drafts: [], day: '', sent: 0 });
/** People and groups. Never channels, broadcast lists or status. */
export const sendable = (jid: string) => /@(s\.whatsapp\.net|lid|g\.us)$/.test(jid);

/** Drop what expired and start a new day's count. */
export function tidy(s: OutboxState, now: number, day: string): OutboxState {
  return { drafts: s.drafts.filter((d) => now - d.at < DRAFT_TTL_MS), day, sent: s.day === day ? s.sent : 0 };
}

export function addDraft(s: OutboxState, d: Draft): OutboxState {
  if (!sendable(d.jid)) throw new Error('that chat cannot be written to');
  if (!d.text.trim()) throw new Error('the message is empty');
  if (d.text.length > MAX_TEXT) throw new Error(`the message is longer than ${MAX_TEXT} characters`);
  return { ...s, drafts: [...s.drafts, d].slice(-MAX_DRAFTS) };
}

/** Take a draft out to send it. Throws, changing nothing, unless recipient and text are exactly the draft's. */
export function takeDraft(s: OutboxState, q: { id: string; chat: string; text: string }): { state: OutboxState; draft: Draft } {
  const draft = s.drafts.find((d) => d.id === q.id);
  if (!draft) throw new Error('there is no such draft: it was already sent, or it expired after 30 minutes. Draft it again and ask the user again');
  if (draft.jid !== q.chat) throw new Error('the recipient is not the one in the draft');
  if (draft.text !== q.text) throw new Error('the text is not exactly the draft. Draft the new text and ask the user again');
  if (s.sent >= DAILY_LIMIT) throw new Error(`the limit of ${DAILY_LIMIT} messages a day is reached`);
  return { state: { ...s, drafts: s.drafts.filter((d) => d.id !== q.id), sent: s.sent + 1 }, draft };
}
