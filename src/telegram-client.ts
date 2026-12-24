/**
 * A connection to Telegram as the person's own account, opened for one request and closed after it.
 *
 * Telegram keeps the history on its side, so nothing is copied here: each tool call signs in with the stored key,
 * asks, and hangs up. The transport is a plain WebSocket to Telegram's web endpoints, which a Worker can open.
 * What is kept between calls (TgState) is sealed with the account's key by the Durable Object.
 */
import { Api, TelegramClient } from 'telegram';
import { MemorySession } from 'telegram/sessions/index.js';
import { AuthKey } from 'telegram/crypto/AuthKey.js';
import { ConnectionTCPObfuscated } from 'telegram/network/index.js';
import { computeCheck } from 'telegram/Password.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import bigInt from 'big-integer';

export { Api };

/** One chat the account has, as far as building a request for it needs. */
export interface Peer { t: 'user' | 'group' | 'channel'; h?: string; n: string; u?: string; bot?: boolean }

export interface TgState {
  apiId: number;
  apiHash: string;
  dc: number;
  /** The authorization key, base64. Whoever holds it is this account. */
  key?: string;
  /** A sign-in in progress: the number the code went to, and Telegram's handle for that code. */
  pending?: { phone: string; hash: string; at: number; needPassword?: boolean };
  me?: { id: string; name: string; username?: string };
  linkedAt?: number;
  peers?: Record<string, Peer>;
}

const DC_HOST: Record<number, string> = { 1: 'pluto', 2: 'venus', 3: 'aurora', 4: 'vesta', 5: 'flora' };
const hostOf = (dc: number) => `${DC_HOST[dc] ?? 'venus'}.web.telegram.org`;
const closedError = new Error('Telegram closed the connection');

/** The socket gramjs asks for, over the runtime's own WebSocket. */
class WebSocketLine {
  private ws?: WebSocket;
  private buf: Buffer = Buffer.alloc(0);
  private closed = true;
  private waiting: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();

  private push(b: Buffer) { this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b; this.wake(); }
  private wake() { const w = this.waiting; this.waiting = null; w?.(); }

  async connect(port: number, ip: string, testServers = false) {
    this.buf = Buffer.alloc(0);
    this.closed = false;
    const ws = new WebSocket(`wss://${ip}:${port}/apiws${testServers ? '_test' : ''}`, 'binary');
    try { ws.binaryType = 'arraybuffer'; } catch { /* a runtime that only gives ArrayBuffer */ }
    this.ws = ws;
    return new Promise<this>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('Telegram did not answer in time')); try { ws.close(); } catch {} }, 15_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
      ws.addEventListener('error', () => { clearTimeout(timer); this.closed = true; this.wake(); reject(new Error('could not reach Telegram')); });
      ws.addEventListener('close', () => { clearTimeout(timer); this.closed = true; this.wake(); });
      ws.addEventListener('message', (ev: MessageEvent) => {
        const d = ev.data as unknown;
        if (d instanceof ArrayBuffer) this.chain = this.chain.then(() => this.push(Buffer.from(d)));
        else if (typeof d === 'string') this.chain = this.chain.then(() => this.push(Buffer.from(d, 'binary')));
        else this.chain = this.chain.then(async () => this.push(Buffer.from(await (d as Blob).arrayBuffer()))); // kept in order
      });
    });
  }

  async read(n: number): Promise<Buffer> {
    while (!this.buf.length) {
      if (this.closed) throw closedError;
      await new Promise<void>((r) => { this.waiting = r; });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(out.length);
    return Buffer.from(out);
  }
  async readExactly(n: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    while (n > 0) { const p = await this.read(n); parts.push(p); n -= p.length; }
    return Buffer.concat(parts);
  }
  async readAll(): Promise<Buffer> { return this.read(Number.MAX_SAFE_INTEGER); }
  write(data: Buffer) {
    if (this.closed || !this.ws) throw closedError;
    this.ws.send(data);
  }
  async close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
    this.wake();
  }
  toString() { return 'WebSocketLine'; }
}

/** Telegram's data centres by name, since the WebSocket endpoints have certificates for names and not addresses. */
class WebClient extends TelegramClient {
  async getDC(dcId: number, downloadDC = false) { return super.getDC(dcId, downloadDC, true); }
}

export const tgError = (e: any): string => String(e?.errorMessage ?? e?.message ?? e ?? 'unknown error');

