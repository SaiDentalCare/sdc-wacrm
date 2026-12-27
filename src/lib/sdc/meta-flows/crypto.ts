// ============================================================
// KareOps Connect (SDC Phase 9F) — WhatsApp Flows data-endpoint encryption.
//
// Meta's protocol: each request carries `encrypted_aes_key` (RSA-OAEP, SHA-256, with the business's public key
// uploaded to the phone number), `initial_vector` (16 bytes) and `encrypted_flow_data` (AES-128-GCM, the last
// 16 bytes are the tag). The response is the JSON encrypted with the same AES key and the request IV with every
// bit flipped, tag appended, base64, sent as plain text.
//
// Keys come only from the server environment: SDC_META_FLOW_PRIVATE_KEY (PEM, or base64 of the PEM), optional
// SDC_META_FLOW_PRIVATE_KEY_PASSPHRASE, and SDC_META_FLOW_PREVIOUS_PRIVATE_KEY during a rotation. Nothing here
// logs a key, a payload or an error detail.
// ============================================================

import { constants, createCipheriv, createDecipheriv, createPrivateKey, privateDecrypt, type KeyObject } from 'node:crypto';

type Env = Record<string, string | undefined>;

export class FlowCryptoError extends Error {
  constructor() { super('flow_payload_undecryptable'); this.name = 'FlowCryptoError'; }
}

function readKey(raw: string | undefined, passphrase: string | undefined): KeyObject | null {
  if (!raw?.trim()) return null;
  let pem = raw.trim().replace(/\\n/g, '\n');
  if (!pem.includes('-----BEGIN')) {
    try { pem = Buffer.from(pem, 'base64').toString('utf8'); } catch { return null; }
  }
  try {
    const key = createPrivateKey({ key: pem, format: 'pem', ...(passphrase ? { passphrase } : {}) });
    return key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : null;
  } catch {
    return null;
  }
}

/** Current key first, then the previous one (rotation). Invalid or short keys are ignored. */
export function flowPrivateKeys(env: Env = process.env): KeyObject[] {
  return [
    readKey(env.SDC_META_FLOW_PRIVATE_KEY, env.SDC_META_FLOW_PRIVATE_KEY_PASSPHRASE),
    readKey(env.SDC_META_FLOW_PREVIOUS_PRIVATE_KEY, env.SDC_META_FLOW_PREVIOUS_PRIVATE_KEY_PASSPHRASE ?? env.SDC_META_FLOW_PRIVATE_KEY_PASSPHRASE),
  ].filter((key): key is KeyObject => key !== null);
}

export interface DecryptedFlowRequest {
  payload: Record<string, unknown>;
  aesKey: Buffer;
  iv: Buffer;
}

const B64 = /^[A-Za-z0-9+/=_-]+$/;

/** Throws FlowCryptoError (answer HTTP 421) for anything that cannot be decrypted with a configured key. */
export function decryptFlowRequest(body: unknown, keys: KeyObject[]): DecryptedFlowRequest {
  const value = body as Record<string, unknown> | null;
  const fields = ['encrypted_flow_data', 'encrypted_aes_key', 'initial_vector'] as const;
  if (!value || typeof value !== 'object' || fields.some(field => typeof value[field] !== 'string' || !B64.test(String(value[field])))) {
    throw new FlowCryptoError();
  }
  const encryptedKey = Buffer.from(String(value.encrypted_aes_key), 'base64');
  const iv = Buffer.from(String(value.initial_vector), 'base64');
  const data = Buffer.from(String(value.encrypted_flow_data), 'base64');
  if (iv.length !== 16 || data.length <= 16 || data.length > 64 * 1024) throw new FlowCryptoError();
  for (const key of keys) {
    let aesKey: Buffer;
    try {
      aesKey = privateDecrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, encryptedKey);
    } catch {
      continue;
    }
    if (aesKey.length !== 16) continue;
    try {
      const decipher = createDecipheriv('aes-128-gcm', aesKey, iv);
      decipher.setAuthTag(data.subarray(data.length - 16));
      const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
      const payload = JSON.parse(plain) as unknown;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new FlowCryptoError();
      return { payload: payload as Record<string, unknown>, aesKey, iv };
    } catch {
      throw new FlowCryptoError();
    }
  }
  throw new FlowCryptoError();
}

export function flipIv(iv: Buffer): Buffer {
  return Buffer.from(iv.map(byte => byte ^ 0xff));
}

/** AES-128-GCM with the request key and the flipped IV; base64(ciphertext || tag). */
export function encryptFlowResponse(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const cipher = createCipheriv('aes-128-gcm', aesKey, flipIv(iv));
  const out = Buffer.concat([cipher.update(JSON.stringify(response), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return out.toString('base64');
}
