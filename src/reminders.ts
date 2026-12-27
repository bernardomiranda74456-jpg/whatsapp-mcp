/**
 * Reminders waiting for the user's phone.
 *
 * The phone's own Reminders app has no door a server can knock on, so the order is turned around: an agent (or a page
 * the user presses a button on) leaves a reminder here, and a shortcut on the phone comes by, takes what waits and
 * creates the reminders there. The phone finds them with a link the user makes on the signed-in page of this server.
 *
 * That link opens the waiting reminders and nothing else. What waits is encrypted under a key of its own, which the
 * link carries; the key of the user's messages is never filed under the link, so the link cannot be turned into a way
 * to read them. The account keeps its own copy of that key, sealed like everything else, to add to the queue.
 */
import { Vault } from './vault.js';

/** As the phone's shortcut reads it: a title, the date and time as the phone's clock should show it, and a note. */
export interface Reminder { titulo: string; data: string; nota: string }

/** More than a person leaves unread; past it the phone has stopped coming by. */
export const MAX_WAITING = 50;
const AAD = 'reminder';

export function cleanReminder(title: unknown, when: unknown, note: unknown): { ok: true; reminder: Reminder } | { ok: false; error: string } {
  const titulo = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (!titulo) return { ok: false, error: 'a reminder needs a title' };
  if (titulo.length > 200) return { ok: false, error: 'the title is longer than 200 characters' };
  // an offset is read past: the reminder is for that time on the phone's own clock, wherever the phone is
  const m = typeof when === 'string' ? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?$/.exec(when.trim()) : null;
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])) : null;
  if (!m || !d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || d.getUTCHours() !== +m[4] || d.getUTCMinutes() !== +m[5]) {
    return { ok: false, error: 'when must be a real date and time like 2026-03-01T09:00' };
  }
  const nota = typeof note === 'string' ? note.replace(/[ \t]+/g, ' ').trim().slice(0, 300) : '';
  return { ok: true, reminder: { titulo, data: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00`, nota } };
}

export const sealReminder = (key: Buffer, r: Reminder) => Buffer.from(new Vault(key).seal(r, AAD)).toString('base64');
export function openReminder(key: Buffer, blob: string): Reminder | null {
  try { return new Vault(key).open<Reminder>(Buffer.from(blob, 'base64'), AAD); } catch { return null; }
}
