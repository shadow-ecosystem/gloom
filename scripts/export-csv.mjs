import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { neon } from '@neondatabase/serverless';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DB_PATH = path.join(DATA_DIR, 'waitlist.db');
const CSV_PATH = path.join(DATA_DIR, 'subscribers.csv');

export const CSV_HEADER = 'email,created_at\n';

/**
 * Escapes a single CSV field and neutralizes formula-leading characters.
 */
export function escapeCsvField(value) {
  let str = String(value ?? '');
  if (/^[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Formats an array of subscriber rows into a CSV document.
 */
export function formatSubscribersCsv(rows) {
  const lines = rows.map(
    (row) =>
      `${escapeCsvField(row.email)},${escapeCsvField(
        row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
      )}\n`
  );
  return CSV_HEADER + lines.join('');
}

async function runCliExport() {
  const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;

  if (databaseUrl) {
    const sql = neon(databaseUrl);
    const rows = await sql`
      SELECT email, created_at
      FROM subscribers
      ORDER BY id ASC
    `;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CSV_PATH, formatSubscribersCsv(rows), 'utf8');
    console.log(`Exported ${rows.length} subscriber(s) from Neon Postgres to data/subscribers.csv.`);
    return;
  }

  if (!fs.existsSync(DB_PATH)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CSV_PATH, CSV_HEADER, 'utf8');
    console.log('No waitlist database found yet. Initialized empty data/subscribers.csv (0 subscribers).');
    return;
  }

  const db = new DatabaseSync(DB_PATH);
  try {
    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'subscribers'")
      .get();

    const rows = tableExists
      ? db.prepare('SELECT email, created_at FROM subscribers ORDER BY id ASC').all()
      : [];

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CSV_PATH, formatSubscribersCsv(rows), 'utf8');
    console.log(`Exported ${rows.length} subscriber(s) from SQLite to data/subscribers.csv.`);
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCliExport();
}
