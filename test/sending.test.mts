// The two tools through the real MCP handler, and the Durable Object's send with a fake socket.
import assert from 'node:assert/strict';
const { handleMcp } = await import('../src/mcp.ts');
const { WhatsAppStore } = await import('../src/whatsapp-do.ts');
const { Vault } = await import('../src/vault.ts');
console.log = ((log) => (...a: any[]) => { if (!String(a[0]).startsWith('{')) log(...a); })(console.log);
const JID = '551@s.whatsapp.net';
const meta = new Map<string, string>();
const sent: any[] = [], relayed: any[] = [], upserted: any[] = [], uploads: any[] = [];
const kv = new Map<string, string>();
const lookedUp: string[] = [], started: string[] = [];
const asked: any[] = [], readKeys: any[][] = []; let incoming: { id: string; ts: number; participant?: string }[] = [], readOk = true;
const synced: any[] = []; let groupOk = true, groupMode = 'lid', syncOk = true;
let uploadOk = true;
globalThis.fetch = (async (url: string, init: any) => { uploads.push([String(url), init]); return uploadOk ? Response.json({ url: 'https://mmg.test/v/1.enc', direct_path: '/v/1.enc' }) : new Response('no', { status: 500 }); }) as any;
let ack: any = { attrs: {} }, connect = true, throwOnSend = false;
const o: any = Object.create(WhatsAppStore.prototype);
Object.assign(o, {
  env: { ENABLE_SENDING: 'yes' }, justSent: new Map(),
  unlocked: { vault: new Vault(Buffer.alloc(32, 7)), store: { listChats: () => [{ jid: JID, name: 'Ana' }, ...started.map((jid) => ({ jid, name: jid }))], incomingBetween: (chat: string, after: number, until: number, limit: number) => { asked.push([chat, after, until, limit]); return incoming.filter((r) => r.ts > after && r.ts <= until); }, chatName: (j: string) => (j === '5521971003557@s.whatsapp.net' ? 'Heitmann' : `+${j.split('@')[0]}`), resolveChat: (r: string) => (r.includes('@') ? [{ jid: r, name: r }] : r === 'Ana' ? [{ jid: JID, name: 'Ana' }] : r === 'two' ? [{ jid: JID, name: 'Ana' }, { jid: '2@s.whatsapp.net', name: 'Bia' }] : []) } },
  meta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, v: string) => meta.set(k, v),
  withSocket: async (fn: any) => { if (!connect) throw new Error('could not connect to WhatsApp'); return fn({ user: { id: '1:1@s.whatsapp.net' }, waitForMessage: async () => ack, sendMessage: async (...a: any[]) => { sent.push(a); if (throwOnSend) throw new Error('boom'); },
    onWhatsApp: async (n: string) => { lookedUp.push(n); return n === '5521900000000' ? [] : n === '5521999244481' ? [{ jid: '552199244481@s.whatsapp.net', exists: true }] : n === '5511888' + '0000000'.slice(0, 6) ? undefined : [{ jid: `${n}:3@s.whatsapp.net`, exists: true }]; },
    readMessages: async (keys: any[]) => { if (!readOk) throw new Error('could not reach WhatsApp'); readKeys.push(keys); },
    groupMetadata: async (j: string) => { if (!groupOk) throw new Error('no metadata'); return { id: j, addressingMode: groupMode, participants: [{ id: '10@lid', phoneNumber: '5511910@s.whatsapp.net' }, { id: '5511920@s.whatsapp.net', lid: '20@lid' }] }; },
    chatModify: async (mod: any, j: string) => { if (!syncOk) throw new Error('App state key not present'); synced.push([mod, j]); },
    refreshMediaConn: async () => ({ auth: 'tok', hosts: [{ hostname: 'mmg.test' }] }), relayMessage: async (...a: any[]) => { relayed.push(a); }, upsertMessage: async (m: any) => { upserted.push(m); } }); },
  isPaired: () => true, numbers: async () => [{ slot: 1, label: 'Main' }], timezone: async () => 'UTC', unlock: async () => {}, account: async () => ({ record: {} }), firstCall: () => false,
});
const env: any = { ENABLE_SENDING: 'yes', WA: { idFromName: (n: string) => n, get: () => o }, OAUTH_KV: { put: async (k: string, v: string) => { kv.set(k, v); }, get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => { kv.delete(k); } } };
let id = 0;
const rpc = async (method: string, params: any = {}) => (await (await handleMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) }), env, { userId: 'owner', dek: Buffer.alloc(32, 7).toString('base64') })).json() as any).result;
const call = async (name: string, a: any) => { const r = await rpc('tools/call', { name, arguments: a }); return r.content[0].text as string; };
const draft = async (text = 'Oi, Ana') => { const t = await call('draft_message', { chat: 'Ana', text }); return /Draft (\w+), NOT sent/.exec(t)![1]; };
const send = (draft_id: string, over: any = {}) => call('send_draft', { recipient_name: 'Ana', chat: JID, text: 'Oi, Ana', draft_id, ...over });

