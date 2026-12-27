import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { Client } = require('pg');
const { readFileSync } = require('fs');
const { join, dirname } = require('path');
const { fileURLToPath } = require('url');

const __dirname = dirname(fileURLToPath(import.meta.url));

// The database address and password come only from DATABASE_URL (set on Render).
// Never write them in this file: the repository is not a safe place for passwords.
function connection() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  let u;
  try { u = new URL(process.env.DATABASE_URL); } catch { throw new Error('DATABASE_URL is not a valid address (special characters in the password must be %-encoded)'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  return {
    host: u.hostname, port: parseInt(u.port || '5432'), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: u.pathname.slice(1) || 'postgres', ssl: local ? false : { rejectUnauthorized: false },
  };
}

async function main() {
  console.log('Connecting to Supabase...');

  const client = new Client({ ...connection(), connectionTimeoutMillis: 10_000, statement_timeout: 30_000, query_timeout: 35_000 });
  await client.connect();
  console.log('Connected.');

  const sql = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  const statements = sql.split(';')
    .map(s => s.replace(/^(\s*--[^\n]*\n)+/gm, '').trim())
    .filter(s => {
      if (s.length <= 5 || s.startsWith('--')) return false;
      // Never run a DROP from this file. It executes on every deploy, and a
      // single DROP of a junction table takes every role assignment and granted
      // permission with it. schema.sql no longer contains any, but this runs
      // unattended against production — the guard stays.
      if (s.trimStart().toUpperCase().startsWith('DROP ')) {
        console.log('[schema] Skipped DROP statement (destructive):', s.slice(0, 60));
        return false;
      }
      return true;
    });

  console.log(`Applying ${statements.length} statements...`);
  let ok = 0, skip = 0, err = 0;
  for (const stmt of statements) {
    try {
      await client.query(stmt);
      ok++;
    } catch (e) {
      if (e.message.includes('already exists') || e.message.includes('duplicate')) skip++;
      else { console.error('ERR:', e.message.slice(0, 120)); err++; }
    }
  }

  console.log(`Schema: ${ok} applied, ${skip} skipped, ${err} errors`);
  await client.end();
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
