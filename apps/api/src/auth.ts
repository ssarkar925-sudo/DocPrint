import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateJobToken(): { plaintext: string; hash: string } {
  const plaintext = randomBytes(16).toString('base64url'); // 128-bit CSPRNG
  return { plaintext, hash: sha256Hex(plaintext) };
}

export function generateSessionToken(): { plaintext: string; hash: string } {
  const plaintext = randomBytes(32).toString('base64url'); // 256-bit CSPRNG
  return { plaintext, hash: sha256Hex(plaintext) };
}

export function safeEqualHex(aHex: string, bHex: string): boolean {
  if (!/^[a-f0-9]+$/i.test(aHex) || !/^[a-f0-9]+$/i.test(bHex) || aHex.length !== bHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
}

export function verifyJobToken(presentedToken: string, storedHash: string): boolean {
  if (!presentedToken || presentedToken.length < 20) return false;
  return safeEqualHex(sha256Hex(presentedToken), storedHash);
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const [scheme, token] = authHeader.split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  return token.trim() || null;
}

// RFC 6265bis: __Host- prefix requires Secure; use plain dp_sess ONLY on non-HTTPS local dev.
export function getAdminCookieName(secure: boolean): string {
  return secure ? '__Host-dp_sess' : 'dp_sess';
}

export function extractHostCookie(cookieHeader: string | undefined, name?: string): string | null {
  if (!cookieHeader) return null;
  const targets = name ? [name] : ['__Host-dp_sess', 'dp_sess'];
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (targets.includes(key)) {
      const value = part.slice(idx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export function verifyInternalHmac(
  secret: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  body: string,
  nowMs = Date.now(),
): boolean {
  if (!timestampHeader || !signatureHeader) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 30_000) return false;
  const expected = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return safeEqualHex(expected, signatureHeader);
}

export function buildAdminSessionCookie(token: string, secure: boolean, maxAgeSec = 8 * 3600): string {
  const cookieName = getAdminCookieName(secure);
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
