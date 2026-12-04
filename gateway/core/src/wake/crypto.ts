import { b64urlDecode, b64urlEncode, randomBytes, utf8 } from '../encoding.ts';

export const WAKE_SIGNAL = 'connect';

export function p256Point(jwk: JsonWebKey): Uint8Array<ArrayBuffer> {
  const x = b64urlDecode(jwk.x ?? '');
  const y = b64urlDecode(jwk.y ?? '');
  if (jwk.crv !== 'P-256' || jwk.kty !== 'EC' || x.length !== 32 || y.length !== 32) {
    throw new Error('Invalid P-256 key');
  }
  return concat(Uint8Array.of(4), x, y);
}

export async function signedJwt(
  alg: 'ES256' | 'RS256',
  key: CryptoKey,
  claims: Record<string, string | number>,
): Promise<string> {
  const encode = (value: object) => b64urlEncode(utf8(JSON.stringify(value)));
  const input = `${encode({ alg, typ: 'JWT' })}.${encode(claims)}`;
  const algorithm = alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' };
  const signature = await crypto.subtle.sign(algorithm, key, utf8(input));
  return `${input}.${b64urlEncode(new Uint8Array(signature))}`;
}

/** RFC 8291 / RFC 8188, one final aes128gcm record containing the fixed wake signal. */
export async function sealWebPush(p256dh: string, auth: string): Promise<ArrayBuffer> {
  const receiver = b64urlDecode(p256dh);
  const authenticationSecret = b64urlDecode(auth);
  if (receiver.length !== 65 || receiver[0] !== 4 || authenticationSecret.length !== 16) {
    throw new Error('Invalid push subscription');
  }
  const publicKey = await crypto.subtle.importKey(
    'raw',
    receiver,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sender = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]);
  const senderPublic = new Uint8Array(await crypto.subtle.exportKey('raw', sender.publicKey));
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, sender.privateKey, 256);
  const salt = randomBytes(16);
  const secret = await hkdf(
    shared,
    authenticationSecret,
    concat(utf8('WebPush: info\0'), receiver, senderPublic),
    256,
  );
  const [key, nonce] = await Promise.all([
    hkdf(secret, salt, utf8('Content-Encoding: aes128gcm\0'), 128),
    hkdf(secret, salt, utf8('Content-Encoding: nonce\0'), 96),
  ]);
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    aes,
    concat(utf8(WAKE_SIGNAL), Uint8Array.of(2)),
  );
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = senderPublic.length;
  return concat(header, senderPublic, new Uint8Array(encrypted)).buffer;
}

async function hkdf(
  input: ArrayBuffer,
  salt: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  bits: number,
): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', input, 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((size, value) => size + value.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
