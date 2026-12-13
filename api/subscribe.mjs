import { neon } from '@neondatabase/serverless';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 10;
const MAX_BODY_BYTES = 4096;

const rateLimitMap = new Map();
let schemaPromise = null;
let schemaDatabaseUrl = null;

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);

  if (timestamps.length >= RATE_MAX_REQUESTS) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((RATE_WINDOW_MS - (now - timestamps[0])) / 1000)
    );
    rateLimitMap.set(ip, timestamps);
    return { allowed: false, retryAfterSeconds };
  }

  timestamps.push(now);
  rateLimitMap.set(ip, timestamps);
  return { allowed: true, retryAfterSeconds: 0 };
}

async function parseRequestBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      const raw = req.body.toString('utf8');
      return raw ? JSON.parse(raw) : {};
    }
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      return req.body;
    }
    throw new Error('Invalid JSON payload');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const parsed = raw ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSON payload');
  }
  return parsed;
}

async function ensureSchema(sql, databaseUrl) {
  if (schemaPromise && schemaDatabaseUrl === databaseUrl) {
    return schemaPromise;
  }
  schemaDatabaseUrl = databaseUrl;
  schemaPromise = sql`
    CREATE TABLE IF NOT EXISTS subscribers (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip_address TEXT,
      user_agent TEXT
    )
  `.catch((err) => {
    schemaPromise = null;
    schemaDatabaseUrl = null;
    throw err;
  });
  return schemaPromise;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'POST' });
    return;
  }

  const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!databaseUrl) {
    sendJson(res, 503, {
      ok: false,
      error: 'Waitlist storage is not configured yet. Please try again shortly.',
    });
    return;
  }

  const ip = getClientIp(req);
  const rate = checkRateLimit(ip);
  if (!rate.allowed) {
    sendJson(
      res,
      429,
      { ok: false, error: 'Too many requests. Please try again in a few minutes.' },
      { 'Retry-After': String(rate.retryAfterSeconds) }
    );
    return;
  }

  let payload;
  try {
    payload = await parseRequestBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { ok: false, error: 'Malformed JSON body.' });
    return;
  }

  if (typeof payload.website === 'string' && payload.website.trim() !== '') {
    sendJson(res, 200, {
      ok: true,
      status: 'subscribed',
      message: 'You’re on the list. We’ll notify you when Gloom launches.',
    });
    return;
  }

  const email = String(payload.email ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
    sendJson(res, 400, { ok: false, error: 'Please enter a valid email address.' });
    return;
  }

  const userAgent = String(req.headers['user-agent'] || '').slice(0, 512) || null;

  try {
    const sql = neon(databaseUrl);
    await ensureSchema(sql, databaseUrl);

    const rows = await sql`
      INSERT INTO subscribers (email, ip_address, user_agent)
      VALUES (${email}, ${ip}, ${userAgent})
      ON CONFLICT (email) DO NOTHING
      RETURNING id
    `;

    if (rows.length > 0) {
      sendJson(res, 201, {
        ok: true,
        status: 'subscribed',
        message: 'You’re on the list. We’ll notify you when Gloom launches.',
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      status: 'already_subscribed',
      message: 'You’re already on the list. We’ll notify you when Gloom launches.',
    });
  } catch (err) {
    console.error('Failed to store waitlist subscriber:', err);
    sendJson(res, 500, { ok: false, error: 'Unable to save right now. Please try again.' });
  }
}
