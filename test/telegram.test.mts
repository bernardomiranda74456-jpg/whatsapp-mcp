// Telegram: the reading functions over a fake connection, and the tools through the real MCP handler.
import assert from 'node:assert/strict';
const T = await import('../src/telegram.ts');
const tg = await import('../src/telegram-client.ts');
const { handleMcp } = await import('../src/mcp.ts');
console.log = ((log) => (...a: any[]) => { if (!String(a[0]).startsWith('{')) log(...a); })(console.log);

const user = (id: number, firstName: string, more: any = {}) => ({ className: 'User', id, accessHash: 77, firstName, ...more });
const NOW = 1_800_000_000;
const voice = { attributes: [{ className: 'DocumentAttributeAudio', duration: 12 }], size: 9000, mimeType: 'audio/ogg' };
const history: Record<string, any[]> = {
  '11': [
    { id: 3, date: NOW - 50, message: '', out: false, sender: user(11, 'Ana'), voice, document: voice },
    { id: 2, date: NOW - 100, message: 'Pode falar?', out: false, sender: user(11, 'Ana') },
    { id: 1, date: NOW - 9000, message: 'antiga', out: true },
  ],
  '-10055': [{ id: 9, date: NOW - 20, message: 'Reuniao as 10', out: false, sender: user(12, 'Bruno', { lastName: 'Lima' }) }],
  '-100900': [{ id: 4, date: NOW - 10, message: 'Noticia', out: false, postAuthor: 'Redacao' }],
  '-33': [{ id: 5, date: NOW - 5000, message: 'velha', out: false, sender: user(12, 'Bruno') }],
};
const dlg = (entity: any, id: string, unread = 0) => ({ entity, unreadCount: unread, message: history[id][0], date: history[id][0].date, dialog: {} });
history['777000'] = [{ id: 70, date: NOW - 1, message: 'Login code: 12345', out: false, sender: user(777000, 'Telegram') }];
const DIALOGS = [
  dlg(user(777000, 'Telegram'), '777000', 1),
  dlg(user(11, 'Ana', { lastName: 'Souza', username: 'anas' }), '11', 2),
  dlg({ className: 'Channel', id: 55, accessHash: 5, title: 'Time Supply', megagroup: true }, '-10055', 1),
  dlg({ className: 'Channel', id: 900, accessHash: 6, title: 'Noticias' }, '-100900', 40),
  dlg({ className: 'Chat', id: 33, title: 'Familia Souza' }, '-33'),
];
const calls: any[] = [];
const idOf = (p: any) => (p.className === 'InputPeerUser' ? String(p.userId) : p.className === 'InputPeerChat' ? `-${p.chatId}` : `-100${p.channelId}`);
const client: any = {
  getDialogs: async (o: any) => { calls.push(['dialogs', o.limit]); return DIALOGS; },
  getMessages: async (peer: any, o: any) => {
    calls.push(['messages', peer ? idOf(peer) : null, o]);
    if (!peer) return [{ ...history['11'][1], chat: user(11, 'Ana', { lastName: 'Souza' }) }];
    const all = history[idOf(peer)] ?? [];
    return o.ids ? o.ids.map((i: number) => all.find((m) => m.id === i)) : all.slice(0, o.limit);
  },
  downloadMedia: async () => Buffer.from('OggS-fake'),
};
const ctx = () => { const c: any = { tg, client, peers: {}, remember: (p: any) => Object.assign(c.peers, p) }; return c; };
const f = { when: (ts: number) => `t${ts - NOW}` };

// chats
let c = ctx();
const list = await T.listChats(c, f, { limit: 30 });
assert.match(list, /Ana Souza \[direct\] \| 2 unread \| last t-50 \| 11/);
assert.match(list, /Time Supply \[group\].*\| -10055/); assert.match(list, /Noticias \[channel\]/); assert.match(list, /Familia Souza \[group\].*\| -33/);
assert.equal((await T.listChats(ctx(), f, { limit: 30, unread_only: true })).split('\n').length, 3);
assert.match(await T.listChats(ctx(), f, { limit: 30, query: 'familia' }), /^Familia Souza/);

