/**
 * Admission tokens: `base64url(payload).base64url(HMAC-SHA256(payload))`.
 *
 * Signed instead of looked up so the InventoryDO can check a token without
 * calling the QueueDO on every hold. That keeps the queue off the hot path.
 * The catch: a token can't be revoked before it expires, so its lifetime stays short.
 */

export interface AdmissionClaims {
  eventId: string;
  userId: string;
  /** Epoch ms after which the token is no longer accepted. */
  exp: number;
}

const encoder = new TextEncoder();

export async function signAdmission(claims: AdmissionClaims, secret: string): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await hmac(payload, secret);
  return `${payload}.${base64url(signature)}`;
}

export type VerifyResult = { ok: true; claims: AdmissionClaims } | { ok: false; reason: string };

export async function verifyAdmission(
  token: string | null | undefined,
  secret: string,
  expected: { eventId: string; userId: string },
  now: number,
): Promise<VerifyResult> {
  if (!token) return { ok: false, reason: "missing token" };
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return { ok: false, reason: "malformed token" };

  // crypto.subtle.verify is a constant-time comparison, so it doesn't leak the signature through timing.
  const key = await importKey(secret);
  let signatureBytes: Uint8Array;
  try {
    signatureBytes = fromBase64url(signature);
  } catch {
    return { ok: false, reason: "malformed token" };
  }
  const valid = await crypto.subtle.verify("HMAC", key, signatureBytes, encoder.encode(payload));
  if (!valid) return { ok: false, reason: "bad signature" };

  let claims: AdmissionClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
  } catch {
    return { ok: false, reason: "malformed token" };
  }
  if (claims.eventId !== expected.eventId) return { ok: false, reason: "wrong event" };
  if (claims.userId !== expected.userId) return { ok: false, reason: "wrong user" };
  if (claims.exp <= now) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}

// The secret never changes, so import the key once instead of on every request.
// (Measured: no visible throughput change locally. Per-request cost is dominated by the DO round trip; see docs/LOAD_TEST_RESULTS.md.)
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    keyCache.set(secret, key);
  }
  return key;
}

async function hmac(data: string, secret: string): Promise<Uint8Array> {
  const key = await importKey(secret);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
