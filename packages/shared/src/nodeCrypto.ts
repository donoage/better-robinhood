import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { EntitlementClaimsSchema, type EntitlementClaims } from './entitlement.js';

export const ENTITLEMENT_AUDIENCE = 'better-robinhood-desktop';

export function b64urlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64urlDecode(input: string): Buffer {
  const padLen = (4 - (input.length % 4)) % 4;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  return Buffer.from(padded, 'base64');
}

export function computePkceS256(verifier: string): string {
  return b64urlEncode(createHash('sha256').update(verifier, 'ascii').digest());
}

export function verifyEntitlementJwt(
  token: string,
  publicKey: KeyObject | string,
  opts: {
    issuer: string;
    audience?: string;
    nowMs: number;
    clockSkewSec?: number;
  },
): { ok: true; claims: EntitlementClaims } | { ok: false; reason: string } {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed_jwt' };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  try {
    const header = JSON.parse(b64urlDecode(headerB64).toString('utf8')) as Record<string, unknown>;
    if (header['alg'] !== 'EdDSA') {
      return { ok: false, reason: 'unsupported_alg' };
    }
    const keyObj = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
    if (keyObj.asymmetricKeyType !== 'ed25519') {
      return { ok: false, reason: 'invalid_public_key' };
    }
    const sigBuf = b64urlDecode(sigB64);
    const valid = verify(null, Buffer.from(`${headerB64}.${payloadB64}`, 'ascii'), keyObj, sigBuf);
    if (!valid) {
      return { ok: false, reason: 'invalid_signature' };
    }
    const rawClaims: unknown = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
    const parsed = EntitlementClaimsSchema.safeParse(rawClaims);
    if (!parsed.success) {
      return { ok: false, reason: 'invalid_claims' };
    }
    const claims = parsed.data;
    if (claims.iss !== opts.issuer) {
      return { ok: false, reason: 'issuer_mismatch' };
    }
    const expectedAud = opts.audience ?? ENTITLEMENT_AUDIENCE;
    if (claims.aud !== expectedAud) {
      return { ok: false, reason: 'audience_mismatch' };
    }
    const nowSec = Math.floor(opts.nowMs / 1000);
    const skew = opts.clockSkewSec ?? 30;
    if (claims.exp + skew <= nowSec) {
      return { ok: false, reason: 'token_expired' };
    }
    if (claims.iat - skew > nowSec) {
      return { ok: false, reason: 'token_not_yet_valid' };
    }
    return { ok: true, claims };
  } catch {
    return { ok: false, reason: 'parse_error' };
  }
}