// a chat by id, username or name; two matches ask to choose; unknown says so
assert.deepEqual(((await T.resolveChat(c, '11')) as any).id, '11');
assert.equal(((await T.resolveChat(ctx(), '@AnaS')) as any).id, '11');
assert.equal(((await T.resolveChat(ctx(), 'time supply')) as any).id, '-10055');
assert.match(((await T.resolveChat(ctx(), 'souza')) as any).error, /several chats[\s\S]*Ana Souza[\s\S]*Familia Souza/);
assert.match(((await T.resolveChat(ctx(), 'ninguem')) as any).error, /No chat matches/);

// reading: oldest first, files carry their id, and the request is for that chat
calls.length = 0;
const got = await T.getMessages(c, f, { chat: '11', limit: 50 });
assert.deepEqual(got.split('\n'), ['# Ana Souza (3 messages)', '[t-9000] Me: antiga', '[t-100] Ana: Pode falar?', '[t-50] Ana: [voice note 12s] (media id: 3)']);
assert.deepEqual(calls, [['messages', '11', { limit: 50 }]], 'a known chat needs no second look at the chat list');
await T.getMessages(c, f, { chat: '11', limit: 5, after: NOW - 200 });
assert.deepEqual(calls[1][2], { limit: 5, offsetDate: NOW - 200, reverse: true });

// search across chats names the chat
assert.match(await T.searchMessages(ctx(), f, { query: 'falar', limit: 10 }), /\[t-100\] Ana Souza \| Ana: Pode falar\?/);

