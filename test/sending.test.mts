// The two tools through the real MCP handler, and the Durable Object's send with a fake socket.
import assert from 'node:assert/strict';
const { handleMcp } = await import('../src/mcp.ts');
const { WhatsAppStore } = await import('../src/whatsapp-do.ts');
const { Vault } = await import('../src/vault.ts');
console.log = ((log) => (...a: any[]) => { if (!String(a[0]).startsWith('{')) log(...a); })(console.log);
const JID = '551@s.whatsapp.net';
const meta = new Map<string, string>();
const sent: any[] = [];
let ack: any = { attrs: {} }, connect = true, throwOnSend = false;
const o: any = Object.create(WhatsAppStore.prototype);
Object.assign(o, {
  env: { ENABLE_SENDING: 'yes' }, justSent: new Map(),
  unlocked: { vault: new Vault(Buffer.alloc(32, 7)), store: { listChats: () => [{ jid: JID, name: 'Ana' }], resolveChat: (r: string) => (r.includes('@') ? [{ jid: r, name: r }] : r === 'Ana' ? [{ jid: JID, name: 'Ana' }] : r === 'two' ? [{ jid: JID, name: 'Ana' }, { jid: '2@s.whatsapp.net', name: 'Bia' }] : []) } },
  meta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, v: string) => meta.set(k, v),
  withSocket: async (fn: any) => { if (!connect) throw new Error('could not connect to WhatsApp'); return fn({ user: { id: '1:1@s.whatsapp.net' }, waitForMessage: async () => ack, sendMessage: async (...a: any[]) => { sent.push(a); if (throwOnSend) throw new Error('boom'); } }); },
  isPaired: () => true, numbers: async () => [{ slot: 1, label: 'Main' }], timezone: async () => 'UTC', unlock: async () => {}, account: async () => ({ record: {} }), firstCall: () => false,
});
const env: any = { ENABLE_SENDING: 'yes', WA: { idFromName: (n: string) => n, get: () => o } };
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
assert.match(await call('draft_message', { chat: '999@s.whatsapp.net', text: 'x' }), /never starts new ones/);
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
