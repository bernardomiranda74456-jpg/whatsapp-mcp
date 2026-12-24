// Sending an image: what counts as one, WhatsApp's media encryption, and the draft rules around it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const M = await import('../src/media-out.ts');
const O = await import('../src/outbox.ts');
const { encryptedStream } = await import('@whiskeysockets/baileys');
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCrRRRXkH0gUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAH/2Q==', 'base64'), PROGRESSIVE = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAWAQEBAQAAAAAAAAAAAAAAAAAABAX/2gAMAwEAAhADEAAAAZCPSAAAAAAAAAAA/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQABBQJD/8QAFBEBAAAAAAAAAAAAAAAAAAAAMP/aAAgBAwEBPwFP/8QAFBEBAAAAAAAAAAAAAAAAAAAAMP/aAAgBAgEBPwFP/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQAGPwJD/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQABPyFD/9oADAMBAAIAAwAAABAIIIIIIIIIIIL/xAAUEQEAAAAAAAAAAAAAAAAAAAAw/9oACAEDAQE/EE//xAAUEQEAAAAAAAAAAAAAAAAAAAAw/9oACAECAQE/EE//xAAUEAEAAAAAAAAAAAAAAAAAAABQ/9oACAEBAAE/EEP/2Q==', 'base64'), PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAV0lEQVR4Xu3RAQkAIQAEQTXNxzG2seRTLMJMgjt2nv2Nl62Xx/8cqClQU6CmQE2BmgI1BWoK1BSoKVBToKZATYGaAjUFagrUFKgpUFOgpkBNgZoCNQVqFypcAaBgYxYHAAAAAElFTkSuQmCC', 'base64');

// JPEG and PNG by their own bytes, with their size; anything else is not an image
assert.deepEqual(M.sniffImage(JPEG), { mime: 'image/jpeg', width: 64, height: 48 });
assert.deepEqual(M.sniffImage(PROGRESSIVE), { mime: 'image/jpeg', width: 64, height: 48 });
assert.deepEqual(M.sniffImage(PNG), { mime: 'image/png', width: 64, height: 48 });
for (const bad of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('%PDF-1.7'), Buffer.from('GIF89a' + 'x'.repeat(40)), JPEG.subarray(0, 12), Buffer.alloc(0)]) assert.equal(M.sniffImage(bad), null);

// what we encrypt, a recipient can read; and it is not the picture in the clear
const e = await M.encryptMedia(JPEG);
assert.equal(e.mediaKey.length, 32); assert.equal(e.fileLength, JPEG.length);
assert.ok(!e.enc.includes(JPEG.subarray(0, 16))); assert.equal(e.enc.length % 16, 10, 'whole AES blocks, then a 10-byte mac');
assert.deepEqual(await M.decryptMedia(e.enc, e.mediaKey), JPEG);
assert.deepEqual(e.fileSha256, M.sha256(JPEG)); assert.deepEqual(e.fileEncSha256, M.sha256(e.enc));
const tampered = Buffer.from(e.enc); tampered[3] ^= 1;
await assert.rejects(M.decryptMedia(tampered, e.mediaKey), /bad mac/);
assert.notDeepEqual((await M.encryptMedia(JPEG)).enc, e.enc, 'a fresh key each time');

// the same format as the WhatsApp library's own: what it encrypts, this decrypts, and both give the same bytes for one key
const theirs = await encryptedStream(JPEG, 'image');
const theirEnc = readFileSync(theirs.encFilePath);
assert.deepEqual(await M.decryptMedia(theirEnc, theirs.mediaKey), JPEG);
const same = await M.encryptMedia(JPEG, 'image', theirs.mediaKey);
assert.deepEqual(same.enc, theirEnc); assert.deepEqual(same.fileEncSha256, Buffer.from(theirs.fileEncSha256));

// the upload: to WhatsApp's host, the ciphertext only, and the answer's url and path come back
const seen: any[] = [];
const up = await M.uploadEncrypted({ auth: 'a/b+c', hosts: [{ hostname: 'bad.example' }, { hostname: 'mmg.example' }] }, e, (async (url: string, init: any) => {
  seen.push([url, init]);
  return url.includes('bad.') ? new Response('nope', { status: 500 }) : Response.json({ url: 'https://mmg.example/v/x.enc', direct_path: '/v/x.enc' });
}) as any);
assert.deepEqual(up, { url: 'https://mmg.example/v/x.enc', directPath: '/v/x.enc' });
assert.equal(seen.length, 2, 'the next host is tried when one fails');
assert.match(seen[1][0], /^https:\/\/mmg\.example\/mms\/image\/[A-Za-z0-9_-]+\?auth=a%2Fb%2Bc&token=[A-Za-z0-9_-]+$/);
assert.deepEqual(seen[1][1].body, e.enc); assert.equal(seen[1][1].method, 'POST');
await assert.rejects(M.uploadEncrypted({ auth: 'a', hosts: [{ hostname: 'bad.example' }] }, e, (async () => new Response('{}', { status: 401 })) as any), /did not take the image \(upload answered 401\)/);

// draft rules: an image is uploaded once, the send must name it, and a text draft takes none
const base = O.tidy(O.emptyOutbox(), 1000, 'd1');
const d = (o: any = {}) => ({ id: 'a1', jid: '551@s.whatsapp.net', name: 'Ana', text: 'Olha', at: 1000, ...o });
const q = { id: 'a1', chat: '551@s.whatsapp.net', text: 'Olha' };
const img = { sha: 'ab'.repeat(32), mime: 'image/jpeg', size: 10, width: 4, height: 3 };
const waiting = O.addDraft(base, d({ image: {} }));
assert.throws(() => O.takeDraft(waiting, q), /not been uploaded yet/);
const ready = O.attachImage(waiting, 'a1', img);
assert.throws(() => O.attachImage(ready, 'a1', img), /already has its image/);
assert.throws(() => O.attachImage(ready, 'zz', img), /no such draft/);
assert.throws(() => O.attachImage(O.addDraft(base, d()), 'a1', img), /without an image/);
assert.throws(() => O.takeDraft(ready, q), /pass its sha256/);
assert.throws(() => O.takeDraft(ready, { ...q, imageSha: 'cd'.repeat(32) }), /not the one uploaded/);
assert.throws(() => O.takeDraft(ready, { ...q, text: 'Outra', imageSha: img.sha }), /not exactly/);
assert.equal(O.takeDraft(ready, { ...q, imageSha: img.sha.toUpperCase() }).draft.image!.sha, img.sha);
assert.throws(() => O.takeDraft(O.addDraft(base, d()), { ...q, imageSha: img.sha }), /has no image/);
assert.throws(() => O.addDraft(base, d({ text: ' ' })), /empty/);
O.addDraft(base, d({ text: '', image: {} })); // a picture needs no caption
console.log('ok   images out');
