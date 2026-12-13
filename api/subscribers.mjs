import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { formatSubscribersCsv } from '../scripts/export-csv.mjs';

function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = Buffer.from(authHeader.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}

export default async function handler(req, res) {
  const adminToken = process.env.ADMIN_TOKEN || '';
  if (!adminToken) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
    return;
  }

  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Method not allowed.' }));
    return;
  }

  if (!verifyBearerToken(req.headers.authorization, adminToken)) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized.' }));
    return;
  }

  const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!databaseUrl) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Database not configured.' }));
    return;
  }

  try {
    const sql = neon(databaseUrl);
    await sql`
      CREATE TABLE IF NOT EXISTS subscribers (
        id BIGSERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ip_address TEXT,
        user_agent TEXT
      )
    `;
    const rows = await sql`
      SELECT id, email, created_at
      FROM subscribers
      ORDER BY id ASC
    `;

    const requestUrl = new URL(req.url || '/', 'http://localhost');
    const isCsv =
      req.query?.format === 'csv' || requestUrl.searchParams.get('format') === 'csv';

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (isCsv) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="gloom-subscribers.csv"');
      res.end(formatSubscribersCsv(rows));
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ count: rows.length, subscribers: rows }));
  } catch (err) {
    console.error('Failed to list subscribers:', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'Unable to fetch subscribers.' }));
  }
}
