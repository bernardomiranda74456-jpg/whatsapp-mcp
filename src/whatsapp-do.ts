/**
 * WhatsAppStore - the paired WhatsApp session and message store, one per user.
 *
 * Everything the user owns is sealed with their data key, which this object only ever holds in memory:
 * the Worker passes it to unlock() at the start of each request and it is gone when the object is evicted.
 * Only a few things need no key: the account record (a wrapped key, useless without the password), login
 * throttling, and flags like "is a phone linked".
 *
 * Pull model: nothing stays connected. pull() opens a Baileys socket, lets
 * WhatsApp deliver whatever it queued for this linked device since we last
 * connected, writes it to SQLite, and hangs up. Pairing is the same session
 * with the QR exposed and a longer leash, so the first full history sync lands.
 */
import { WriteTally, countingSql } from './write-tally.js';
import { liveIntervals } from './polyfills.js';
import { DurableObject } from 'cloudflare:workers';
import { makeWASocket, DisconnectReason, generateMessageIDV2, generateWAMessageFromContent, jidNormalizedUser, proto } from '@whiskeysockets/baileys';
import type { WASocket } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-generator';
import { sqliteAuthState } from './auth-state.js';
import { Store, hasSchema, initSchema, isLeftover, isLegacy, migrateLegacy } from './store.js';
import type { MediaKind, MediaRef } from './store.js';
import { downloadMedia } from './media.js';
import { MAX_AUDIO_BYTES, transcribe } from './transcribe.js';
import { Vault } from './vault.js';
import type { TgState } from './telegram-client.js';
import { encryptMedia, MAX_IMAGE_BYTES, MAX_THUMB_BYTES, sha256, sniffImage, uploadEncrypted } from './media-out.js';
import { addDraft, attachImage, cleanPhone, countLookup, emptyOutbox, sendable, sendingAllowed, takeDraft, tidy, type Draft, type OutboxState } from './outbox.js';
import { VERSION_REFUSED, useLiveVersion, waVersion } from './wa-version.js';
import { MAX_WAITING, openReminder, sealReminder, type Reminder } from './reminders.js';
import { FAILURE_HINT, RETRY_MS, pullFailed, type PullFailure } from './pull-outcome.js';
import type { AccountRecord } from './vault.js';
import type { Env } from './index.js';

type Phase = 'idle' | 'connecting' | 'qr' | 'syncing';
/** `running`: the pull is still going in the background; `added` is what arrived so far. */
export interface SessionResult { reason: string; added: number; ms: number; failed: boolean; running?: boolean }

const PAIR_MAX_MS = 10 * 60_000;
const PAIR_ABANDON_MS = 3 * 60_000;
/** A pull keeps going in the background this long, held open by the alarm, so a big backlog lands in one go. */
const PULL_MAX_MS = 3 * 60_000;
/** A message this close to now means the backlog is in and what's arriving is live, so a pull can end. */
const CAUGHT_UP_S = 60;
/** After that, wait this long for the rest of the same burst, then end. */
const CAUGHT_UP_GRACE_MS = 3_000;
/** This many messages that wouldn't decrypt in one pull means the encryption sessions are broken: tell the agent. */
const UNDECRYPTABLE_WARN = 10;
/** Digits and WhatsApp ids out of a log line: pairing logs say what happened, never whose number. */
const redact = (s: string) => s.replace(/[\w.+-]*@(s\.whatsapp\.net|lid|g\.us)/g, '<jid>').replace(/\+?\d[\d\s-]{5,}\d/g, '<n>');
/** How long a caller waits for a pull before getting an answer and a note that it's still running. */
const ANSWER_MS = 20_000;
/** How long a caller waits on a pull someone else already started. */
const JOIN_MS = 2_000;
const REUPLOAD_WAIT_MS = 30_000;
/** Largest file get_media hands back. Bigger ones would swamp an agent's context anyway. */
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
/** A download link carries no file through the conversation, so it can take bigger ones; the object holds the file twice while decrypting it. */
export const LINK_MAX_BYTES = 25 * 1024 * 1024;

const show = (x: unknown): string =>
  x instanceof Error ? `${x.name}: ${x.message}` : typeof x === 'string' ? x : JSON.stringify(x, (_k, v) => (v instanceof Error ? `${v.name}: ${v.message}` : v));

const silent = (sink?: (level: string, args: unknown[]) => void) => {
  const l: any = {
    level: 'warn',
    child: () => l,
    trace() {}, debug() {}, info() {},
    warn: (...a: unknown[]) => sink?.('warn', a),
    error: (...a: unknown[]) => sink?.('error', a),
  };
  return l;
};

const LOCK_AFTER = 5;
const MAX_LOCK_MS = 60 * 60_000;
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');

export interface Unlocked { dek: string; vault: Vault; auth: ReturnType<typeof sqliteAuthState>; store: Store }

const IMAGE_KEY = 'outbox-image:';
/** The first time a chat is marked as read, how far back; and how many messages one call marks. */
const READ_BACK_SECONDS = 14 * 86_400;
const READ_AT_ONCE = 2_000;

