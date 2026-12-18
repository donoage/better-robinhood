import { createHash, createHmac } from 'node:crypto';

export interface R2PresignConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  defaultTtlSeconds?: number;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(pathStr: string): string {
  return pathStr
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Generates an AWS Signature Version 4 presigned GET URL compatible with Cloudflare R2 and Amazon S3.
 * Pure Node crypto (zero SDK dependencies).
 */
export function createPresignedGetUrl(
  config: R2PresignConfig,
  objectKey: string,
  opts?: { ttlSeconds?: number; nowMs?: number; downloadFilename?: string },
): string {
  const cleanKey = objectKey.replace(/^\/+/, '');
  if (!cleanKey || cleanKey.includes('..')) {
    throw new Error('Invalid object key for presigned download');
  }
  const ttl = Math.max(10, Math.min(3600, Math.trunc(opts?.ttlSeconds ?? config.defaultTtlSeconds ?? 60)));
  const now = new Date(opts?.nowMs ?? Date.now());
  const { amzDate, dateStamp } = formatAmzDate(now);

  const parsedEndpoint = new URL(config.endpoint);
  const basePath = parsedEndpoint.pathname.replace(/\/+$/, '');
  const canonicalUri = `${basePath}/${encodeRfc3986(config.bucket)}/${encodePathSegments(cleanKey)}`;
  const host = parsedEndpoint.host;
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${config.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(ttl)],
    ['X-Amz-SignedHeaders', 'host'],
  ];

  if (opts?.downloadFilename) {
    const safeName = opts.downloadFilename.replace(/[^A-Za-z0-9._-]/g, '_');
    queryParams.push(['response-content-disposition', `attachment; filename="${safeName}"`]);
  }

  const encodedParams = queryParams
    .map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([ka, va], [kb, vb]) =>
      ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0,
    );
  const canonicalQuery = encodedParams.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, config.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return `${parsedEndpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
