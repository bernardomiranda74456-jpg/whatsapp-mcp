/**
 * Sending, in two steps: a draft that is only stored, then a send that has to repeat the draft exactly.
 *
 * Off unless the ENABLE_SENDING var is "yes", and then only for numbers whose own switch is on (sendingAllowed). The rules live here, apart from WhatsApp, so they can be tested:
 * a draft works once, expires, and there is a daily limit. It goes to a chat that already exists, or, marked `fresh`,
 * to a phone number the user gave that WhatsApp says has an account: a few of those a day, each looked up first.
 * A draft can carry one image, uploaded once after the draft is made, and then the send has to name that same image.
 */
/** An image a draft carries. `sha` is set once its bytes have been uploaded; until then the draft cannot be sent. */
export interface DraftImage { sha?: string; mime?: string; size?: number; width?: number; height?: number; thumb?: string }
export interface Draft { id: string; jid: string; name: string; text: string; at: number; image?: DraftImage; /** the first message to a number with no conversation yet */ fresh?: boolean }
export interface OutboxState { drafts: Draft[]; day: string; sent: number; /** new conversations started today */ fresh?: number; /** numbers looked up today */ lookups?: number }

export const DRAFT_TTL_MS = 30 * 60_000;
export const DAILY_LIMIT = 20;
export const MAX_TEXT = 2_000;
/** New conversations a day. Low on purpose: writing to many numbers that never wrote back is what gets an account restricted. */
export const NEW_CHATS_A_DAY = 5;
/** Numbers checked for an account a day, so the check cannot be used to go through a list of numbers. */
export const LOOKUPS_A_DAY = 15;
const MAX_DRAFTS = 20;

/** A number's own switch: the first number starts on, any other starts off. Only the signed-in page changes it, never an agent. */
export const sendingAllowed = (stored: string | null | undefined, slot: number) => (stored ? stored === 'on' : slot === 1);

export const emptyOutbox = (): OutboxState => ({ drafts: [], day: '', sent: 0 });
/** People and groups. Never channels, broadcast lists or status. */
export const sendable = (jid: string) => /@(s\.whatsapp\.net|lid|g\.us)$/.test(jid);

/** Drop what expired and start a new day's count. */
export function tidy(s: OutboxState, now: number, day: string): OutboxState {
  const same = s.day === day;
  return { drafts: s.drafts.filter((d) => now - d.at < DRAFT_TTL_MS), day, sent: same ? s.sent : 0, fresh: same ? s.fresh ?? 0 : 0, lookups: same ? s.lookups ?? 0 : 0 };
}

/** A phone number as digits with its country code, from however it was typed. Throws on anything that is not one. */
export function cleanPhone(typed: string): string {
  const t = String(typed ?? '').trim();
  if (/[^\d\s()+.\-]/.test(t) || t.indexOf('+') > 0) throw new Error('that is not a phone number. Write it in full with the country code, like +55 21 91234 5678');
  const digits = t.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) throw new Error('that is not a full phone number. Write it with the country code and no leading zeros, like +55 21 91234 5678');
  return digits;
}

/** Count one lookup of a number. Throws once the day's allowance is used. */
export function countLookup(s: OutboxState): OutboxState {
  if ((s.fresh ?? 0) >= NEW_CHATS_A_DAY) throw new Error(`the limit of ${NEW_CHATS_A_DAY} new conversations a day is reached`);
  if ((s.lookups ?? 0) >= LOOKUPS_A_DAY) throw new Error(`the limit of ${LOOKUPS_A_DAY} number lookups a day is reached`);
  return { ...s, lookups: (s.lookups ?? 0) + 1 };
}

export function addDraft(s: OutboxState, d: Draft): OutboxState {
  if (d.fresh && !d.jid.endsWith('@s.whatsapp.net')) throw new Error('a new conversation can only be with a phone number');
  if (!sendable(d.jid)) throw new Error('that chat cannot be written to');
  if (!d.text.trim() && !d.image) throw new Error('the message is empty');
  if (d.text.length > MAX_TEXT) throw new Error(`the message is longer than ${MAX_TEXT} characters`);
  return { ...s, drafts: [...s.drafts, d].slice(-MAX_DRAFTS) };
}

/** Take a draft out to send it. Throws, changing nothing, unless recipient and text are exactly the draft's. */
/** Record the image uploaded for a draft. Once only: a second upload to the same draft is refused. */
export function attachImage(s: OutboxState, id: string, image: Required<Pick<DraftImage, 'sha' | 'mime' | 'size' | 'width' | 'height'>> & { thumb?: string }): OutboxState {
  const draft = s.drafts.find((d) => d.id === id);
  if (!draft) throw new Error('there is no such draft: it expired or was sent');
  if (!draft.image) throw new Error('that draft was made without an image');
  if (draft.image.sha) throw new Error('that draft already has its image. Draft again to use another one');
  return { ...s, drafts: s.drafts.map((d) => (d.id === id ? { ...d, image } : d)) };
}

export function takeDraft(s: OutboxState, q: { id: string; chat: string; text: string; imageSha?: string }): { state: OutboxState; draft: Draft } {
  const draft = s.drafts.find((d) => d.id === q.id);
  if (!draft) throw new Error('there is no such draft: it was already sent, or it expired after 30 minutes. Draft it again and ask the user again');
  if (draft.jid !== q.chat) throw new Error('the recipient is not the one in the draft');
  if (draft.text !== q.text) throw new Error('the text is not exactly the draft. Draft the new text and ask the user again');
  if (draft.image) {
    if (!draft.image.sha) throw new Error('the image for this draft has not been uploaded yet');
    if (!q.imageSha) throw new Error('this draft carries an image: pass its sha256, after the user has seen that image');
    if (q.imageSha.toLowerCase() !== draft.image.sha) throw new Error('the image is not the one uploaded for this draft');
  } else if (q.imageSha) throw new Error('this draft has no image');
  if (s.sent >= DAILY_LIMIT) throw new Error(`the limit of ${DAILY_LIMIT} messages a day is reached`);
  if (draft.fresh && (s.fresh ?? 0) >= NEW_CHATS_A_DAY) throw new Error(`the limit of ${NEW_CHATS_A_DAY} new conversations a day is reached`);
  return { state: { ...s, drafts: s.drafts.filter((d) => d.id !== q.id), sent: s.sent + 1, fresh: (s.fresh ?? 0) + (draft.fresh ? 1 : 0) }, draft };
}