/** A number's label: short, one line, no markup. */
const cleanLabel = (s: string) => String(s ?? '').replace(/[<>"'`\u0000-\u001f]/g, '').trim().slice(0, 40);

export class WhatsAppStore extends DurableObject<Env> {
  protected unlocked: Unlocked | null = null;
  private get auth() { return this.keyed().auth; }
  protected get store() { return this.keyed().store; }
  private keyed(): Unlocked {
    if (!this.unlocked) throw new Error('locked');
    return this.unlocked;
  }
  protected session: Promise<SessionResult> | null = null;
  private phase: Phase = 'idle';
  private qr: string | null = null;
  private pairingCode: string | null = null;
  private lastPoll = 0;
  private sessionAdded = 0;
  private historyProgress: number | null = null;
  private events: string[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Signing in asks every new person's object whether they have an account. Creating tables to answer that
    // would leave storage behind for everyone, including people turned away because the service is full.
    // So tables are made when an account is, and an empty leftover from before that is erased.
    const sql = ctx.storage.sql;
    if (isLeftover(sql)) ctx.blockConcurrencyWhile(() => ctx.storage.deleteAll());
    else if (hasSchema(sql)) initSchema(sql, (fn) => ctx.storage.transactionSync(fn));
  }

  // ---------- accounts and keys (no key needed) ----------

  /** The stored account, and how long a login must wait if there have been too many wrong passwords. */
  account(): { record: AccountRecord | null; retryAfter: number } {
    const sql = this.ctx.storage.sql;
    if (!hasSchema(sql)) return { record: null, retryAfter: 0 };
    const row = sql.exec<{ v: string }>(`SELECT v FROM account WHERE k = 'record'`).toArray()[0];
    const until = Number(this.meta('locked_until') ?? 0);
    return { record: row ? JSON.parse(row.v) : null, retryAfter: Math.max(0, until - Date.now()) };
  }

  /** Create the account. False if there already is one, so two signups for the same login can't both win. */
  createAccount(record: AccountRecord, timezone: string): boolean {
    const sql = this.ctx.storage.sql;
    initSchema(sql);
    if (sql.exec(`SELECT 1 FROM account WHERE k = 'record'`).toArray().length) return false;
    sql.exec(`INSERT INTO account (k, v) VALUES ('record', ?)`, JSON.stringify(record));
    this.setMeta('tz', timezone);
    return true;
  }

  /** Slow down password guessing: five wrong passwords in a row, then longer and longer waits. */
  noteLogin(ok: boolean) {
    // a wrong password before there is an account: no tables yet (see the constructor), and nothing to lock
    if (!hasSchema(this.ctx.storage.sql)) return;
    if (ok) { this.setMeta('fails', '0'); this.setMeta('locked_until', '0'); return; }
    const fails = Number(this.meta('fails') ?? 0) + 1;
    this.setMeta('fails', String(fails));
    if (fails >= LOCK_AFTER) this.setMeta('locked_until', String(Date.now() + Math.min(MAX_LOCK_MS, 30_000 * 2 ** (fails - LOCK_AFTER))));
  }

  /** Swap in a new password wrapping for the same key. */
  replaceAccount(record: AccountRecord) {
    this.ctx.storage.sql.exec(`UPDATE account SET v = ? WHERE k = 'record'`, JSON.stringify(record));
  }

  timezone(): string { return this.meta('tz') ?? 'UTC'; }

  // ---------- more than one WhatsApp number (kept on the account's main object) ----------
  // The list holds slots and labels only, in the clear: deleting an account has to find every number without a key,
  // and a label like "Work" isn't private. Each extra number is its own object (see numberStub in auth.ts).

  /** This account's numbers, main first. An account that never added one has just the main number. */
  numbers(): { slot: number; label: string }[] {
    const raw = this.meta('numbers');
    const list = raw ? (JSON.parse(raw) as { slot: number; label: string }[]) : [];
    return list.length ? list : [{ slot: 1, label: 'Main' }];
  }
  /** Reserve the next free slot for another number. Null if the account already has `max`. */
  addNumber(label: string, max: number): number | null {
    const list = this.numbers();
    if (list.length >= max) return null;
    let slot = 2;
    while (list.some((n) => n.slot === slot)) slot++;
    list.push({ slot, label: cleanLabel(label) || `Number ${slot}` });
    this.setMeta('numbers', JSON.stringify(list));
    return slot;
  }
  labelNumber(slot: number, label: string): boolean {
    const list = this.numbers();
    const n = list.find((x) => x.slot === slot);
    if (!n || !cleanLabel(label)) return false;
    n.label = cleanLabel(label);
    this.setMeta('numbers', JSON.stringify(list));
    return true;
  }
  dropNumber(slot: number) {
    if (slot === 1) return;
    this.setMeta('numbers', JSON.stringify(this.numbers().filter((n) => n.slot !== slot)));
  }

  /**
   * A step in this number's life (link, relink, first_tool_call, ...). Nothing here; a deployment's subclass (see
   * extension.ts) can count them for its operator. Counts, never who.
   */
  protected milestone(_step: string, _kind = 'step', _by = 1) {}

  /** The first tool call an agent makes on this number. True once, then false. */
  firstCall(): boolean {
    if (this.meta('first_call')) return false;
    this.setMeta('first_call', '1');
    if (this.meta('ever_linked')) this.milestone('first_tool_call'); // numbers linked before counting began don't count
    return true;
  }

  /** The pairing log of the running session, if it is a pairing. */
  private trail: ((step: string, extra?: Record<string, unknown>) => void) | null = null;

  /** Messages the last pull couldn't decrypt, when there were enough to mean the encryption sessions are broken. */
  undecryptable(): { n: number; at: number } | null {
    const v = this.meta('undecryptable');
    return v ? JSON.parse(v) : null;
  }

  /** Is a phone linked? Remembered in the clear because it is asked before there is a key. */
  isPaired(): boolean { return this.meta('paired') === '1'; }

  /** In the clear, no key needed. Protected so a deployment's subclass (see extension.ts) can keep its own flags. */
  protected meta(k: string): string | null {
    return this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0]?.v ?? null;
  }
  protected setMeta(k: string, v: string) {
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, k, v);
  }

  /**
   * Hand this object the user's data key (base64) for the rest of this request and the session it may start.
   * The first call after an upgrade from the plaintext release encrypts what was stored. A wrong key is refused.
   */
  unlock(dek: string) {
    if (this.unlocked?.dek === dek) return;
    const sql = this.ctx.storage.sql;
    if (!hasSchema(sql)) throw new Error('no account');
    const tx = <T>(fn: () => T) => this.ctx.storage.transactionSync(fn);
    const vault = Vault.fromBase64(dek);
    if (isLegacy(sql)) migrateLegacy(sql, vault, tx);
    const canary = this.meta('canary');
    if (canary) {
      try { vault.open(Buffer.from(canary, 'base64'), 'canary'); } catch { throw new Error('wrong key'); }
    } else {
      this.setMeta('canary', b64(vault.seal('ok', 'canary')));
    }
    // told on every unlock and every creds save; only a change is worth a write
    // the store and keys write through a counter, so each pull can log what it wrote (see write-tally.ts)
    const counted = countingSql(sql, this.writes);
    const auth = sqliteAuthState(counted, vault, (paired) => {
      const v = paired ? '1' : '0';
      if (paired && this.meta('paired') !== '1') { // a phone just linked (or relinked), not an old link reloading
        this.milestone(this.meta('ever_linked') ? 'relink' : 'link');
        this.setMeta('ever_linked', '1');
      }
      if (this.meta('paired') !== v) this.setMeta('paired', v);
    }, this.writes);
    this.unlocked = { dek, vault, auth, store: new Store(counted, tx, vault, this.writes) };
  }

  private writes = new WriteTally();

  protected note(msg: string) {
    this.events.push(`${new Date().toISOString().slice(11, 19)} ${msg}`);
    if (this.events.length > 80) this.events.shift();
  }

  // ---------- RPC for the Worker ----------

  /** Everything the pairing page needs, and a heartbeat that keeps the pairing session alive. */
  pairStatus() {
    this.lastPoll = Date.now();
    let qrSvg: string | null = null;
    if (this.qr) {
      const q = qrcode(0, 'M');
      q.addData(this.qr);
      q.make();
      qrSvg = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    }
    return {
      paired: this.auth.isPaired(),
      phase: this.phase,
      running: Boolean(this.session),
      progress: this.historyProgress,
      unnamed: this.session ? 0 : this.store.unnamedCount(), // counting names is wasted work while history is still arriving
      qrSvg,
      pairingCode: this.pairingCode,
      ...this.standing(),
      ...this.store.counts(),
    };
  }

  /** Begin (or continue) a pairing session. Runs in the alarm so it outlives this request. */
  async startPairing() {
    this.lastPoll = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE k = 'full'`);
    if (!this.session) {
      this.session = this.runSession({ pairing: true, maxMs: PAIR_MAX_MS, idleMs: 8_000 })
        .finally(() => { this.session = null; });
      await this.ctx.storage.setAlarm(Date.now() + 50);
    }
  }

  /**
   * A code to type into WhatsApp instead of scanning. WhatsApp only takes the request once it would show a QR code,
   * so wait for one (the socket may also restart once on the way). One retry if the connection drops mid-request.
   */
  async requestPairingCode(phone: string) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) throw new Error('That number looks too short or too long. Include the country code.');
    await this.startPairing();
    const ready = async () => {
      for (let i = 0; i < 80 && !(this.sock && this.qr); i++) await new Promise((r) => setTimeout(r, 250));
      if (!this.sock || !this.qr) throw new Error('WhatsApp did not answer in time. Try again in a minute.');
      return this.sock;
    };
    // a code request that failed earlier leaves its number behind as the account's identity, and then the socket
    // tries to log in as that number instead of offering a fresh pairing, so start from clean credentials
    if (!this.auth.isPaired() && this.auth.state.creds.me) { this.trail?.('reset_previous_code'); this.resetPairing(); }
    for (let attempt = 0; ; attempt++) {
      try {
        this.pairingCode = await (await ready()).requestPairingCode(digits);
        this.note('pairing code issued');
        this.trail?.('code_issued', { attempt });
        return this.pairingCode;
      } catch (e: any) {
        this.note(`pairing code failed: ${e?.message}`);
        this.trail?.('code_failed', { attempt, why: redact(String(e?.message ?? '')).slice(0, 120) });
        if (!this.auth.isPaired()) this.resetPairing();
        if (attempt >= 1) throw e;
      }
    }
  }

  /** Forget a half-finished pairing and reconnect with fresh credentials, so WhatsApp offers a new QR. */
  private resetPairing() {
    this.auth.clear();
    this.pairingCode = null;
    this.qr = null;
    try { this.sock?.end(undefined); } catch {} // the session reconnects with the cleared credentials
  }

  async alarm() {
    await this.session?.catch(() => {}); // holding the alarm open keeps the DO alive while the session runs
  }

  /** Unlink this device on WhatsApp's side (so it vanishes from the phone's list), then forget the session. Messages stay. */
  async logout() {
    if (this.auth.isPaired()) {
      try {
        await this.unlinkOnServer();
      } catch (e: any) {
        this.note(`server-side unlink failed: ${e?.message}; remove the device in WhatsApp > Linked Devices`);
      }
    }
    this.auth.clear();
    this.ctx.storage.sql.exec(`DELETE FROM meta WHERE k IN ('last_pull', 'pull_failed')`);
  }

  private async unlinkOnServer() {
    try {
      await this.unlinkOnce();
    } catch (e) {
      if ((e as any)?.code !== VERSION_REFUSED || !(await useLiveVersion())) throw e;
      await this.unlinkOnce();
    }
  }

  private async unlinkOnce() {
    const sock = makeWASocket({ ...waVersion(), auth: this.auth.state, logger: silent(), markOnlineOnConnect: false, getMessage: async () => undefined });
    try {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out connecting')), 20_000);
        sock.ev.on('connection.update', (u) => {
          if (u.connection === 'open') { clearTimeout(t); resolve(); }
          if (u.connection === 'close') { clearTimeout(t); reject(Object.assign(new Error('closed before open'), { code: (u.lastDisconnect?.error as any)?.output?.statusCode })); }
        });
      });
      await sock.logout();
    } finally {
      try { sock.end(undefined); } catch {}
    }
  }

  /** Unlink from WhatsApp and erase everything this person has here: messages, names, keys, the account itself. */
  async destroy() {
    try { await this.logout(); } catch {}
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.unlocked = null; // a later sign-up on this login makes fresh tables in createAccount
  }

  /** The linked phone's own number, like +14155550123. Null until a phone is linked. */
  private phone(): string | null {
    const id = this.auth.isPaired() ? this.auth.state.creds.me?.id : undefined;
    return id ? '+' + id.split(/[:@]/)[0] : null;
  }

  /** One number's card on the person's page: linked or not, which phone, how much is stored, and any import underway. */
  cardInfo() {
    return {
      paired: this.auth.isPaired(), phone: this.phone(), running: Boolean(this.session), progress: this.historyProgress,
      lastPull: this.lastPull(), failure: this.lastFailure(), sendingSwitch: this.sendingSwitch(), ...this.standing(), ...this.store.counts(),
    };
  }

  linkInfo() {
    return { paired: this.auth.isPaired(), phone: this.phone(), lastPull: this.lastPull(), failure: this.lastFailure(), sendingSwitch: this.sendingSwitch(), undecryptable: this.undecryptable(), unnamed: this.store.unnamedCount(), ...this.standing(), ...(this.meta('full') === '1' ? { fullReason: this.fullReason() } : {}), ...this.store.counts() };
  }

  lastPull(): number {
    return Number(this.store.getMeta('last_pull') ?? 0);
  }

  /** The last pull, if it failed. A pull that works clears it. */
  private lastFailure(): PullFailure | null {
    const v = this.meta('pull_failed');
    return v ? JSON.parse(v) : null;
  }

  /**
   * Anything about this number a deployment's subclass wants the pages and the agent to see (see extension.ts), added
   * to linkInfo(), cardInfo() and pairStatus(). `full`: it stopped adding messages (see afterBatch).
   */
  protected standing(): Record<string, unknown> {
    return { full: this.meta('full') === '1' };
  }

  /** The stored size: messages, and bytes on disk. */
  protected size() {
    return { messages: this.store.counts().messages, bytes: this.ctx.storage.sql.databaseSize ?? 0 };
  }

  /** Counts a subclass adds to the operator's /debug view. Never content. */
  protected debugExtra(): Record<string, unknown> { return {}; }
  /** Hooks for a deployment's subclass (see extension.ts). Here they do nothing. */
  /** Before each pull or pairing session, with the store unlocked. */
  protected beforeSession(_opts: { pairing: boolean }): void {}
  /** After each batch of messages arrives. 'stop' ends the session and marks the number full, so pulls stop until roomToGrow(). */
  protected afterBatch(): 'stop' | void {}
  /** May a full number take messages again? */
  protected roomToGrow(): boolean { return true; }
  /** Why a full number isn't taking messages, for the agent. */
  protected fullReason(): string { return 'This number has stopped adding new messages.'; }

  /** Pull anything new from WhatsApp. Safe to call concurrently; callers share one session. */
  async pull(): Promise<SessionResult> {
    if (!this.auth.isPaired()) throw new Error('not paired');
    if (this.meta('full') === '1') {
      if (!this.roomToGrow()) throw new Error(this.fullReason());
      this.ctx.storage.sql.exec(`DELETE FROM meta WHERE k = 'full'`); // room again
    }
    if (!this.session) {
      this.session = this.runSession({ pairing: false, maxMs: PULL_MAX_MS, idleMs: 4_000 })
        .finally(() => { this.session = null; });
      await this.ctx.storage.setAlarm(Date.now() + 50); // the alarm waits on the session, so it outlives this request
    }
    return this.session;
  }

  /**
   * Pull, but answer within `waitMs` (less if a pull was already running). A pull that isn't done by then carries on
   * in the background and the answer says so, with what has arrived so far.
   */
  async pullFor(waitMs = ANSWER_MS, joinMs = JOIN_MS): Promise<SessionResult> {
    const joining = Boolean(this.session);
    const started = Date.now();
    const session = this.pull();
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), joining ? Math.min(waitMs, joinMs) : waitMs));
    const done = await Promise.race([session, timeout]);
    return done ?? { reason: 'still_running', added: this.sessionAdded, ms: Date.now() - started, failed: false, running: true };
  }

  /** Pull if the store is older than maxAgeMs. Returns null if it was fresh enough. */
  /** `waitMs`: how long to wait for the pull, including one already running, before answering anyway. */
  async pullIfStale(maxAgeMs: number, waitMs?: number): Promise<SessionResult | null> {
    if (Date.now() - this.lastPull() < maxAgeMs) return null;
    const f = this.lastFailure();
    if (f && !this.session && Date.now() - f.at < RETRY_MS) throw new Error(`${f.reason}. ${FAILURE_HINT}`);
    const r = waitMs ? await this.pullFor(waitMs, waitMs) : await this.pullFor();
    if (r.failed) throw new Error(`${r.reason}. ${FAILURE_HINT}`);
    return r;
  }

  /** What is safe to show without a key: the state of the session and its log. Never message content. */
  debug() {
    const one = (q: string) => this.ctx.storage.sql.exec<{ n: number }>(q).toArray()[0].n;
    return {
      phase: this.phase, paired: this.isPaired(), unlocked: Boolean(this.unlocked), lastPull: Number(this.meta('last_pull') ?? 0),
      messages: one(`SELECT COUNT(*) n FROM messages`), events: this.events, ...this.debugExtra(),
    };
  }

  // ---------- queries (all read-only) ----------

  listChats(query: string | undefined, limit: number) { return this.store.listChats(query, limit); }
  resolveChat(ref: string) { return this.store.resolveChat(ref); }
  getMessages(o: Parameters<Store['getMessages']>[0]) { return this.store.getMessages(o); }
  search(o: Parameters<Store['search']>[0]): ReturnType<Store['search']> & Record<string, unknown> { return this.store.search(o); }
  counts() { return this.store.counts(); }
  unnamedChats(limit: number) { return this.store.unnamedChats(limit); }
  unanswered(o: Parameters<Store['unanswered']>[0]) { return this.store.unanswered(o); }
  whatsNew(o: Parameters<Store['whatsNew']>[0]) { return this.store.whatsNew(o); }
  setNames(rows: { jid: string; name: string }[]) { return this.store.setCustomNames(rows); }

  // ---------- media ----------

  /**
   * Download one message's file. WhatsApp keeps a file on its servers for a few weeks; after that the phone is
   * asked to upload it again, which needs the phone online and still holding it. The bytes are returned, never kept.
   */
  /** What a message's file is, from what was stored with the message: no download. */
  mediaInfo(chat: string, id: string): { ok: true; kind: MediaKind; mime: string; name?: string; size?: number } | { ok: false; error: string } {
    const m = this.store.media(chat, id);
    if (!m) return { ok: false, error: 'there is no message with that id in that chat' };
    if (!m.ref) return { ok: false, error: 'that message has no file this server can fetch' };
    return { ok: true, kind: m.ref.k, mime: m.ref.mime ?? 'application/octet-stream', ...(m.ref.name ? { name: m.ref.name } : {}), ...(m.ref.len ? { size: m.ref.len } : {}) };
  }

  /** The file itself, for a download link: raw bytes rather than base64, up to LINK_MAX_BYTES. */
  async fetchMediaFile(chat: string, id: string): Promise<
    { ok: true; kind: MediaKind; mime: string; name?: string; bytes: Uint8Array; size: number } | { ok: false; error: string }
  > {
    const got = await this.mediaBytes(chat, id, LINK_MAX_BYTES);
    if (!got.ok) return got;
    const { ref, bytes } = got;
    return { ok: true, kind: ref.k, mime: ref.mime ?? 'application/octet-stream', ...(ref.name ? { name: ref.name } : {}), bytes, size: bytes.length };
  }

  async fetchMedia(chat: string, id: string): Promise<
    { ok: true; kind: MediaKind; mime: string; name?: string; data: string; size: number; reuploaded: boolean } | { ok: false; error: string }
  > {
    const got = await this.mediaBytes(chat, id);
    if (!got.ok) return got;
    const { ref, bytes, reuploaded } = got;
    return {
      ok: true, kind: ref.k, mime: ref.mime ?? 'application/octet-stream', ...(ref.name ? { name: ref.name } : {}),
      data: Buffer.from(bytes).toString('base64'), size: bytes.length, reuploaded,
    };
  }

  private async mediaBytes(chat: string, id: string, maxBytes = MEDIA_MAX_BYTES): Promise<{ ok: true; ref: MediaRef; bytes: Uint8Array; reuploaded: boolean } | { ok: false; error: string }> {
    const m = this.store.media(chat, id);
    if (!m) return { ok: false, error: 'there is no message with that id in that chat' };
    const ref = m.ref;
    if (!ref) return { ok: false, error: 'that message has no file this server can fetch. Files from before this server kept download keys come back after a relink (stored messages are kept)' };
    let got = await downloadMedia(ref, maxBytes);
    if (got.ok) return { ok: true, ref, bytes: got.bytes, reuploaded: false };
    if (!got.expired) return { ok: false, error: got.error };
    const why = got.error;
    try {
      const loc = await this.reupload(id, ref);
      this.store.setMediaLocation(chat, id, loc);
      got = await downloadMedia({ ...ref, ...loc }, maxBytes);
    } catch (e: any) {
      this.note(`media re-upload: ${e?.message}`);
      return { ok: false, error: `${why}, and asking the phone to upload it again failed (${e?.message}). The phone has to be online and still have the file` };
    }
    return got.ok ? { ok: true, ref, bytes: got.bytes, reuploaded: true } : { ok: false, error: got.error };
  }

  /**
   * Voice notes to text, kept with each message so a note is transcribed once and search finds its words after.
   * One result per id, in order.
   */
  async transcribeAudio(chat: string, ids: string[]): Promise<{ id: string; ok: boolean; text: string }[]> {
    const ai = this.env.AI;
    if (!ai) return ids.map((id) => ({ id, ok: false, text: 'transcription is not set up on this server' }));
    const one = async (id: string): Promise<{ id: string; ok: boolean; text: string }> => {
      const m = this.store.media(chat, id);
      if (m?.transcript) return { id, ok: true, text: m.transcript };
      if (m?.ref && m.ref.k !== 'audio') return { id, ok: false, text: `that is ${m.ref.k === 'image' ? 'an' : 'a'} ${m.ref.k}, not a voice note` };
      const got = await this.mediaBytes(chat, id, MAX_AUDIO_BYTES);
      if (!got.ok) return { id, ok: false, text: got.error };
      try {
        const text = (await transcribe(ai, got.bytes, { mime: got.ref.mime, model: this.env.TRANSCRIBE_MODEL })) || '[no speech]';
        this.store.setTranscript(chat, id, text);
        return { id, ok: true, text };
      } catch (e: any) {
        this.note(`transcribe: ${e?.message}`.slice(0, 300));
        return { id, ok: false, text: `transcription failed (${e?.message ?? 'unknown error'})` };
      }
    };
    // a note takes a few seconds, so four at a time keeps a full batch inside an agent's patience
    const out: { id: string; ok: boolean; text: string }[] = new Array(ids.length);
    let next = 0;
    const worker = async () => { for (let i = next++; i < ids.length; i = next++) out[i] = await one(ids[i]); };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    return out;
  }

  /** Ask the phone to put an expired file back on WhatsApp's servers. */
  private async reupload(id: string, ref: MediaRef): Promise<{ path?: string; url?: string }> {
    const field = `${ref.k}Message`;
    const content = { mediaKey: Buffer.from(ref.key, 'base64'), directPath: ref.path, url: ref.url, mimetype: ref.mime };
    const message = { key: { ...ref.rk, id }, message: { [field]: content } };
    return this.withSocket(async (sock) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the phone did not answer')), REUPLOAD_WAIT_MS); });
      try {
        const updated: any = await Promise.race([sock.updateMediaMessage(message as any), timeout]);
        const c = updated?.message?.[field] ?? content;
        return { path: c.directPath ?? undefined, url: c.url ?? undefined };
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /** Run fn on an open socket, starting a pull if none is running, and keeping the session from ending meanwhile. */
  private async withSocket<T>(fn: (sock: WASocket) => Promise<T>): Promise<T> {
    if (!this.auth.isPaired()) throw new Error('WhatsApp is not linked');
    this.holds++;
    try {
      if (!this.session) void this.pull().catch(() => {});
      for (let i = 0; i < 80 && !(this.sock && this.phase === 'syncing'); i++) await new Promise((r) => setTimeout(r, 250));
      if (!this.sock || this.phase !== 'syncing') throw new Error('could not connect to WhatsApp');
      return await fn(this.sock);
    } finally {
      this.holds--;
    }
  }

  // ---------- Telegram (see telegram.ts): what is kept between calls, sealed like everything else ----------

  tgLoad(): TgState | null {
    const raw = this.meta('telegram');
    return raw ? this.keyed().vault.open<TgState>(Buffer.from(raw, 'base64'), 'telegram') : null;
  }
  tgSave(state: TgState | null) {
    this.setMeta('telegram', state ? b64(this.keyed().vault.seal(state, 'telegram')) : '');
  }

  // ---------- sending (see outbox.ts; off unless ENABLE_SENDING is "yes") ----------

  // the image a draft carries, sealed, under this key and the draft's id

  private justSent = new Map<string, proto.IMessage>();

  private outbox(): OutboxState {
    const raw = this.meta('outbox');
    const s = raw ? this.keyed().vault.open<OutboxState>(Buffer.from(raw, 'base64'), 'outbox') : emptyOutbox();
    const now = tidy(s, Date.now(), new Date().toISOString().slice(0, 10));
    // a draft that expired takes its image along right away, not at the next save
    for (const d of s.drafts) if (d.image && !now.drafts.some((x) => x.id === d.id) && this.meta(IMAGE_KEY + d.id)) this.setMeta(IMAGE_KEY + d.id, '');
    return now;
  }
  private saveOutbox(s: OutboxState) {
    // an image lives only as long as its draft: whatever draft is gone (sent, expired, dropped) takes its image along
    const raw = this.meta('outbox');
    const before = raw ? this.keyed().vault.open<OutboxState>(Buffer.from(raw, 'base64'), 'outbox').drafts : [];
    for (const d of before) if (d.image && !s.drafts.some((x) => x.id === d.id)) this.setMeta(IMAGE_KEY + d.id, '');
    this.setMeta('outbox', b64(this.keyed().vault.seal(s, 'outbox')));
  }
  /** This number's switch as stored: null until the person touches it (see sendingAllowed). */
  sendingSwitch(): string | null { return this.meta('sending'); }
  /** Flip it. Called from the signed-in page only. Turning it off also drops drafts still waiting. */
  setSending(on: boolean) {
    this.setMeta('sending', on ? 'on' : 'off');
    if (!on) this.saveOutbox({ ...this.outbox(), drafts: [] });
  }
  private sendingOn(slot: number) {
    if (this.env.ENABLE_SENDING !== 'yes') throw new Error('sending is turned off on this server');
    if (!sendingAllowed(this.sendingSwitch(), slot)) throw new Error('sending is turned off for this number. Only the user can turn it on, signed in on the page of this server');
  }

  /** Store a draft for a chat that already exists here. Sends nothing. */
  draftMessage(jid: string, text: string, slot: number, withImage = false): { ok: true; draft: Draft } | { ok: false; error: string } {
    try {
      this.sendingOn(slot);
      const chat = this.store.listChats(jid, 1_000).find((c) => c.jid === jid);
      if (!chat) throw new Error('there is no conversation with that chat yet. A new one can only be started with a phone number');
      const draft: Draft = { id: crypto.randomUUID().slice(0, 8), jid, name: chat.name, text, at: Date.now(), ...(withImage ? { image: {} } : {}) };
      this.saveOutbox(addDraft(this.outbox(), draft));
      return { ok: true, draft };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'unknown error' }; }
  }

  /**
   * Tell WhatsApp the user has read one chat, up to a moment: the chat stops showing as unread on their phone, and
   * in a direct chat the sender may see the read ticks. Only what arrived since the last time is marked, and never
   * anything after `until`, so that messages nobody has looked at yet stay unread.
   *
   * Two things are sent. Read receipts for the messages, each naming its sender the way the group addresses its
   * members today (a group can address them by a private id in place of the phone number, and a receipt that names
   * the other form is ignored). And the chat's own read state, which is what clears the unread badge on the user's
   * devices even where messages older than the ones named here were unread too.
   */
  // ---------- reminders waiting for the phone (see reminders.ts) ----------

  /** The id of the link the phone takes them with, or null. In the clear: it is asked when there is no key. */
  reminderFeedId(): string | null { return this.meta('reminder-feed') || null; }
  private reminderKey(): Buffer | null {
    const raw = this.meta('reminder-key');
    return raw ? Buffer.from(this.keyed().vault.open<string>(Buffer.from(raw, 'base64'), 'reminder-key'), 'base64') : null;
  }
  private waitingReminders(): string[] {
    const raw = this.meta('reminder-queue');
    return raw ? JSON.parse(raw) : [];
  }
  /**
   * A new link: a fresh key for what waits, filed under the link's id, so the link before it opens nothing any more.
   * What was waiting moves to the new key. Returns the key, for the link to carry.
   */
  newReminderFeed(id: string): string {
    const old = this.reminderKey(), key = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
    const kept = old ? this.waitingReminders().map((b) => openReminder(old, b)).filter((r): r is Reminder => r !== null) : [];
    this.setMeta('reminder-key', b64(this.keyed().vault.seal(key.toString('base64'), 'reminder-key')));
    this.setMeta('reminder-feed', id);
    this.setMeta('reminder-queue', JSON.stringify(kept.map((r) => sealReminder(key, r))));
    for (const k of ['reminder-asked', 'reminder-given']) this.setMeta(k, ''); // the phone has not come by with this link yet
    return key.toString('base64');
  }
  /** No link any more, and nothing waiting. */
  dropReminderFeed() {
    for (const k of ['reminder-key', 'reminder-feed', 'reminder-queue', 'reminder-asked', 'reminder-given']) this.setMeta(k, '');
  }
  queueReminder(r: Reminder): { ok: true; waiting: number } | { ok: false; error: 'no link' | 'full' } {
    const key = this.reminderFeedId() ? this.reminderKey() : null;
    if (!key) return { ok: false, error: 'no link' };
    const q = this.waitingReminders();
    if (q.length >= MAX_WAITING) return { ok: false, error: 'full' };
    q.push(sealReminder(key, r));
    this.setMeta('reminder-queue', JSON.stringify(q));
    return { ok: true, waiting: q.length };
  }
  /**
   * What waits, for whoever holds the link, and nothing waits after. Needs no key of this object's: the link carries
   * the one these were sealed with. Null for any link but the current one.
   */
  takeReminders(id: string): string[] | null {
    if (!id || id !== this.reminderFeedId()) return null;
    const q = this.waitingReminders(), now = Math.floor(Date.now() / 1000);
    this.setMeta('reminder-asked', String(now)); // every visit, so a shortcut that stopped coming shows
    if (q.length) {
      this.setMeta('reminder-queue', '[]');
      this.setMeta('reminder-given', `${now}:${q.length}`);
    }
    return q;
  }
  /** How things stand, without what any reminder says. */
  reminderStatus(): { link: boolean; waiting: number; asked: number | null; given: { at: number; n: number } | null } {
    const g = (this.meta('reminder-given') || '').split(':').map(Number);
    return { link: Boolean(this.reminderFeedId()), waiting: this.waitingReminders().length, asked: Number(this.meta('reminder-asked')) || null, given: g.length === 2 && g[0] ? { at: g[0], n: g[1] } : null };
  }

  async markRead(jid: string, until: number, slot: number, since?: number): Promise<{ ok: true; name: string; marked: number; upTo: number; synced?: boolean; why?: string; unknown?: number } | { ok: false; error: string }> {
    try {
      this.sendingOn(slot);
      if (!sendable(jid)) throw new Error('that kind of chat cannot be marked as read');
      const chat = this.store.listChats(jid, 1_000).find((c) => c.jid === jid);
      if (!chat) throw new Error('there is no such chat');
      const now = Math.floor(Date.now() / 1000);
      const raw = this.meta('read-marks');
      const marks = raw ? this.keyed().vault.open<Record<string, number>>(Buffer.from(raw, 'base64'), 'read-marks') : {};
      const rows = this.store.incomingBetween(jid, since ?? marks[jid] ?? now - READ_BACK_SECONDS, Math.min(until, now), READ_AT_ONCE);
      if (!rows.length) return { ok: true, name: chat.name, marked: 0, upTo: marks[jid] ?? 0 };
      const upTo = rows[rows.length - 1]!.ts;
      const done = await this.withSocket(async (sock) => {
        let keys = rows.map((r) => ({ remoteJid: jid, id: r.id, fromMe: false, ...(r.participant ? { participant: r.participant } : {}) }));
        let unknown = 0;
        if (jid.endsWith('@g.us')) {
          const group = await sock.groupMetadata(jid).catch(() => null);
          if (group) {
            const lidOf = new Map<string, string>(), numberOf = new Map<string, string>();
            for (const p of group.participants as { id: string; phoneNumber?: string; lid?: string }[]) {
              const id = jidNormalizedUser(p.id), other = p.phoneNumber ?? p.lid;
              if (!other) continue;
              const [lid, number] = id.endsWith('@lid') ? [id, jidNormalizedUser(other)] : [jidNormalizedUser(other), id];
              lidOf.set(number, lid); numberOf.set(lid, number);
            }
            const byLid = (group.addressingMode as string) === 'lid';
            keys = keys.map((k) => {
              if (!k.participant || k.participant.endsWith('@lid') === byLid) return k;
              const as = byLid ? lidOf.get(k.participant) : numberOf.get(k.participant);
              if (!as) { unknown++; return k; }
              return { ...k, participant: as };
            });
          }
        }
        await sock.readMessages(keys);
        let synced = false, why: string | undefined;
        try {
          await sock.chatModify({ markRead: true, lastMessages: [{ key: keys[keys.length - 1]!, messageTimestamp: upTo }] }, jid);
          synced = true;
        } catch (e: any) { why = e?.message ?? 'unknown error'; }
        return { synced, why, unknown };
      });
      this.setMeta('read-marks', b64(this.keyed().vault.seal({ ...marks, [jid]: Math.max(upTo, marks[jid] ?? 0) }, 'read-marks')));
      return { ok: true, name: chat.name, marked: rows.length, upTo, synced: done.synced, ...(done.why ? { why: done.why } : {}), ...(done.unknown ? { unknown: done.unknown } : {}) };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'unknown error' }; }
  }

  /**
   * Store a draft for a phone number there is no conversation with yet. WhatsApp is asked first whether the number has
   * an account, and answers with the account's own form of the number, which is where the draft goes. Sends nothing.
   */
  async draftToNumber(typed: string, text: string, slot: number, withImage = false): Promise<{ ok: true; draft: Draft; typed: string; known: boolean } | { ok: false; error: string }> {
    try {
      this.sendingOn(slot);
      const digits = cleanPhone(typed);
      // a number there is already a conversation with needs no lookup and is no new conversation
      const direct = `${digits}@s.whatsapp.net`;
      if (this.store.listChats(direct, 1_000).some((c) => c.jid === direct)) {
        const r = this.draftMessage(direct, text, slot, withImage);
        return r.ok ? { ...r, typed: digits, known: true } : r;
      }
      this.saveOutbox(countLookup(this.outbox()));
      const found = await this.withSocket(async (sock) => (await sock.onWhatsApp(digits)) ?? []);
      const hit = found.find((f) => f.exists && /^\d+(:\d+)?@s\.whatsapp\.net$/.test(f.jid));
      if (!hit) throw new Error(`WhatsApp has no account for +${digits}. Check the number with the user`);
      const jid = `${hit.jid.split('@')[0]!.split(':')[0]}@s.whatsapp.net`;
      if (this.store.listChats(jid, 1_000).some((c) => c.jid === jid)) {
        const r = this.draftMessage(jid, text, slot, withImage);
        return r.ok ? { ...r, typed: digits, known: true } : r;
      }
      const draft: Draft = { id: crypto.randomUUID().slice(0, 8), jid, name: this.store.chatName(jid), text, at: Date.now(), fresh: true, ...(withImage ? { image: {} } : {}) };
      this.saveOutbox(addDraft(this.outbox(), draft));
      return { ok: true, draft, typed: digits, known: false };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'unknown error' }; }
  }

  /**
   * Keep the image for a draft, sealed, until the draft is sent or gone. Checked by its own bytes: a JPEG or PNG of
   * a bounded size. Returns its fingerprint, which the send has to repeat.
   */
  attachDraftImage(id: string, bytes: Uint8Array, slot: number, thumb?: string): { ok: true; sha256: string; mime: string; width: number; height: number; size: number } | { ok: false; error: string } {
    try {
      this.sendingOn(slot);
      if (!bytes.length) throw new Error('the upload is empty');
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`the image is larger than ${MAX_IMAGE_BYTES / 1024} KB. Make it smaller (about 1600 pixels on the long side, JPEG) and upload again`);
      const info = sniffImage(bytes);
      if (!info) throw new Error('that file is not a JPEG or PNG image');
      const t = thumb ? Buffer.from(thumb, 'base64') : null;
      const small = t && t.length <= MAX_THUMB_BYTES && sniffImage(t)?.mime === 'image/jpeg' ? t.toString('base64') : undefined;
      const sha = sha256(bytes).toString('hex');
      const next = attachImage(this.outbox(), id, { sha, mime: info.mime, size: bytes.length, width: info.width, height: info.height, ...(small ? { thumb: small } : {}) });
      this.setMeta(IMAGE_KEY + id, this.keyed().vault.sealRaw(bytes, 'outbox-image').toString('base64'));
      this.saveOutbox(next);
      return { ok: true, sha256: sha, mime: info.mime, width: info.width, height: info.height, size: bytes.length };
    } catch (e: any) { return { ok: false, error: e?.message ?? 'unknown error' }; }
  }

  /**
   * Send one draft, at most once. It is taken out of the outbox before anything is awaited, so two calls can't both
   * send it; it goes back only if the connection failed before WhatsApp was handed anything.
   */
  async sendDraft(q: { id: string; chat: string; text: string; imageSha?: string }, slot: number): Promise<{ ok: true; name: string; confirmed: boolean } | { ok: false; error: string; unsure?: boolean }> {
    let handed = false;
    let draft: Draft | null = null;
    let pictureSealed: string | null = null;
    try {
      this.sendingOn(slot);
      const t = takeDraft(this.outbox(), q);
      draft = t.draft;
      // read the image before the draft leaves the outbox, since saving the outbox without the draft erases it
      pictureSealed = draft.image ? this.meta(IMAGE_KEY + draft.id) : null;
      if (draft.image && !pictureSealed) { draft = null; throw new Error('the image for this draft is gone. Draft it again'); }
      const picture = pictureSealed ? this.keyed().vault.openRaw(Buffer.from(pictureSealed, 'base64'), 'outbox-image') : null;
      this.saveOutbox(t.state);
      const { jid, text, name, image } = draft;
      return await this.withSocket(async (sock) => {
        const messageId = generateMessageIDV2(sock.user?.id);
        if (picture && image) {
          // encrypt and upload first: if that fails nothing was sent, and the draft (with its image) goes back
          const e = await encryptMedia(picture);
          const up = await uploadEncrypted(await sock.refreshMediaConn(false), e);
          const content: proto.IMessage = { imageMessage: {
            url: up.url, directPath: up.directPath, mediaKey: e.mediaKey, fileEncSha256: e.fileEncSha256, fileSha256: e.fileSha256,
            fileLength: e.fileLength, mimetype: image.mime, width: image.width, height: image.height, mediaKeyTimestamp: Math.floor(Date.now() / 1000),
            ...(text ? { caption: text } : {}), ...(image.thumb ? { jpegThumbnail: Buffer.from(image.thumb, 'base64') } : {}),
          } };
          const full = generateWAMessageFromContent(jid, content, { userJid: sock.user!.id, messageId });
          this.justSent.set(messageId, full.message!);
          if (this.justSent.size > 20) this.justSent.delete(this.justSent.keys().next().value!);
          const ack = (sock.waitForMessage(messageId, 20_000) as Promise<any>).catch(() => undefined);
          handed = true;
          await sock.relayMessage(jid, full.message!, { messageId });
          try { await sock.upsertMessage(full, 'append'); } catch { /* it went out; only this server's own copy of the chat lacks it */ }
          const a = await ack;
          if (a?.attrs?.error) return { ok: false as const, error: `WhatsApp refused it (code ${a.attrs.error})` };
          await new Promise((r) => setTimeout(r, 3_000));
          return { ok: true as const, name, confirmed: Boolean(a) };
        }
        this.justSent.set(messageId, { conversation: text });
        if (this.justSent.size > 20) this.justSent.delete(this.justSent.keys().next().value!);
        // listen before sending, so a quick answer isn't missed
        const ack = (sock.waitForMessage(messageId, 15_000) as Promise<any>).catch(() => undefined);
        handed = true;
        await sock.sendMessage(jid, { text, linkPreview: null }, { messageId });
        const a = await ack;
        if (a?.attrs?.error) return { ok: false as const, error: `WhatsApp refused it (code ${a.attrs.error})` };
        await new Promise((r) => setTimeout(r, 3_000)); // stay a moment for a device that asks for it again
        return { ok: true as const, name, confirmed: Boolean(a) };
      });
    } catch (e: any) {
      if (draft && !handed) {
        const s = this.outbox();
        this.saveOutbox({ ...s, drafts: [...s.drafts, draft], sent: Math.max(0, s.sent - 1), fresh: Math.max(0, (s.fresh ?? 0) - (draft.fresh ? 1 : 0)) });
        if (pictureSealed) this.setMeta(IMAGE_KEY + draft.id, pictureSealed); // taking the draft out erased its image; it comes back with the draft
      }
      return { ok: false, error: e?.message ?? 'unknown error', ...(handed ? { unsure: true } : {}) };
    }
  }

  // ---------- the session ----------

  private sock: WASocket | null = null;
  /** Callers waiting on the open socket (a media re-upload). A session doesn't end for being idle while any wait. */
  private holds = 0;

  private runSession(opts: { pairing: boolean; maxMs: number; idleMs: number }): Promise<SessionResult> {
    const started = Date.now();
    const intervalsBefore = new Set(liveIntervals);
    this.sessionAdded = 0;
    this.historyProgress = null;
    this.writes.take(); // count this session only
    this.phase = 'connecting';
    this.qr = null;
    this.pairingCode = null;

    return new Promise<SessionResult>((resolve) => {
      let done = false;
      let lastActivity = Date.now();
      let backlogDelivered = false;
      let restarts = 0;
      let opened = false;
      let triedLive = false;
      let caughtUpAt = 0;
      let backlogAt = 0;
      let undecryptable = 0;
      let qrs = 0;
      const touch = () => { lastActivity = Date.now(); };
      /** Linking by phone code sometimes fails on WhatsApp's side with no reason given: log each step, numbers removed. */
      const trail = (step: string, extra: Record<string, unknown> = {}) => {
        if (opts.pairing) console.log(JSON.stringify({ pairing: { step, s: Math.round((Date.now() - started) / 1000), code: Boolean(this.pairingCode), ...extra } }));
      };
      this.trail = trail;
      this.beforeSession({ pairing: opts.pairing });

      /** After each batch of messages: a subclass's say (see afterBatch). */
      const guard = async () => {
        if (done) return;
        if (this.afterBatch() !== 'stop') return;
        this.note(`stopped adding messages (${this.store.counts().messages} stored)`);
        await finish('full');
        this.setMeta('full', '1');
      };

      const finish = async (reason: string) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        try { this.sock?.end(undefined); } catch {}
        this.sock = null;
        // stop the timers Baileys leaked, so the object can go idle and pick up new code
        for (const id of [...liveIntervals]) if (!intervalsBefore.has(id)) clearInterval(id);
        this.phase = 'idle';
        this.qr = null;
        this.pairingCode = null;
        const failed = pullFailed(reason, opened);
        if (this.auth.isPaired() && reason !== 'logged_out') {
          if (failed) this.setMeta('pull_failed', JSON.stringify({ reason, at: Date.now() } satisfies PullFailure));
          else {
            this.store.setMeta('last_pull', String(Date.now()));
            if (this.lastFailure()) this.ctx.storage.sql.exec(`DELETE FROM meta WHERE k = 'pull_failed'`);
          }
        }
        if (opened && !opts.pairing) {
          if (undecryptable >= UNDECRYPTABLE_WARN) this.setMeta('undecryptable', JSON.stringify({ n: undecryptable, at: Date.now() }));
          else if (!undecryptable && this.meta('undecryptable')) this.ctx.storage.sql.exec(`DELETE FROM meta WHERE k = 'undecryptable'`);
        }
        trail('end', { reason });
        this.trail = null;
        this.note(`session end: ${reason}, +${this.sessionAdded} messages`);
        console.log(JSON.stringify({ pull: { reason, pairing: opts.pairing, ms: Date.now() - started, added: this.sessionAdded, undecryptable, writes: this.writes.take() } }));
        resolve({ reason, added: this.sessionAdded, ms: Date.now() - started, failed });
      };

      const connect = () => {
        try { open(); } catch (e: any) { this.note(`connect error: ${e?.stack ?? e}`.slice(0, 600)); void finish('error'); }
      };
      const open = () => {
        const sock = makeWASocket({
          ...waVersion(),
          auth: this.auth.state,
          logger: silent((lvl, a) => {
            const line = `${lvl}: ${a.map(show).join(' ').slice(0, 300)}`;
            this.note(line);
            trail('log', { line: redact(line) });
          }),
          syncFullHistory: true,
          // no custom `browser`: WhatsApp lists this as "Google Chrome (Mac OS)", but a name of our own (tried
          // Dec 2026) made linking by phone code fail, and that is the only way to link from a phone alone
          markOnlineOnConnect: false, // stay invisible so the phone keeps notifying
          generateHighQualityLinkPreview: false,
          // a recipient's device that couldn't read a message asks for it again; only what was just sent is kept, in memory
          getMessage: async (key) => (key.id ? this.justSent.get(key.id) : undefined),
        });
        this.sock = sock;

        sock.ev.process(async (ev) => {
          if (ev['messaging-history.set'] || ev['messages.upsert']) touch();
          try {
            if (ev['creds.update']) await this.auth.saveCreds();

            if (ev['connection.update']) {
              const u = ev['connection.update'];
              if (u.qr) { this.qr = u.qr; this.phase = 'qr'; this.note('qr'); if (++qrs <= 2 || this.pairingCode) trail('qr', { n: qrs }); }
              if (u.isNewLogin) trail('new_login');
              if (u.receivedPendingNotifications) { backlogDelivered = true; backlogAt = Date.now(); this.note('backlog delivered'); }
              if (u.connection === 'open') {
                trail('open', { paired: this.auth.isPaired() });
                this.qr = null;
                this.phase = 'syncing';
                opened = true;
                this.note('open');
                // group names only come from an explicit fetch
                sock.groupFetchAllParticipating()
                  .then((g) => this.store.upsertChatNames(Object.values(g)))
                  .catch((e) => this.note(`groups: ${e?.message}`));
              }
              if (u.connection === 'close') {
                const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
                this.note(`close ${code}`);
                trail('close', { status: code ?? null, why: redact(String((u.lastDisconnect?.error as any)?.message ?? '')).slice(0, 120), paired: this.auth.isPaired() });
                if (code === DisconnectReason.loggedOut) {
                  this.auth.clear();
                  await finish('logged_out');
                } else if (code === DisconnectReason.connectionReplaced) {
                  await finish('replaced');
                } else if (code === VERSION_REFUSED) {
                  // reconnecting with the same version gets the same answer
                  this.sock = null;
                  const switched = !triedLive && (await useLiveVersion());
                  triedLive = true;
                  if (switched && !done) { this.note(`version refused, trying ${waVersion().version?.join('.')}`); connect(); }
                  else await finish(`closed_${code}`);
                } else if (!done && restarts++ < 8) {
                  // 515 restartRequired follows every successful pairing; reconnect with the new creds
                  this.sock = null;
                  connect();
                } else {
                  await finish(`closed_${code}`);
                }
              }
            }

            if (ev['messaging-history.set']) {
              const h = ev['messaging-history.set'];
              for (const m of h.lidPnMappings ?? []) this.store.addAlias(m.lid, m.pn);
              this.store.upsertContacts(h.contacts ?? []);
              this.store.upsertChatNames(h.chats ?? []);
              this.sessionAdded += this.store.ingestMessages(h.messages ?? []);
              if (typeof h.progress === 'number') this.historyProgress = h.progress;
              this.note(`history chunk: ${h.messages?.length ?? 0} msgs, progress ${h.progress ?? '-'}`);
            }
            if (ev['messages.upsert']) {
              const msgs = ev['messages.upsert'].messages;
              this.sessionAdded += this.store.ingestMessages(msgs);
              const nowS = Date.now() / 1000;
              for (const m of msgs) {
                // a broken session ("Bad MAC"); not the ad messages that arrive unencrypted by design
                if (m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) { if (m.messageStubParameters?.[0] !== 'Message absent from node') undecryptable++; }
                // WhatsApp hands over the backlog oldest first, so a message from the last minute means we're at now
                else if (!caughtUpAt && Number(m.messageTimestamp ?? 0) >= nowS - CAUGHT_UP_S) { caughtUpAt = Date.now(); this.note('caught up'); }
              }
            }
            if (ev['messaging-history.set'] || ev['messages.upsert']) await guard();
            if (ev['lid-mapping.update']) this.store.addAlias(ev['lid-mapping.update'].lid, ev['lid-mapping.update'].pn);
            if (ev['contacts.upsert']) this.store.upsertContacts(ev['contacts.upsert']);
            if (ev['contacts.update']) this.store.upsertContacts(ev['contacts.update'] as any);
            if (ev['chats.upsert']) this.store.upsertChatNames(ev['chats.upsert']);
            if (ev['chats.update']) this.store.upsertChatNames(ev['chats.update'] as any);
            if (ev['groups.upsert']) this.store.upsertChatNames(ev['groups.upsert']);
            if (ev['groups.update']) this.store.upsertChatNames(ev['groups.update'] as any);
          } catch (e: any) {
            this.note(`handler error: ${e?.message}`);
          }
        });
      };

      const timer = setInterval(() => {
        const now = Date.now();
        if (now - started > opts.maxMs) return void finish('max_time');
        const paired = this.auth.isPaired();
        if (opts.pairing && !paired && now - this.lastPoll > PAIR_ABANDON_MS) return void finish('abandoned');
        if (!paired) return; // waiting on a scan
        if (this.holds) return;
        // a first link waits for WhatsApp's own "100%"; a plain pull just waits for quiet
        const historyDone = !opts.pairing || this.historyProgress === 100;
        if (backlogDelivered && historyDone && now - lastActivity > opts.idleMs) return void finish('idle');
        // a busy number never goes quiet for idleMs, so a pull would run to maxMs for a trickle of live messages
        if (!opts.pairing && backlogDelivered && caughtUpAt && now - Math.max(caughtUpAt, backlogAt) > CAUGHT_UP_GRACE_MS) void finish('caught_up');
      }, 1000);

      connect();
    });
  }
}
