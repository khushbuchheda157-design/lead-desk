import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { startTestServer } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = pathToFileURL(join(ROOT, 'server/db.js')).href;
const DIGEST_URL = pathToFileURL(join(ROOT, 'server/lib/digest.js')).href;
const MAILER_URL = pathToFileURL(join(ROOT, 'server/lib/mailer.js')).href;

function runInTimezone(tz, script) {
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  return JSON.parse(stdout.trim());
}

test('digest includes leads from the full previous IST day when server timezone is UTC', () => {
  const script = `
    import { openDb, migrate } from ${JSON.stringify(DB_URL)};
    import { digestWindow, runDigest } from ${JSON.stringify(DIGEST_URL)};
    import { createMailer } from ${JSON.stringify(MAILER_URL)};

    const db = openDb(':memory:');
    migrate(db);
    const insertLead = db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
    );

    const leads = [
      ['Prev Day Late', 'prev@mail.example', '2026-06-13T23:59:59.999+05:30'],
      ['IST Midnight', 'mid@mail.example', '2026-06-14T00:00:00.000+05:30'],
      ['IST 02:15 AM', 'late2@mail.example', '2026-06-14T02:15:00.000+05:30'],
      ['IST 05:29:59 AM', 'late5@mail.example', '2026-06-14T05:29:59.999+05:30'],
      ['IST 05:30 AM', 'am530@mail.example', '2026-06-14T05:30:00.000+05:30'],
      ['IST Afternoon', 'aft@mail.example', '2026-06-14T14:00:00.000+05:30'],
      ['IST 23:59:59 PM', 'end@mail.example', '2026-06-14T23:59:59.999+05:30'],
      ['Next Day Midnight', 'next@mail.example', '2026-06-15T00:00:00.000+05:30'],
    ];
    for (const [name, email, ts] of leads) {
      insertLead.run(name, email, 'Enquiry', 'sales', new Date(ts).toISOString());
    }

    const now = new Date('2026-06-15T09:00:00+05:30');
    const win = digestWindow(now);
    const result = await runDigest(db, createMailer(db, { delayMs: 0 }), now);
    const mail = db.prepare('SELECT subject, body FROM outbox ORDER BY id DESC LIMIT 1').get();

    console.log(JSON.stringify({
      ymd: win.ymd,
      start: win.start.toISOString(),
      end: win.end.toISOString(),
      resultDate: result.date,
      resultCount: result.count,
      leadNames: result.leads.map((l) => l.name),
      mail,
    }));
  `;

  const out = runInTimezone('UTC', script);

  assert.equal(out.ymd, '2026-06-14');
  assert.equal(out.start, '2026-06-13T18:30:00.000Z');
  assert.equal(out.end, '2026-06-14T18:29:59.999Z');
  assert.equal(out.resultDate, '2026-06-14');
  assert.equal(out.resultCount, 6);
  assert.deepEqual(out.leadNames, [
    'IST Midnight',
    'IST 02:15 AM',
    'IST 05:29:59 AM',
    'IST 05:30 AM',
    'IST Afternoon',
    'IST 23:59:59 PM',
  ]);
  assert.equal(out.mail.subject, 'Lead summary for 2026-06-14');
  assert.ok(!out.mail.body.includes('Prev Day Late'));
  assert.ok(!out.mail.body.includes('Next Day Midnight'));
  for (const name of out.leadNames) {
    assert.ok(out.mail.body.includes(name), `Expected digest email body to include "${name}"`);
  }
});

test('digestWindow returns exact IST day bounds regardless of host timezone', () => {
  const script = `
    import { digestWindow } from ${JSON.stringify(DIGEST_URL)};
    const now = new Date('2026-06-15T09:00:00+05:30');
    const win = digestWindow(now);
    console.log(JSON.stringify({
      ymd: win.ymd,
      start: win.start.toISOString(),
      end: win.end.toISOString(),
    }));
  `;

  for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
    const out = runInTimezone(tz, script);
    assert.equal(out.ymd, '2026-06-14', `tz=${tz}`);
    assert.equal(out.start, '2026-06-13T18:30:00.000Z', `tz=${tz}`);
    assert.equal(out.end, '2026-06-14T18:29:59.999Z', `tz=${tz}`);
  }
});

test('POST /api/internal/digest returns previous IST day summary using injected clock', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-06-15T09:00:00+05:30') });
  t.db
    .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('Night Lead', 'night@mail.example', 'Late enquiry', 'sales', new Date('2026-06-14T01:30:00.000+05:30').toISOString());

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-06-14');
  assert.equal(res.body.count, 1);
  assert.equal(res.body.leads[0].name, 'Night Lead');
  await t.close();
});
