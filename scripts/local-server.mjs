import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CSV_HEADER, escapeCsvField, formatSubscribersCsv } from './export-csv.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 4173;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

const DATA_DIR = path.join(ROOT_DIR, 'data');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DB_PATH = path.join(DATA_DIR, 'waitlist.db');
const CSV_PATH = path.join(DATA_DIR, 'subscribers.csv');

const MAX_BODY_BYTES = 4096;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 10;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const STATIC_ALLOWLIST = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8' }],
  ['/script.js', { file: 'script.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', contentType: 'image/svg+xml' }],
]);

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(CSV_PATH)) {
  fs.writeFileSync(CSV_PATH, CSV_HEADER, 'utf8');
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT
  );
`);

const insertSubscriberStmt = db.prepare(
  'INSERT OR IGNORE INTO subscribers (email, created_at, ip_address, user_agent) VALUES (?, ?, ?, ?)'
);
const listSubscribersStmt = db.prepare(
  'SELECT id, email, created_at FROM subscribers ORDER BY id ASC'
);

const rateLimitMap = new Map();

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendNotFound(res) {
  applySecurityHeaders(res);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function getClientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const timestamps = (rateLimitMap.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);

  if (timestamps.length >= RATE_MAX_REQUESTS) {
    const oldest = timestamps[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
    rateLimitMap.set(ip, timestamps);
    return { allowed: false, retryAfterSeconds };
  }

  timestamps.push(now);
  rateLimitMap.set(ip, timestamps);
  return { allowed: true, retryAfterSeconds: 0 };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      reject({ statusCode: 415, message: 'Content-Type must be application/json.' });
      return;
    }

    let size = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject({ statusCode: 413, message: 'Request body too large.' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject({ statusCode: 400, message: 'Invalid JSON payload.' });
          return;
        }
        resolve(parsed);
      } catch {
        reject({ statusCode: 400, message: 'Malformed JSON body.' });
      }
    });

    req.on('error', () => {
      if (!aborted) {
        reject({ statusCode: 400, message: 'Request stream error.' });
      }
    });
  });
}

function verifyBearerToken(authHeader) {
  if (!ADMIN_TOKEN || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = Buffer.from(authHeader.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(ADMIN_TOKEN, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}

async function handleSubscribe(req, res) {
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
    payload = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Invalid request.' });
    return;
  }

  // Quietly succeed for automated honeypot submissions without storing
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

  const createdAt = new Date().toISOString();
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 512) || null;
  const result = insertSubscriberStmt.run(email, createdAt, ip, userAgent);

  if (result.changes === 1) {
    fs.appendFileSync(CSV_PATH, `${escapeCsvField(email)},${escapeCsvField(createdAt)}\n`, 'utf8');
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
}

function handleGetSubscribers(req, res, requestUrl) {
  if (!ADMIN_TOKEN) {
    sendNotFound(res);
    return;
  }

  if (!verifyBearerToken(req.headers.authorization)) {
    applySecurityHeaders(res);
    res.writeHead(401, {
      'Content-Type': 'application/json; charset=utf-8',
      'WWW-Authenticate': 'Bearer',
    });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized.' }));
    return;
  }

  const rows = listSubscribersStmt.all();
  if (requestUrl.searchParams.get('format') === 'csv') {
    applySecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="gloom-subscribers.csv"',
      'Cache-Control': 'no-store',
    });
    res.end(formatSubscribersCsv(rows));
    return;
  }

  sendJson(res, 200, { count: rows.length, subscribers: rows });
}

function handleStatic(req, res, pathname) {
  const entry = STATIC_ALLOWLIST.get(pathname);
  if (!entry) {
    sendNotFound(res);
    return;
  }

  const filePath = path.join(PUBLIC_DIR, entry.file);
  fs.readFile(filePath, (err, content) => {
    if (err) {
      sendNotFound(res);
      return;
    }
    applySecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const { pathname } = requestUrl;

  if (req.method === 'POST' && pathname === '/api/subscribe') {
    await handleSubscribe(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/subscribers') {
    handleGetSubscribers(req, res, requestUrl);
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    handleStatic(req, res, pathname);
    return;
  }

  applySecurityHeaders(res);
  res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'Method not allowed.' }));
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`Gloom server listening on http://${HOST}:${PORT}`);
});
