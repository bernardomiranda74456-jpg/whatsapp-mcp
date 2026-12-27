// Reminders waiting for the phone: what is accepted, how it is kept, who can take it, and the two tools.
import assert from 'node:assert/strict';
const { cleanReminder, sealReminder, openReminder, MAX_WAITING } = await import('../src/reminders.ts');
const { handleMcp } = await import('../src/mcp.ts');
const { WhatsAppStore } = await import('../src/whatsapp-do.ts');
const { Vault, wrapForToken, unwrapForToken } = await import('../src/vault.ts');
const { mintReminderFeed, readReminderFeed, dropReminderFeed, mintSession, readSession } = await import('../src/auth.ts');
console.log = ((log) => (...a: any[]) => { if (!String(a[0]).startsWith('{')) log(...a); })(console.log);

// ---------- what a reminder may be ----------
const good = cleanReminder('  Pagar  o\ncondomínio ', '2026-12-29T09:00:00-03:00', ' Apsa ');
assert.deepEqual(good, { ok: true, reminder: { titulo: 'Pagar o condomínio', data: '2026-12-29T09:00:00', nota: 'Apsa' } }, 'the time stays as the clock shows it: the offset is read past');
for (const w of ['2026-12-29T09:00', '2026-12-29T09:00:59', '2026-12-29T09:00:00Z', '2026-12-29T09:00:00.000+0530']) {
  const c = cleanReminder('x', w, undefined); assert.ok(c.ok && c.reminder.data === '2026-12-29T09:00:00' && c.reminder.nota === '', w);
}
for (const w of ['', 'amanhã', '2026-12-29', '2026-13-01T09:00', '2026-02-30T09:00', '2026-12-29T24:00', '2026-12-29T09:60', '29/12/2026 09:00', 5, null, '2026-12-29T09:00 <b>']) assert.equal(cleanReminder('x', w, '').ok, false, String(w));
for (const t of ['', '   ', 5, null, undefined, 'x'.repeat(201)]) assert.equal(cleanReminder(t, '2026-12-29T09:00', '').ok, false);
assert.equal((cleanReminder('x', '2026-12-29T09:00', 'n'.repeat(400)) as any).reminder.nota.length, 300);

// ---------- sealed under a key of its own ----------
const K1 = Buffer.alloc(32, 1), K2 = Buffer.alloc(32, 2), R = (good as any).reminder;
const blob = sealReminder(K1, R);
assert.deepEqual(openReminder(K1, blob), R); assert.equal(openReminder(K2, blob), null); assert.equal(openReminder(K1, 'AAAA'), null);
assert.ok(!Buffer.from(blob, 'base64').includes('condom'), 'sealed');
assert.equal(unwrapForToken('tok', wrapForToken('tok', K1, 'reminders')), null, 'a reminder key is not a session key');
assert.equal(unwrapForToken('tok', wrapForToken('tok', K1), 'reminders'), null, 'nor the other way round');
assert.ok(unwrapForToken('tok', wrapForToken('tok', K1, 'reminders'), 'reminders')!.equals(K1));

// ---------- the object that keeps the queue ----------
const meta = new Map<string, string>(), kv = new Map<string, string>();
const DEK = Buffer.alloc(32, 7);
const o: any = Object.create(WhatsAppStore.prototype);
Object.assign(o, { env: {}, unlocked: { vault: new Vault(DEK) }, meta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, v: string) => meta.set(k, v),
  numbers: async () => [{ slot: 1, label: 'Main' }], timezone: async () => 'UTC', unlock: async () => {}, isPaired: () => true, firstCall: () => false });
const locked: any = Object.create(WhatsAppStore.prototype); // the same object, reached without the user's key
Object.assign(locked, { env: {}, meta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, v: string) => meta.set(k, v) });
assert.deepEqual(o.reminderStatus(), { link: false, waiting: 0, asked: null, given: null });
assert.deepEqual(o.queueReminder(R), { ok: false, error: 'no link' });
assert.equal(locked.takeReminders('anything'), null); assert.equal(locked.takeReminders(''), null);
const key1 = Buffer.from(o.newReminderFeed('id-1'), 'base64');
assert.equal(key1.length, 32); assert.ok(!key1.equals(DEK), "never the messages' key");
assert.ok(![...meta.values()].some((v) => v.includes(key1.toString('base64'))), 'the queue key is kept sealed');
assert.deepEqual(o.queueReminder(R), { ok: true, waiting: 1 });
assert.deepEqual(o.queueReminder({ ...R, titulo: 'Segundo' }), { ok: true, waiting: 2 });
assert.ok(![...meta.values()].some((v) => /condom|Segundo|Apsa/.test(v) || /condom|Segundo|Apsa/.test(Buffer.from(v, 'base64').toString('latin1'))), 'what waits is not readable where it is kept');
assert.equal(locked.takeReminders('id-2'), null, 'another link takes nothing');
assert.equal(o.reminderStatus().waiting, 2); assert.equal(o.reminderStatus().asked, null);
// a new link: the old one opens nothing, what waited is still there under the new key
const key2 = Buffer.from(o.newReminderFeed('id-2'), 'base64');
assert.ok(!key2.equals(key1)); assert.equal(locked.takeReminders('id-1'), null, 'the link before it is dead');
const got: string[] = locked.takeReminders('id-2');
assert.deepEqual(got.map((b) => openReminder(key2, b)), [R, { ...R, titulo: 'Segundo' }], 'in order, readable with the key the link carries');
assert.ok(got.every((b) => openReminder(key1, b) === null) && got.every((b) => { try { new Vault(DEK).open(Buffer.from(b, 'base64'), 'reminder'); return false; } catch { return true; } }));
assert.deepEqual(locked.takeReminders('id-2'), [], 'taken once');
const st = o.reminderStatus(); assert.ok(st.link && st.waiting === 0 && st.asked! > 0 && st.given!.n === 2);
for (let i = 0; i < MAX_WAITING; i++) assert.equal(o.queueReminder(R).ok, true);
assert.deepEqual(o.queueReminder(R), { ok: false, error: 'full' });
o.dropReminderFeed();
assert.equal(locked.takeReminders('id-2'), null); assert.deepEqual(o.queueReminder(R), { ok: false, error: 'no link' }); assert.equal(o.reminderStatus().waiting, 0);

