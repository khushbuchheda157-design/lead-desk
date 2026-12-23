import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = pathToFileURL(join(ROOT, 'server/db.js')).href;
const APP_URL = pathToFileURL(join(ROOT, 'server/app.js')).href;
const MAILER_URL = pathToFileURL(join(ROOT, 'server/lib/mailer.js')).href;

async function startWithDb(db, { clock } = {}) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, { method = 'GET', body } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  return { request, close: () => new Promise((r) => server.close(r)) };
}

function runInUtc(script) {
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  return JSON.parse(stdout.trim());
}

test('leadsToday persists across separate app instances sharing the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);

  const instanceA = await startWithDb(db);
  const instanceB = await startWithDb(db);

  try {
    const created = await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Ada', email: 'ada@mail.example', message: 'Hello' },
    });
    assert.equal(created.status, 201);

    // Instance B simulates a cold start or another Lambda instance reading the same DB.
    const stats = await instanceB.request('/api/stats');
    assert.equal(stats.status, 200);
    assert.deepEqual(stats.body, { leadsToday: 1 });
  } finally {
    await instanceA.close();
    await instanceB.close();
  }
});

test('leadsToday counts only the current IST day with half-open boundaries under UTC', () => {
  const script = `
    import { openDb, migrate } from ${JSON.stringify(DB_URL)};
    import { createApp } from ${JSON.stringify(APP_URL)};
    import { createMailer } from ${JSON.stringify(MAILER_URL)};

    const db = openDb(':memory:');
    migrate(db);
    const insertLead = db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
    );

    const rows = [
      ['Prev Day Last Ms', 'prev@mail.example', '2026-06-14T23:59:59.999+05:30'],
      ['IST Midnight', 'mid@mail.example', '2026-06-15T00:00:00.000+05:30'],
      ['IST 02:00 AM', 'late@mail.example', '2026-06-15T02:00:00.000+05:30'],
      ['IST 10:00 AM', 'morn@mail.example', '2026-06-15T10:00:00.000+05:30'],
      ['IST 23:59:59.999', 'end@mail.example', '2026-06-15T23:59:59.999+05:30'],
      ['Next Day Midnight', 'next@mail.example', '2026-06-16T00:00:00.000+05:30'],
    ];
    for (const [name, email, ts] of rows) {
      insertLead.run(name, email, 'Enquiry', 'sales', new Date(ts).toISOString());
    }

    const app = createApp({
      db,
      mailer: createMailer(db, { delayMs: 0 }),
      clock: () => new Date('2026-06-15T10:00:00+05:30'),
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const res = await fetch(\`http://127.0.0.1:\${server.address().port}/api/stats\`);
      console.log(JSON.stringify({ status: res.status, body: await res.json() }));
    } finally {
      await new Promise((r) => server.close(r));
    }
  `;

  const out = runInUtc(script);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { leadsToday: 4 });
});

test('leadsToday resets at midnight IST without requiring a new lead submission', async () => {
  const db = openDb(':memory:');
  migrate(db);

  let now = new Date('2026-06-15T23:59:59.000+05:30');
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'Evening Lead',
    'evening@mail.example',
    'Hi',
    'sales',
    new Date('2026-06-15T22:00:00.000+05:30').toISOString(),
  );

  const server = await startWithDb(db, { clock: () => now });
  try {
    const before = await server.request('/api/stats');
    assert.equal(before.status, 200);
    assert.deepEqual(before.body, { leadsToday: 1 });

    now = new Date('2026-06-16T00:00:00.000+05:30');
    const after = await server.request('/api/stats');
    assert.equal(after.status, 200);
    assert.deepEqual(after.body, { leadsToday: 0 });
  } finally {
    await server.close();
  }
});