/** Run `fn` on a live connection, then hang up. Returns what it gave and the state to keep (the key can change). */
export async function withTelegram<T>(state: TgState, fn: (client: TelegramClient) => Promise<T>): Promise<{ value: T; state: TgState }> {
  const session = new MemorySession();
  session.setDC(state.dc, hostOf(state.dc), 443);
  if (state.key) {
    const k = new AuthKey();
    await k.setKey(Buffer.from(state.key, 'base64'));
    session.setAuthKey(k);
  }
  const client = new WebClient(session, state.apiId, state.apiHash, {
    baseLogger: new Logger(LogLevel.NONE),
    connection: ConnectionTCPObfuscated,
    networkSocket: WebSocketLine as any,
    useWSS: true,
    connectionRetries: 2,
    requestRetries: 2,
    autoReconnect: false,
    floodSleepThreshold: 5,
    deviceModel: 'Claude connector',
    systemVersion: 'Cloudflare Workers',
    appVersion: '1.0',
    langCode: 'en',
    systemLangCode: 'en',
  });
  const keep = (): TgState => {
    const key = session.getAuthKey()?.getKey();
    return { ...state, dc: session.dcId || state.dc, key: key ? Buffer.from(key).toString('base64') : undefined };
  };
  try {
    await client.connect();
    const value = await fn(client);
    return { value, state: keep() };
  } catch (e) {
    (e as any).tgState = keep(); // a sign-in step can fail after Telegram moved us to another data centre
    throw e;
  } finally {
    try { await client.destroy(); } catch {}
  }
}

// ---------- signing in ----------

/** Ask Telegram to send a login code to the person's Telegram app (or by SMS). */
export async function sendCode(state: TgState, phone: string): Promise<TgState> {
  const run = (s: TgState) => withTelegram(s, (c) => c.sendCode({ apiId: s.apiId, apiHash: s.apiHash }, phone));
  const { value, state: next } = await run({ ...state, key: undefined, me: undefined, pending: undefined });
  return { ...next, pending: { phone, hash: value.phoneCodeHash, at: Date.now() } };
}

const nameOf = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.username || 'Telegram user';
const signedIn = (s: TgState, user: any): TgState => ({
  ...s, pending: undefined, linkedAt: Date.now(),
  me: { id: String(user?.id ?? ''), name: nameOf(user), ...(user?.username ? { username: user.username } : {}) },
});

