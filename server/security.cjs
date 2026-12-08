const crypto = require('crypto');

const IS_PROD = process.env.NODE_ENV === 'production';
const COOKIE_NAME = 'mcms_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours

const COOKIE_SECURE =
  process.env.COOKIE_SECURE !== undefined
    ? process.env.COOKIE_SECURE === 'true'
    : IS_PROD;

const RAW_CORS =
  process.env.CORS_ORIGINS !== undefined
    ? process.env.CORS_ORIGINS
    : IS_PROD
      ? ''
      : 'http://localhost:5173,http://127.0.0.1:5173';

const ALLOWED_ORIGINS = new Set(
  RAW_CORS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

// Resolve JWT signing secret
let JWT_SECRET;
if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32) {
  JWT_SECRET = process.env.JWT_SECRET;
} else if (IS_PROD) {
  console.error('FATAL: JWT_SECRET must be set and at least 32 characters in production.');
  process.exit(1);
} else {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[SECURITY] JWT_SECRET not set or <32 chars; generated ephemeral secret for non-production mode.');
  }
}

// Password hashing (scrypt)
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const DUMMY_HASH = hashPassword('dummy-timing-equalization-password');

function isHashed(value) {
  return typeof value === 'string' && value.startsWith('scrypt$');
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(plain), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

function verifyPassword(plain, stored) {
  if (!stored || !isHashed(stored)) {
    // Perform dummy scrypt to keep timing uniform
    verifyPassword(plain, DUMMY_HASH);
    return false;
  }
  const parts = stored.split('$');
  if (parts.length !== 6) return false;
  const [, nStr, rStr, pStr, saltB64, keyB64] = parts;
  const N = parseInt(nStr, 10);
  const r = parseInt(rStr, 10);
  const p = parseInt(pStr, 10);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

  try {
    const salt = Buffer.from(saltB64, 'base64');
    const expectedKey = Buffer.from(keyB64, 'base64');
    const derived = crypto.scryptSync(String(plain), salt, expectedKey.length, { N, r, p });
    if (derived.length !== expectedKey.length) return false;
    return crypto.timingSafeEqual(derived, expectedKey);
  } catch {
    return false;
  }
}

function migratePlaintextPasswords(db) {
  const users = db.get('users');
  let migrated = 0;
  for (const u of users) {
    if (u.password && !isHashed(u.password)) {
      db.update('users', u.id, { password: hashPassword(u.password) });
      migrated++;
    }
  }
  if (migrated > 0 && process.env.NODE_ENV !== 'test') {
    console.log(`[SECURITY] Migrated ${migrated} plaintext user password(s) to scrypt hashes.`);
  }
}

function warnDefaultCredentials(db) {
  const demoPasswords = ['admin123', 'doctor123', 'reception123', 'pharmacy123'];
  const users = db.get('users');
  const weakUsers = [];
  for (const u of users) {
    for (const demo of demoPasswords) {
      if (verifyPassword(demo, u.password)) {
        weakUsers.push(u.username);
        break;
      }
    }
  }
  if (weakUsers.length > 0) {
    console.warn(`[SECURITY WARNING] Accounts still using default demo passwords: ${weakUsers.join(', ')}. Rotate immediately.`);
  }
}

// HS256 JWT helpers
function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url');
}

const revokedJtis = new Map(); // jti -> exp (epoch seconds)

function pruneRevoked() {
  const now = Math.floor(Date.now() / 1000);
  for (const [jti, exp] of revokedJtis.entries()) {
    if (exp <= now) revokedJtis.delete(jti);
  }
}

function revokeSession(jti, exp) {
  pruneRevoked();
  if (jti) {
    revokedJtis.set(jti, exp || Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS);
  }
}

function signSession(user) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_TTL_SECONDS;
  const jti = crypto.randomUUID();

  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64urlEncode(
    JSON.stringify({
      sub: user.id,
      role: user.role,
      ver: user.tokenVersion || 0,
      jti,
      iat,
      exp
    })
  );

  const signingInput = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(signingInput).digest('base64url');
  return { token: `${signingInput}.${sig}`, jti, exp };
}

