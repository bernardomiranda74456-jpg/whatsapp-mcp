/**
 * An image on its way out: what kind it is, and WhatsApp's own encryption for media.
 *
 * WhatsApp never sees a file in the clear. The sender encrypts it under a fresh key, uploads the ciphertext, and puts
 * the key in the (end-to-end encrypted) message. Baileys does this through temp files; here it is done in memory, on
 * a buffer that is already small, so it runs the same in a Worker and in a test.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { getMediaKeys } from '@whiskeysockets/baileys';

export const MAX_IMAGE_BYTES = 1024 * 1024;
export const MAX_THUMB_BYTES = 12 * 1024;

export interface ImageInfo { mime: 'image/jpeg' | 'image/png'; width: number; height: number }

/** JPEG or PNG, by its own bytes and never by what the upload claimed, with its size in pixels. */
export function sniffImage(b: Uint8Array): ImageInfo | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length > 24 && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a && v.getUint32(12) === 0x49484452) {
    return { mime: 'image/png', width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker >= 0xd0 && marker <= 0xd9) { i += 2; continue; }
      const len = v.getUint16(i + 2);
      // the frame headers (baseline, progressive...) carry the size; C4, C8 and CC are tables, not frames
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = v.getUint16(i + 5), width = v.getUint16(i + 7);
        return width && height ? { mime: 'image/jpeg', width, height } : null;
      }
      if (len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();

export interface Encrypted { enc: Buffer; mediaKey: Buffer; fileSha256: Buffer; fileEncSha256: Buffer; fileLength: number }

/** Encrypt as WhatsApp expects: AES-256-CBC, then the first 10 bytes of an HMAC over the IV and the ciphertext. */
export async function encryptMedia(plain: Uint8Array, kind: 'image' = 'image', mediaKey: Buffer = randomBytes(32)): Promise<Encrypted> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, kind);
  const c = createCipheriv('aes-256-cbc', cipherKey!, iv!);
  const body = Buffer.concat([c.update(plain), c.final()]);
  const mac = createHmac('sha256', macKey!).update(iv!).update(body).digest().subarray(0, 10);
  const enc = Buffer.concat([body, mac]);
  return { enc, mediaKey, fileSha256: sha256(plain), fileEncSha256: sha256(enc), fileLength: plain.length };
}

/** The other direction, as a recipient does it. Here so the tests can prove a recipient could read what we send. */
export async function decryptMedia(enc: Uint8Array, mediaKey: Buffer, kind: 'image' = 'image'): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, kind);
  const body = enc.subarray(0, enc.length - 10);
  const mac = createHmac('sha256', macKey!).update(iv!).update(body).digest().subarray(0, 10);
  if (!mac.equals(Buffer.from(enc.subarray(enc.length - 10)))) throw new Error('bad mac');
  const d = createDecipheriv('aes-256-cbc', cipherKey!, iv!);
  return Buffer.concat([d.update(body), d.final()]);
}

const forUpload = (b: Buffer) => encodeURIComponent(b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));

/** Put the ciphertext on WhatsApp's media servers. `conn` is what the socket's refreshMediaConn gives. */
export async function uploadEncrypted(
  conn: { auth: string; hosts: { hostname: string }[] }, e: Encrypted, fetcher: typeof fetch = fetch,
): Promise<{ url: string; directPath: string }> {
  const name = forUpload(e.fileEncSha256);
  let last = 'no upload host';
  for (const { hostname } of conn.hosts.slice(0, 3)) {
    try {
      const r = await fetcher(`https://${hostname}/mms/image/${name}?auth=${encodeURIComponent(conn.auth)}&token=${name}`, {
        method: 'POST', body: e.enc, headers: { 'content-type': 'application/octet-stream', origin: 'https://web.whatsapp.com' },
        signal: AbortSignal.timeout(30_000),
      });
      const j = (await r.json().catch(() => null)) as { url?: string; direct_path?: string } | null;
      if (j?.url && j.direct_path) return { url: j.url, directPath: j.direct_path };
      last = `upload answered ${r.status}`;
    } catch (err: any) { last = err?.message ?? 'upload failed'; }
  }
  throw new Error(`WhatsApp did not take the image (${last})`);
}
