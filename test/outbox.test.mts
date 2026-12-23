import assert from 'node:assert/strict';
const { addDraft, takeDraft, tidy, emptyOutbox, DRAFT_TTL_MS, DAILY_LIMIT } = await import('../src/outbox.ts');
const d = (o: any = {}) => ({ id: 'a1', jid: '551@s.whatsapp.net', name: 'Ana', text: 'Oi, tudo bem?', at: 1000, ...o });
const q = { id: 'a1', chat: '551@s.whatsapp.net', text: 'Oi, tudo bem?' };
const s = addDraft(tidy(emptyOutbox(), 1000, 'd1'), d());
assert.throws(() => takeDraft(s, { ...q, text: 'Oi' }), /not exactly/);
assert.throws(() => takeDraft(s, { ...q, chat: '552@s.whatsapp.net' }), /recipient/);
assert.throws(() => takeDraft(s, { ...q, id: 'zz' }), /no such draft/);
const t = takeDraft(s, q);
assert.equal(t.state.sent, 1);
assert.throws(() => takeDraft(t.state, q), /no such draft/); // once only
assert.throws(() => takeDraft(tidy(s, 1000 + DRAFT_TTL_MS, 'd1'), q), /no such draft/); // expired
assert.throws(() => takeDraft({ ...s, sent: DAILY_LIMIT }, q), /limit/);
assert.equal(tidy({ ...s, sent: 9 }, 1001, 'd2').sent, 0);
for (const jid of ['1@newsletter', 'status@broadcast', '1@broadcast']) assert.throws(() => addDraft(s, d({ jid })), /cannot/);
assert.throws(() => addDraft(s, d({ text: '  ' })), /empty/);
assert.throws(() => addDraft(s, d({ text: 'x'.repeat(2001) })), /longer/);
addDraft(s, d({ jid: '1-2@g.us' }));
console.log('ok   outbox rules');
