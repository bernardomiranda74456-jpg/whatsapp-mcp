import assert from 'node:assert/strict';
const { addDraft, takeDraft, tidy, emptyOutbox, cleanPhone, countLookup, DRAFT_TTL_MS, DAILY_LIMIT, NEW_CHATS_A_DAY, LOOKUPS_A_DAY } = await import('../src/outbox.ts');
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
// a new conversation: a full phone number, a few a day, counted apart from the day's messages
for (const [typed, digits] of [['+55 21 99924-4481', '5521999244481'], ['55 (21) 97100.3557', '5521971003557'], ['5521999244481', '5521999244481']]) assert.equal(cleanPhone(typed), digits);
for (const bad of ['', '99924-4481', '021 99924 4481', '+55 21 9992x 4481', '5521999244481@s.whatsapp.net', '55 +21 99924 4481', '1'.repeat(16), 'Ana']) assert.throws(() => cleanPhone(bad), /phone number/);
const f = addDraft(tidy(emptyOutbox(), 1000, 'd1'), d({ fresh: true }));
const tf = takeDraft(f, q);
assert.deepEqual([tf.state.sent, tf.state.fresh], [1, 1]);
assert.equal(takeDraft(s, q).state.fresh, 0, 'a message to a chat that exists is no new conversation');
assert.throws(() => takeDraft({ ...f, fresh: NEW_CHATS_A_DAY }, q), /new conversations a day/);
assert.equal(takeDraft({ ...s, fresh: NEW_CHATS_A_DAY }, q).state.sent, 1, 'chats that exist are not held back by it');
assert.throws(() => addDraft(s, d({ fresh: true, jid: '1-2@g.us' })), /only be with a phone number/);
assert.throws(() => addDraft(s, d({ fresh: true, jid: '9@lid' })), /only be with a phone number/);
assert.equal(countLookup(tidy(emptyOutbox(), 1000, 'd1')).lookups, 1);
assert.throws(() => countLookup({ ...s, lookups: LOOKUPS_A_DAY }), /lookups a day/);
assert.throws(() => countLookup({ ...s, fresh: NEW_CHATS_A_DAY }), /new conversations a day/);
assert.deepEqual([tidy({ ...s, fresh: 3, lookups: 9 }, 1001, 'd2').fresh, tidy({ ...s, fresh: 3, lookups: 9 }, 1001, 'd2').lookups, tidy({ ...s, fresh: 3, lookups: 9 }, 1001, 'd1').fresh], [0, 0, 3]);
console.log('ok   outbox rules');
