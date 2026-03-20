/**
 * JWT utility — leaf node with no local imports.
 * Only imports from node packages (not in repo).
 */

const JWT_SECRET = process.env['JWT_SECRET'] ?? 'dev-secret-do-not-use-in-production';
const TOKEN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface TokenPayload {
  userId: string;
  iat: number;
  exp: number;
}

export function generateToken(userId: string): string {
  const payload: TokenPayload = {
    userId,
    iat: Date.now(),
    exp: Date.now() + TOKEN_EXPIRY_MS,
  };
  // Simplified: real impl would use jsonwebtoken or similar
  return Buffer.from(JSON.stringify(payload)).toString('base64') + '.' + JWT_SECRET.slice(0, 8);
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    const [payloadB64] = token.split('.');
    if (!payloadB64) return null;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf-8')) as TokenPayload;
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export const TOKEN_VERSION = '1.0';
