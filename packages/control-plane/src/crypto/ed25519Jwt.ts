import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { EntitlementClaimsSchema, type EntitlementClaims } from '@better-robinhood/shared';
import {
  b64urlEncode,
  computePkceS256,
  ENTITLEMENT_AUDIENCE,
  verifyEntitlementJwt,
} from '@better-robinhood/shared/node';

export { computePkceS256, ENTITLEMENT_AUDIENCE, verifyEntitlementJwt };

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Reads a secret file strictly: rejects symlinks, non-regular files, and overly permissive modes on POSIX.
 */
export function readSecretFileStrict(filePath: string): string {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Secret path must be a regular non-symlink file: ${filePath}`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`Secret file ${filePath} has unsafe permissions; expected 0400 or 0600`);
  }
  return readFileSync(filePath, 'utf8').trim();
}

export interface Ed25519KeyMaterial {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyPem: string;
}

export function loadOrGenerateEd25519Key(opts: {
  privateKeyFile?: string;
  privateKeyPem?: string;
  kid?: string;
  allowEphemeral?: boolean;
}): Ed25519KeyMaterial {
  const kid = (opts.kid ?? 'brh-v1').trim() || 'brh-v1';
  let pem: string | null = null;
  if (opts.privateKeyFile && opts.privateKeyFile.trim().length > 0) {
    pem = readSecretFileStrict(opts.privateKeyFile.trim());
  } else if (opts.privateKeyPem && opts.privateKeyPem.trim().length > 0) {
    pem = opts.privateKeyPem.trim();
  }

  let privateKey: KeyObject;
  let publicKey: KeyObject;
  if (pem) {
    privateKey = createPrivateKey(pem);
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error(`Expected Ed25519 private key, got ${privateKey.asymmetricKeyType ?? 'unknown'}`);
    }
    publicKey = createPublicKey(privateKey);
  } else if (opts.allowEphemeral) {
    const pair = generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    publicKey = pair.publicKey;
  } else {
    throw new Error('Ed25519 private key required (set CP_ED25519_PRIVATE_KEY_FILE)');
  }

  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { kid, privateKey, publicKey, publicKeyPem };
}

export function signEntitlementJwt(
  claims: EntitlementClaims,
  key: Pick<Ed25519KeyMaterial, 'kid' | 'privateKey'>,
): string {
  const validated = EntitlementClaimsSchema.parse(claims);
  const headerB64 = b64urlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: key.kid }));
  const payloadB64 = b64urlEncode(JSON.stringify(validated));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = sign(null, Buffer.from(signingInput, 'ascii'), key.privateKey);
  return `${signingInput}.${b64urlEncode(sig)}`;
}

export function exportPublicJwks(key: Pick<Ed25519KeyMaterial, 'kid' | 'publicKey'>): {
  keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; kid: string; use: 'sig'; alg: 'EdDSA'; x: string }>;
} {
  const jwk = key.publicKey.export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) {
    throw new Error('Failed to export Ed25519 public JWK coordinate');
  }
  return {
    keys: [
      {
        kty: 'OKP',
        crv: 'Ed25519',
        kid: key.kid,
        use: 'sig',
        alg: 'EdDSA',
        x: jwk.x,
      },
    ],
  };
}