// what's new: only chats with something after `since`, channels on request, and a cursor to continue from
const wn = await T.whatsNew(ctx(), f, { since: NOW - 1000, perChat: 5, maxChats: 20, channels: false, now: NOW });
assert.match(wn, /## Time Supply \[group\] \| 1 unread \| -10055\n\[t-20\] Bruno Lima: Reuniao as 10/);
assert.match(wn, /## Ana Souza \[direct\] \| 2 unread \| 11\n\[t-100\] Ana: Pode falar\?\n\[t-50\] Ana: \[voice note 12s\] \(media id: 3\)/);
assert.ok(!wn.includes('antiga') && !wn.includes('Familia') && !wn.includes('Noticia\n'));
assert.match(wn, /1 channels also have new posts/); assert.match(wn, new RegExp(`cursor: ${NOW - 5}$`));
assert.match(await T.whatsNew(ctx(), f, { since: NOW - 1000, perChat: 5, maxChats: 20, channels: true, now: NOW }), /## Noticias \[channel\]/);
assert.match(await T.whatsNew(ctx(), f, { since: NOW, perChat: 5, maxChats: 20, channels: true, now: NOW }), /^Nothing new\./);

// files: a voice note comes back as audio; a message without one says so
const media = await T.getMedia(ctx(), { chat: '11', message_id: 3 });
assert.equal(media.content[1].type, 'audio'); assert.equal((media.content[1] as any).mimeType, 'audio/ogg');
assert.equal((await T.getMedia(ctx(), { chat: '11', message_id: 2 })).isError, true);
const heard = await T.transcribeAudio(ctx(), { run: async () => ({ text: ' ola ' }) } as any, '@cf/openai/whisper', { chat: '11', message_ids: [3, 2] });
assert.match(heard, /^3: ola\n\n2: could not transcribe \(that message is not a voice note/);

// Telegram's service chat, where login codes arrive, is never listed, read, searched or reported
for (const out of [list, wn, await T.listChats(ctx(), f, { limit: 30, query: 'telegram' }), await T.whatsNew(ctx(), f, { since: 0, perChat: 5, maxChats: 50, channels: true, now: NOW })]) assert.ok(!/777000|Login code/.test(out));
for (const ref of ['777000', 'Telegram', 'telegram']) assert.match(await T.getMessages(ctx(), f, { chat: ref, limit: 5 }), /never read by this server/);
assert.equal((await T.getMedia(ctx(), { chat: '777000', message_id: 70 })).isError, true);
const realSearch = client.getMessages;
client.getMessages = async (peer: any, o: any) => (peer ? realSearch(peer, o) : [{ ...history['777000'][0], chat: user(777000, 'Telegram'), chatId: 777000 }, { ...history['11'][1], chat: user(11, 'Ana', { lastName: 'Souza' }) }]);
const found = await T.searchMessages(ctx(), f, { query: 'code', limit: 10 });
assert.ok(!/Login code/.test(found)); assert.match(found, /1 matches/);
client.getMessages = realSearch;
assert.ok(!calls.some((c) => c[0] === 'messages' && c[1] === '777000'), 'its history is never even requested');

// errors people can act on
assert.match(T.explain({ errorMessage: 'FLOOD_WAIT_125' }), /wait 3 minute/); assert.match(T.explain({ errorMessage: 'PHONE_CODE_INVALID' }), /not right/);

// sign-in state as the page sees it: nothing typed is echoed back
assert.deepEqual(T.linkStatus(null), { linked: false, step: 'start', phone: undefined, hasApp: false });
const pend = T.linkStatus({ apiId: 1, apiHash: 'x', dc: 2, key: 'k', pending: { phone: '+5521999998888', hash: 'h', at: Date.now() } });
assert.equal(pend.step, 'code'); assert.equal(pend.phone, '+552••••••••88'); assert.ok(!JSON.stringify(pend).includes('99999'));
assert.equal(T.linkStatus({ apiId: 1, apiHash: 'x', dc: 2, pending: { phone: '+55', hash: 'h', at: Date.now() - 16 * 60_000 } }).step, 'start', 'an old code is not waited for');
assert.equal(T.linkStatus({ apiId: 1, apiHash: 'x', dc: 2, key: 'k', me: { id: '1', name: 'B' } }).linked, true);
let saved: any = 'untouched';
const stub = { tgLoad: async () => null, tgSave: async (s: any) => { saved = s; } };
for (const bad of [{ apiId: 'abc', apiHash: 'a'.repeat(32), phone: '+5521999998888' }, { apiId: '5', apiHash: 'zz', phone: '+5521999998888' }, { apiId: '5', apiHash: 'a'.repeat(32), phone: '12' }]) {
  assert.equal((await T.linkStart(stub, bad)).ok, false);
}
assert.equal(saved, 'untouched', 'a bad form reaches neither Telegram nor storage');

// the tools: listed, read-only, nothing that writes, and a clear answer while Telegram is not linked
const o: any = { isPaired: () => true, numbers: async () => [{ slot: 1, label: 'Main' }], timezone: async () => 'UTC', unlock: async () => {}, firstCall: () => false, tgLoad: async () => null, tgSave: async () => {} };
const env: any = { WA: { idFromName: (n: string) => n, get: () => o } };
let n = 0;
const rpc = async (method: string, params: any = {}) => (await (await handleMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) }), env, { userId: 'owner', dek: Buffer.alloc(32, 7).toString('base64') })).json() as any).result;
const tools = (await rpc('tools/list')).tools.filter((t: any) => t.name.startsWith('telegram_'));
assert.deepEqual(tools.map((t: any) => t.name).sort(), ['telegram_get_media', 'telegram_get_messages', 'telegram_list_chats', 'telegram_search_messages', 'telegram_status', 'telegram_whats_new']);
assert.ok(tools.every((t: any) => t.annotations?.readOnlyHint === true), 'every Telegram tool is read-only');
assert.ok(!tools.some((t: any) => /send|draft|delete|edit|read_?history|mark/.test(t.name)));
assert.ok(!tools.some((t: any) => 'number' in (t.inputSchema.properties ?? {})));
const r = await rpc('tools/call', { name: 'telegram_list_chats', arguments: {} });
assert.equal(r.isError, true); assert.match(r.content[0].text, /not linked yet.*x\.test\/telegram/);
assert.match((await rpc('tools/call', { name: 'telegram_status', arguments: {} })).content[0].text, /not linked yet/);
env.AI = { run: async () => ({ text: '' }) };
assert.ok((await rpc('tools/list')).tools.some((t: any) => t.name === 'telegram_transcribe_audio'));
console.log('ok   telegram');