/** Finish with the code. `needPassword` comes back true when the account has two-step verification on. */
export async function signInWithCode(state: TgState, code: string): Promise<{ state: TgState; needPassword: boolean }> {
  const p = state.pending;
  if (!p) throw new Error('ask for a code first');
  try {
    const { value, state: next } = await withTelegram(state, (c) => c.invoke(new Api.auth.SignIn({ phoneNumber: p.phone, phoneCodeHash: p.hash, phoneCode: code })));
    if (value instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('there is no Telegram account for that number');
    return { state: signedIn(next, (value as Api.auth.Authorization).user), needPassword: false };
  } catch (e: any) {
    if (tgError(e) === 'SESSION_PASSWORD_NEEDED') return { state: { ...(e.tgState ?? state), pending: { ...p, needPassword: true } }, needPassword: true };
    throw e;
  }
}

/** Two-step verification. The password proves itself to Telegram (SRP) and is never sent or kept. */
export async function signInWithPassword(state: TgState, password: string): Promise<TgState> {
  const { value, state: next } = await withTelegram(state, async (c) => {
    const pwd = await c.invoke(new Api.account.GetPassword());
    return c.invoke(new Api.auth.CheckPassword({ password: await computeCheck(pwd, password) }));
  });
  return signedIn(next, (value as Api.auth.Authorization).user);
}

/** End this session on Telegram's side. */
export async function signOut(state: TgState): Promise<void> {
  if (!state.key) return;
  await withTelegram(state, (c) => c.invoke(new Api.auth.LogOut())).catch(() => {});
}

// ---------- chats ----------

/** The id the tools show for a chat: a user's id, a group's as -id, a channel's or supergroup's as -100id. */
const markedId = (e: any): string | null => {
  if (!e?.id) return null;
  if (e.className === 'User') return String(e.id);
  if (e.className === 'Chat' || e.className === 'ChatForbidden') return `-${e.id}`;
  if (e.className === 'Channel' || e.className === 'ChannelForbidden') return `-100${e.id}`;
  return null;
};
const peerOf = (e: any): Peer | null => {
  if (e?.className === 'User') return { t: 'user', h: e.accessHash ? String(e.accessHash) : undefined, n: e.deleted ? 'Deleted account' : nameOf(e), ...(e.username ? { u: e.username } : {}), ...(e.bot ? { bot: true } : {}) };
  if (e?.className === 'Chat' || e?.className === 'ChatForbidden') return { t: 'group', n: e.title ?? 'Group' };
  if (e?.className === 'Channel' || e?.className === 'ChannelForbidden') return { t: e.megagroup ? 'group' : 'channel', h: e.accessHash ? String(e.accessHash) : undefined, n: e.title ?? 'Channel', ...(e.username ? { u: e.username } : {}) };
  return null;
};

export function inputPeer(id: string, p: Peer): Api.TypeInputPeer {
  const big = (s: string) => bigInt(s) as any; // gramjs takes big-integer values for 64-bit fields
  if (id.startsWith('-100')) return new Api.InputPeerChannel({ channelId: big(id.slice(4)), accessHash: big(p.h ?? '0') });
  if (id.startsWith('-')) return new Api.InputPeerChat({ chatId: big(id.slice(1)) });
  return new Api.InputPeerUser({ userId: big(id), accessHash: big(p.h ?? '0') });
}

export interface DialogRow { id: string; name: string; type: Peer['t']; bot: boolean; unread: number; last: number; lastText: string; lastOut: boolean; muted: boolean }

/** The most recently active chats, newest first, and the peers seen on the way (to remember). */
export async function dialogs(client: TelegramClient, limit: number): Promise<{ rows: DialogRow[]; peers: Record<string, Peer> }> {
  const list = await client.getDialogs({ limit });
  const rows: DialogRow[] = [];
  const peers: Record<string, Peer> = {};
  const now = Date.now() / 1000;
  for (const d of list) {
    const id = markedId(d.entity);
    const p = peerOf(d.entity);
    if (!id || !p) continue;
    peers[id] = p;
    const muteUntil = (d.dialog as any)?.notifySettings?.muteUntil ?? 0;
    rows.push({
      id, name: p.n, type: p.t, bot: Boolean(p.bot), unread: d.unreadCount ?? 0, last: d.message?.date ?? d.date ?? 0,
      lastText: d.message ? label(d.message) : '', lastOut: Boolean(d.message?.out), muted: muteUntil > now,
    });
  }
  return { rows, peers };
}

// ---------- messages ----------

const secondsOf = (doc: any): number => {
  for (const a of doc?.attributes ?? []) if (a.className === 'DocumentAttributeAudio' || a.className === 'DocumentAttributeVideo') return Math.round(a.duration ?? 0);
  return 0;
};

/** One message as a line of text: what was written, or a label for what was sent instead. */
export function label(m: any): string {
  const t = (m.message ?? '').trim();
  let tag = '';
  if (m.voice) tag = `[voice note ${secondsOf(m.voice)}s]`;
  else if (m.videoNote) tag = `[video note ${secondsOf(m.videoNote)}s]`;
  else if (m.audio) tag = `[audio ${secondsOf(m.audio)}s]`;
  else if (m.sticker) tag = '[sticker]';
  else if (m.gif) tag = '[gif]';
  else if (m.video) tag = `[video ${secondsOf(m.video)}s]`;
  else if (m.photo) tag = '[image]';
  else if (m.document) tag = `[document: ${m.file?.name ?? 'file'}]`;
  else if (m.poll) tag = `[poll: ${m.poll?.poll?.question?.text ?? m.poll?.poll?.question ?? ''}]`;
  else if (m.geo || m.venue) tag = '[location]';
  else if (m.contact) tag = `[contact: ${[m.contact.firstName, m.contact.lastName].filter(Boolean).join(' ')}]`;
  else if (m.className === 'MessageService') tag = `[${String(m.action?.className ?? 'service').replace(/^MessageAction/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}]`;
  else if (m.media && !t) tag = '[attachment]';
  return [tag, t].filter(Boolean).join(' ') || '[empty]';
}
/** Does this message carry a file get_media can fetch? */
export const hasFile = (m: any) => Boolean(m.voice || m.audio || m.photo || m.video || m.videoNote || m.document || m.sticker || m.gif);

export interface MessageRow { id: number; ts: number; out: boolean; from: string; text: string; file: boolean; chatId?: string; chatName?: string }

export function rowOf(m: any): MessageRow {
  const s = m.sender;
  const chat = m.chat;
  return {
    id: m.id, ts: m.date ?? 0, out: Boolean(m.out), text: label(m), file: hasFile(m),
    from: m.out ? 'Me' : s ? (s.className === 'User' ? nameOf(s) : s.title ?? 'Unknown') : m.postAuthor ?? chat?.title ?? 'Unknown',
    ...(chat ? { chatId: markedId(chat) ?? undefined, chatName: chat.className === 'User' ? nameOf(chat) : chat.title } : {}),
  };
}