const tools = (await rpc('tools/list')).tools;
assert.equal(tools.find((t: any) => t.name === 'send_draft').annotations.destructiveHint, true);
let d = await draft();
assert.equal(sent.length, 0, 'a draft sends nothing');
assert.ok(![...meta.values()].some((v) => Buffer.from(v, 'base64').includes('Ana')), 'drafts are stored encrypted');
assert.match(await send(d, { text: 'Oi' }), /Not sent/); assert.match(await send(d, { chat: '2@s.whatsapp.net' }), /Not sent/);
assert.equal(sent.length, 0);
assert.match(await send(d), /Sent to Ana\. WhatsApp accepted/);
assert.deepEqual([sent[0][0], sent[0][1].text], [JID, 'Oi, Ana']);
assert.match(await send(d), /Not sent/); assert.equal(sent.length, 1, 'once only');
d = await draft(); const both = await Promise.all([send(d), send(d)]);
assert.equal(sent.length, 2, 'two calls at once send once'); assert.equal(both.filter((x) => /^Sent/.test(x)).length, 1);
connect = false; d = await draft(); assert.match(await send(d), /Not sent: could not connect/); connect = true;
assert.match(await send(d), /^Sent/, 'a draft survives a failed connection');
ack = { attrs: { error: '463' } }; d = await draft(); assert.match(await send(d), /refused it \(code 463\)/);
ack = undefined; d = await draft(); assert.match(await send(d), /not confirmed it yet/);
throwOnSend = true; d = await draft(); assert.match(await send(d), /may or may not have been sent/); const n = sent.length; assert.match(await send(d), /Not sent/); assert.equal(sent.length, n); throwOnSend = false;
assert.match(await call('draft_message', { chat: 'two', text: 'x' }), /matches several/);
assert.match(await call('draft_message', { chat: '999@s.whatsapp.net', text: 'x' }), /can only be started with a phone number/);
// ---------- an image with its caption ----------
const { decryptMedia, sha256, MAX_IMAGE_BYTES } = await import('../src/media-out.ts');
const { readUploadLink } = await import('../src/auth.ts');
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCrRRRXkH0gUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAH/2Q==', 'base64');
const SHA = sha256(JPEG).toString('hex');
const imageDraft = async (text = 'Oi, Ana') => {
  const t = await call('draft_message', { chat: 'Ana', text, with_image: true });
  return { id: /Draft (\w+), NOT sent/.exec(t)![1], token: /x\.test\/upload\/([^"\s]+)"/.exec(t)![1], t };
};
ack = { attrs: {} }; connect = true; throwOnSend = false;
let g = await imageDraft();
assert.match(g.t, /Image: not uploaded yet/);
const link = (await readUploadLink(env, g.token))!;
assert.deepEqual([link.draft, link.slot, link.who.userId], [g.id, 1, 'owner'], 'the link is for this draft and nothing else');
assert.equal(await readUploadLink(env, g.token.slice(0, -2) + 'zz'), null);
assert.match(await send(g.id, { image_sha256: SHA }), /Not sent: the image for this draft has not been uploaded yet/);
assert.match(o.attachDraftImage(g.id, Buffer.from('<svg/>'), 1).error, /not a JPEG or PNG/);
assert.match(o.attachDraftImage(g.id, Buffer.concat([JPEG, Buffer.alloc(MAX_IMAGE_BYTES)]), 1).error, /larger than 1024 KB/);
assert.match(o.attachDraftImage('nope', JPEG, 1).error, /no such draft/);
const att = o.attachDraftImage(g.id, JPEG, 1, JPEG.toString('base64'));
assert.deepEqual([att.ok, att.sha256, att.mime, att.width, att.height], [true, SHA, 'image/jpeg', 64, 48]);
assert.match(o.attachDraftImage(g.id, JPEG, 1).error, /already has its image/);
assert.ok(![...meta.values()].some((v) => Buffer.from(v, 'base64').includes(JPEG.subarray(0, 12))), 'the image is stored encrypted');
assert.match(await send(g.id), /pass its sha256/);
assert.match(await send(g.id, { image_sha256: 'ab'.repeat(32) }), /not the one uploaded/);
assert.equal(relayed.length + uploads.length, 0, 'nothing left the server yet');
uploadOk = false;
assert.match(await send(g.id, { image_sha256: SHA }), /Not sent: WhatsApp did not take the image/);
assert.equal(relayed.length, 0); uploadOk = true;
const sentBefore = sent.length;
assert.match(await send(g.id, { image_sha256: SHA }), /^Sent to Ana\. WhatsApp accepted/, 'a failed upload keeps the draft and its image');
assert.equal(sent.length, sentBefore, "an image does not go out as a text message"); assert.equal(relayed.length, 1);
const im = relayed[0][1].imageMessage;
assert.deepEqual([relayed[0][0], im.caption, im.mimetype, im.width, im.height, im.url, im.directPath, Number(im.fileLength)], [JID, 'Oi, Ana', 'image/jpeg', 64, 48, 'https://mmg.test/v/1.enc', '/v/1.enc', JPEG.length]);
assert.deepEqual(Buffer.from(im.jpegThumbnail), JPEG);
const uploaded = uploads[uploads.length - 1];
assert.match(uploaded[0], /^https:\/\/mmg\.test\/mms\/image\//);
assert.deepEqual(await decryptMedia(uploaded[1].body, Buffer.from(im.mediaKey)), JPEG, 'the recipient can open what was uploaded with the key in the message');
assert.deepEqual(Buffer.from(im.fileEncSha256), sha256(uploaded[1].body));
assert.equal(upserted.length, 1); assert.equal(upserted[0].key.fromMe, true); assert.equal(relayed[0][2].messageId, upserted[0].key.id);
assert.match(await send(g.id, { image_sha256: SHA }), /Not sent/); assert.equal(relayed.length, 1, 'once only');
assert.equal(meta.get('outbox-image:' + g.id), '', 'the image is erased once sent');
g = await imageDraft(''); o.attachDraftImage(g.id, JPEG, 1);
assert.match(await send(g.id, { text: '', image_sha256: SHA }), /^Sent/); assert.ok(!('caption' in relayed[1][1].imageMessage), 'no caption when none was written');
assert.match(await call('draft_message', { chat: 'Ana', text: ' ' }), /Not drafted: the message is empty/);
d = await draft(); assert.match(await send(d, { image_sha256: SHA }), /has no image/); assert.match(await send(d), /^Sent/);
g = await imageDraft(); o.attachDraftImage(g.id, JPEG, 1); o.setSending(false); o.setSending(true);
assert.equal(meta.get('outbox-image:' + g.id), '', 'turning sending off drops drafts and their images');

// ---------- the first message to a number with no conversation yet ----------
const NEW = '5521971003557@s.whatsapp.net';
const toNew = (a: any) => call('draft_message', { text: 'Oi, tudo bom?', ...a });
assert.match(await toNew({}), /give chat, or new_number, and not both/);
assert.match(await toNew({ chat: 'Ana', new_number: '+55 21 97100-3557' }), /not both/);
assert.match(await toNew({ new_number: '97100-3557' }), /Not drafted: that is not a full phone number/);
assert.match(await toNew({ new_number: 'Heitmann' }), /Not drafted: that is not a phone number/);
assert.equal(lookedUp.length, 0, 'nothing is asked of WhatsApp for something that is not a number');
assert.match(await toNew({ new_number: '+55 21 90000-0000' }), /WhatsApp has no account for \+5521900000000/);
let tn = await toNew({ new_number: '+55 (21) 97100-3557' });
assert.match(tn, /NOT sent/); assert.match(tn, /To: a NEW conversation with \+5521971003557, saved here as "Heitmann", chat 5521971003557@s\.whatsapp\.net/); assert.match(tn, /Nothing says whose it is/);
assert.deepEqual(lookedUp.slice(-1), ['5521971003557']);
const nid = /Draft (\w+), NOT sent/.exec(tn)![1];
assert.equal(relayed.length, 2); const sentNow = sent.length;
assert.match(await send(nid, { chat: JID, text: 'Oi, tudo bom?' }), /recipient is not the one in the draft/);
assert.match(await call('send_draft', { recipient_name: 'Heitmann', chat: NEW, text: 'Oi, tudo bom?', draft_id: nid }), /^Sent to Heitmann/);
assert.equal(sent.length, sentNow + 1); assert.equal(sent[sent.length - 1][0], NEW, 'it goes to the account WhatsApp named');
started.push(NEW);
const looks = lookedUp.length;
assert.match(await toNew({ new_number: '5521971003557' }), /There is already a conversation with this number/);
assert.equal(lookedUp.length, looks, 'a number with a conversation is not looked up again');
// the account's own form of a number can differ from what was typed (Brazil's ninth digit): the draft goes to the account
tn = await toNew({ new_number: '+55 21 99924-4481' });
assert.match(tn, /a NEW conversation with \+5521999244481, which WhatsApp has as \+552199244481, chat 552199244481@s\.whatsapp\.net/);
// a failed first message does not use up the day's new conversations
const nid2 = /Draft (\w+), NOT sent/.exec(tn)![1], freshBefore = o.outbox().fresh;
const second = () => call('send_draft', { recipient_name: 'x', chat: '552199244481@s.whatsapp.net', text: 'Oi, tudo bom?', draft_id: nid2 });
connect = false;
assert.match(await second(), /Not sent: could not connect to WhatsApp/);
assert.equal(o.outbox().fresh, freshBefore, 'not counted when nothing went out');
connect = true;
assert.match(await second(), /^Sent to/, 'and the draft is still there to send');
assert.equal(o.outbox().fresh, freshBefore + 1);
assert.equal(sent[sent.length - 1][0], '552199244481@s.whatsapp.net');
// with a photo, the same upload step as any draft
const ti = await toNew({ new_number: '+55 21 98888-7777', with_image: true });
assert.match(ti, /a NEW conversation with \+5521988887777/); assert.match(ti, /Image: not uploaded yet/);
// five new conversations a day, and no more
const stored = () => o.outbox();
o.saveOutbox({ ...stored(), fresh: 5 });
assert.match(await toNew({ new_number: '+55 21 97777-6666' }), /Not drafted: the limit of 5 new conversations a day is reached/);
assert.match(await call('draft_message', { chat: 'Ana', text: 'Oi, Ana' }), /NOT sent/, 'chats that exist go on as before');
o.saveOutbox({ ...stored(), fresh: 0, lookups: 15 });
assert.match(await toNew({ new_number: '+55 21 97777-6666' }), /limit of 15 number lookups a day/);
o.saveOutbox({ ...stored(), lookups: 0, drafts: [] });

// ---------- marking a chat as read ----------
{
  const nowS = Math.floor(Date.now() / 1000), at = (s: number) => new Date(s * 1000).toISOString();
  incoming = [{ id: 'm1', ts: nowS - 600, participant: '1@lid' }, { id: 'm2', ts: nowS - 300, participant: '2@s.whatsapp.net' }, { id: 'm3', ts: nowS - 10, participant: '1@lid' }];
  assert.match(await call('mark_read', { chat: 'Nobody' }), /No chat matches/);
  assert.match(await call('mark_read', { chat: 'Ana', until: 'yesterday-ish' }), /Cannot parse date/);
  assert.equal(readKeys.length, 0);
  // only up to the last message that was read: what came after stays unread
  assert.match(await call('mark_read', { chat: 'Ana', until: at(nowS - 300) }), /^Marked 2 messages in Ana as read, up to /);
  assert.deepEqual(readKeys[0], [{ remoteJid: JID, id: 'm1', fromMe: false, participant: '1@lid' }, { remoteJid: JID, id: 'm2', fromMe: false, participant: '2@s.whatsapp.net' }]);
  assert.ok(asked[0][1] < nowS - 13 * 86_400 && asked[0][1] > nowS - 15 * 86_400, 'the first time looks two weeks back, not at the whole history');
  // the next call starts where the last one stopped
  assert.match(await call('mark_read', { chat: 'Ana' }), /^Marked 1 messages in Ana/);
  assert.deepEqual(readKeys[1].map((k: any) => k.id), ['m3']);
  assert.equal(asked[asked.length - 1][1], nowS - 300);
  assert.match(await call('mark_read', { chat: 'Ana' }), /Nothing new to mark in Ana/); assert.equal(readKeys.length, 2);
  // a failure marks nothing as done, so the same messages are tried again
  incoming.push({ id: 'm4', ts: nowS - 1 }); readOk = false;
  assert.match(await call('mark_read', { chat: 'Ana' }), /Not marked: could not reach WhatsApp/);
  readOk = true;
  assert.match(await call('mark_read', { chat: 'Ana' }), /^Marked 1 messages/); assert.deepEqual(readKeys[2].map((k: any) => k.id), ['m4']);
  assert.ok(![...meta.values()].some((v) => v.includes('s.whatsapp.net')), 'which chats were marked is stored encrypted');
  // the chat's own read state goes too, naming the last message marked
  assert.equal(synced.length, 3);
  assert.deepEqual(synced[2], [{ markRead: true, lastMessages: [{ key: { remoteJid: JID, id: 'm4', fromMe: false }, messageTimestamp: nowS - 1 }] }, JID]);
  assert.match(await call('mark_read', { chat: 'Ana', since: at(nowS - 700), until: at(nowS - 300) }), /^Marked 2 messages in Ana as read.*read state went to the user's devices too\.$/, 'a marking can be repeated from a given time');
  assert.equal(asked[asked.length - 1][1], nowS - 700);
  assert.match(await call('mark_read', { chat: 'Ana' }), /Nothing new to mark/, 'and repeating it does not move the place reached');
  syncOk = false; incoming.push({ id: 'm4b', ts: nowS });
  assert.match(await call('mark_read', { chat: 'Ana' }), /^Marked 1 messages.*could not be updated \(App state key not present\), so it may still show as unread/);
  syncOk = true;
  // a group addresses its members one way, and each receipt has to name the sender that way
  {
    const G = '777@g.us'; started.push(G); const n0 = readKeys.length;
    incoming = [{ id: 'g1', ts: nowS - 50, participant: '5511910@s.whatsapp.net' }, { id: 'g2', ts: nowS - 40, participant: '20@lid' }, { id: 'g3', ts: nowS - 30, participant: '5511999@s.whatsapp.net' }];
    assert.match(await call('mark_read', { chat: G }), /^Marked 3 messages in .*1 of them are from members whose address in the group is not known/);
    assert.deepEqual(readKeys[n0].map((k: any) => k.participant), ['10@lid', '20@lid', '5511999@s.whatsapp.net'], 'by lid where the group goes by lid');
    groupMode = 'pn';
    assert.match(await call('mark_read', { chat: G, since: at(nowS - 100) }), /^Marked 3 messages/);
    assert.deepEqual(readKeys[n0 + 1].map((k: any) => k.participant), ['5511910@s.whatsapp.net', '5511920@s.whatsapp.net', '5511999@s.whatsapp.net'], 'by number where it goes by number');
    groupOk = false;
    assert.match(await call('mark_read', { chat: G, since: at(nowS - 100) }), /^Marked 3 messages/, 'without the member list the addresses kept with the messages are used');
    assert.deepEqual(readKeys[n0 + 2].map((k: any) => k.participant), incoming.map((r) => r.participant));
    groupOk = true; groupMode = 'lid'; incoming = [{ id: 'm9', ts: nowS }];
  }
  // the number's switch covers it too
  const readSoFar = readKeys.length;
  o.setSending(false); incoming.push({ id: 'm5', ts: nowS });
  assert.match(await call('mark_read', { chat: 'Ana' }), /Not marked: sending is turned off/);
  o.setSending(true); assert.equal(readKeys.length, readSoFar);
}

d = await draft(); o.setSending(false);
const before = sent.length;
assert.match(await send(d), /turned off for this number/); assert.match(await call('draft_message', { chat: 'Ana', text: 'x' }), /turned off for this number/);
o.setSending(true); assert.match(await send(d), /no such draft/, 'turning it off drops waiting drafts'); assert.equal(sent.length, before);
meta.delete('sending');
assert.equal(o.draftMessage(JID, 'x', 1).ok, true, 'the first number starts on'); assert.equal(o.draftMessage(JID, 'x', 2).ok, false, 'any other starts off');
assert.equal((await o.sendDraft({ id: 'a', chat: JID, text: 'x' }, 2)).ok, false);
assert.ok(!(await rpc('tools/list')).tools.some((t: any) => /sending|switch/.test(t.name)), 'no tool flips the switch');
env.ENABLE_SENDING = undefined; o.env = {};
assert.ok(!(await rpc('tools/list')).tools.some((t: any) => /send|draft/.test(t.name)), 'off by default');
assert.equal(o.draftMessage(JID, 'x', 1).ok, false); assert.equal((await o.sendDraft({ id: 'a', chat: JID, text: 'x' }, 1)).ok, false);
console.log('ok   drafting and sending');