function verifySession(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(headerB64).toString('utf8'));
    payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
  } catch {
    return null;
  }

  if (!header || header.alg !== 'HS256') return null;

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto.createHmac('sha256', JWT_SECRET).update(signingInput).digest();
  let actualSig;
  try {
    actualSig = b64urlDecode(sigB64);
  } catch {
    return null;
  }

  if (actualSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return null;

  const now = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload.sub !== 'string' || typeof payload.exp !== 'number' || payload.exp <= now) {
    return null;
  }

  pruneRevoked();
  if (payload.jti && revokedJtis.has(payload.jti)) {
    return null;
  }

  return payload;
}

function parseCookies(header) {
  const cookies = {};
  if (!header || typeof header !== 'string') return cookies;
  const pairs = header.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function authenticateToken(db, token) {
  const payload = verifySession(token);
  if (!payload) return null;

  const user = db.getById('users', payload.sub);
  if (!user) return null;
  if (user.role !== payload.role) return null;
  if ((user.tokenVersion || 0) !== payload.ver) return null;

  return {
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role,
    specialty: user.specialty || 'Medical Staff',
    jti: payload.jti,
    exp: payload.exp
  };
}

function safeUser(u) {
  if (!u) return null;
  const { password: _pw, tokenVersion: _tv, ...rest } = u;
  return rest;
}

function isAllowedOrigin(origin, host) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  if (req.path.startsWith('/api')) {
    res.setHeader('Cache-Control', 'no-store');
  }

  if (IS_PROD) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );
  }

  if (COOKIE_SECURE) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}

function originGuard(req, res, next) {
  if (!req.path.startsWith('/api')) return next();
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  const origin = req.headers.origin;
  if (!origin) return next();
  if (!isAllowedOrigin(origin, req.headers.host)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  next();
}

function createLoginLimiter() {
  const WINDOW_MS = 15 * 60 * 1000;
  const MAX_USER_FAILS = 5;
  const MAX_IP_FAILS = 50;

  const userBuckets = new Map();
  const ipBuckets = new Map();

  function getBucket(map, key, now) {
    let entry = map.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + WINDOW_MS };
      map.set(key, entry);
    }
    return entry;
  }

  return {
    check(ip, username) {
      const now = Date.now();
      const userKey = `${ip}|${String(username || '').toLowerCase()}`;
      const uEntry = userBuckets.get(userKey);
      if (uEntry && uEntry.resetAt > now && uEntry.count >= MAX_USER_FAILS) {
        return { allowed: false, retryAfterSec: Math.ceil((uEntry.resetAt - now) / 1000) };
      }
      const iEntry = ipBuckets.get(ip);
      if (iEntry && iEntry.resetAt > now && iEntry.count >= MAX_IP_FAILS) {
        return { allowed: false, retryAfterSec: Math.ceil((iEntry.resetAt - now) / 1000) };
      }
      return { allowed: true };
    },
    recordFailure(ip, username) {
      const now = Date.now();
      const userKey = `${ip}|${String(username || '').toLowerCase()}`;
      getBucket(userBuckets, userKey, now).count += 1;
      getBucket(ipBuckets, ip, now).count += 1;
    },
    reset(ip, username) {
      const userKey = `${ip}|${String(username || '').toLowerCase()}`;
      userBuckets.delete(userKey);
    }
  };
}

function setSessionCookie(res, token) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const parts = [
    `${COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=0'
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function requireAuth(db) {
  return (req, res, next) => {
    if (req.path === '/auth/login' || req.path === '/auth/logout') {
      return next();
    }
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    const user = authenticateToken(db, token);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = user;
    next();
  };
}

function requireRole(db, ...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!roles.includes(req.user.role)) {
      const cleanPath = req.originalUrl.split('?')[0];
      db.insert('audit_logs', {
        timestamp: new Date().toISOString(),
        username: req.user.username,
        role: req.user.role,
        action: 'Access Denied',
        details: `Unauthorized ${req.method} ${cleanPath}`
      });
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

module.exports = {
  IS_PROD,
  COOKIE_NAME,
  COOKIE_SECURE,
  SESSION_TTL_SECONDS,
  ALLOWED_ORIGINS,
  hashPassword,
  verifyPassword,
  isHashed,
  migratePlaintextPasswords,
  warnDefaultCredentials,
  signSession,
  verifySession,
  revokeSession,
  parseCookies,
  authenticateToken,
  safeUser,
  isAllowedOrigin,
  securityHeaders,
  originGuard,
  createLoginLimiter,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole
};