// ---------- the link ----------
const env: any = { WA: { idFromName: (n: string) => n, get: () => o }, OAUTH_KV: { put: async (k: string, v: string, opt?: any) => { kv.set(k, v); puts.push([k, opt]); }, get: async (k: string) => kv.get(k) ?? null, delete: async (k: string) => { kv.delete(k); } } };
const puts: any[] = [];
const who = { userId: 'owner', dek: DEK };
const t1 = await mintReminderFeed(env, who);
assert.match(t1, /^[A-Za-z0-9_-]{43}$/);
assert.ok(puts.at(-1)[0].startsWith('feed:') && !puts.at(-1)[1]?.expirationTtl, 'it does not expire by itself');
assert.ok(![...kv.keys(), ...kv.values()].some((v) => v.includes(t1)), 'the link itself is never stored');
assert.ok(unwrapForToken(t1, JSON.parse([...kv.values()][0]).k) === null, 'what is filed under the link cannot be opened as a session');
const f1 = (await readReminderFeed(env, t1))!;
assert.equal(f1.userId, 'owner'); assert.equal(f1.id, o.reminderFeedId());
assert.equal(await readReminderFeed(env, t1.slice(0, -2) + 'zz'), null); assert.equal(await readReminderFeed(env, ''), null); assert.equal(await readReminderFeed(env, 'x'.repeat(500)), null);
assert.equal(await readSession(env, t1), null, 'a reminder link is not a session');
assert.equal(await readReminderFeed(env, await mintSession(env, who, 600)), null, 'and a session is not a reminder link');
o.queueReminder(R);
assert.deepEqual(locked.takeReminders(f1.id).map((b: string) => openReminder(f1.key, b)), [R]);
const t2 = await mintReminderFeed(env, who);
assert.equal(await readReminderFeed(env, t1), null, 'a new link ends the old one'); assert.ok(await readReminderFeed(env, t2));
assert.equal([...kv.keys()].filter((k) => k.startsWith('feed:')).length, 1);
await dropReminderFeed(env, who);
assert.equal(await readReminderFeed(env, t2), null); assert.equal([...kv.keys()].filter((k) => k.startsWith('feed:')).length, 0);

// ---------- the two tools ----------
let id = 0;
const rpc = async (method: string, params: any = {}) => (await (await handleMcp(new Request('https://x.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) }), env, { userId: 'owner', dek: DEK.toString('base64') })).json() as any).result;
const call = async (name: string, a: any) => { const r = await rpc('tools/call', { name, arguments: a }); return [r.content[0].text as string, Boolean(r.isError)] as const; };
const tools = (await rpc('tools/list')).tools;
assert.deepEqual(Object.keys(tools.find((t: any) => t.name === 'queue_reminder').inputSchema.properties).sort(), ['note', 'title', 'when']);
assert.equal(tools.find((t: any) => t.name === 'reminders_waiting').annotations.readOnlyHint, true);
assert.ok(!tools.some((t: any) => /feed|link/.test(t.name) && /reminder/.test(t.name)), 'no tool makes or shows the link');
let [txt, bad] = await call('queue_reminder', { title: 'Pagar', when: '2026-12-29T09:00' });
assert.ok(bad && /no reminder link yet/.test(txt) && txt.includes('https://x.test/lembretes'));
assert.match((await call('reminders_waiting', {}))[0], /no reminder link yet/);
const t3 = await mintReminderFeed(env, who), f3 = (await readReminderFeed(env, t3))!;
[txt, bad] = await call('queue_reminder', { title: 'Pagar', when: 'amanhã' }); assert.ok(bad && /Not queued: when must be/.test(txt));
[txt, bad] = await call('queue_reminder', { title: 'Pagar o condomínio', when: '2026-12-29T09:00:00-03:00', note: 'Apsa' });
assert.ok(!bad && /Queued for the phone: "Pagar o condomínio", 2026-12-29 09:00\. 1 waiting\. The phone has never collected/.test(txt), txt);
assert.ok(!txt.includes(t3), 'a tool never shows the link');
assert.match((await call('reminders_waiting', {}))[0], /^1 waiting\. The phone has never collected/);
assert.deepEqual(locked.takeReminders(f3.id).map((b: string) => openReminder(f3.key, b)), [{ titulo: 'Pagar o condomínio', data: '2026-12-29T09:00:00', nota: 'Apsa' }]);
assert.match((await call('reminders_waiting', {}))[0], /^0 waiting\. The phone last collected at .+ Last handed over: 1 at /);
for (let i = 0; i < MAX_WAITING; i++) o.queueReminder(R);
[txt, bad] = await call('queue_reminder', { title: 'x', when: '2026-12-29T09:00' }); assert.ok(bad && /already waiting/.test(txt));
console.log('ok   reminders for the phone');
