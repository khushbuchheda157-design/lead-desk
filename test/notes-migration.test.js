import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { addUser } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT, 'server/migrations');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('migration 004 backfills NULL note content from body without overwriting existing content', async () => {
  const migDir = makeTempDir('lead-desk-mig-');
  const db = openDb(':memory:');
  let server;
  try {
    // Apply 001 and 002 (state before migration 003).
    copyFileSync(join(MIGRATIONS_DIR, '001_init.sql'), join(migDir, '001_init.sql'));
    copyFileSync(join(MIGRATIONS_DIR, '002_notes.sql'), join(migDir, '002_notes.sql'));
    assert.deepEqual(migrate(db, migDir), ['001_init.sql', '002_notes.sql']);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db
        .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
        .run('Priya', 'priya@mail.example', 'Need a quote', 'sales').lastInsertRowid,
    );
    const legacyNoteId = Number(
      db
        .prepare('INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)')
        .run(leadId, 1, 'Legacy note text', '2026-06-14T10:00:00.000Z').lastInsertRowid,
    );

    // Apply migration 003 and reproduce the bug: legacy note still has content = NULL.
    copyFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), join(migDir, '003_notes_content.sql'));
    assert.deepEqual(migrate(db, migDir), ['003_notes_content.sql']);

    const beforeRow = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(legacyNoteId);
    assert.equal(beforeRow.body, 'Legacy note text');
    assert.equal(beforeRow.content, null);

    // Add a newer note whose content is already populated and differs from body.
    const existingNoteId = Number(
      db
        .prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(leadId, 1, 'Old body value', 'Keep this formatted content', '2026-06-15T10:00:00.000Z')
        .lastInsertRowid,
    );

    // Run pending migrations from the real migrations directory (must include 004).
    const ran = migrate(db);
    assert.ok(ran.includes('004_backfill_notes_content.sql'));

    const applied = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name);
    assert.ok(applied.includes('004_backfill_notes_content.sql'));

    // Legacy note content restored from body; existing non-null content untouched.
    const legacyAfter = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(legacyNoteId);
    assert.equal(legacyAfter.body, 'Legacy note text');
    assert.equal(legacyAfter.content, 'Legacy note text');

    const existingAfter = db.prepare('SELECT body, content FROM notes WHERE id = ?').get(existingNoteId);
    assert.equal(existingAfter.body, 'Old body value');
    assert.equal(existingAfter.content, 'Keep this formatted content');

    // GET /api/leads/:id returns the restored text.
    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      body.notes.map((n) => n.text),
      ['Legacy note text', 'Keep this formatted content'],
    );

    // Running migrate() again is idempotent and changes no data.
    assert.deepEqual(migrate(db), []);
    assert.deepEqual(
      db.prepare('SELECT id, body, content FROM notes ORDER BY id').all().map((r) => ({ ...r })),
      [
        { id: legacyNoteId, body: 'Legacy note text', content: 'Legacy note text' },
        { id: existingNoteId, body: 'Old body value', content: 'Keep this formatted content' },
      ],
    );
  } finally {
    if (server) await new Promise((r) => server.close(r));
    db.close();
    rmSync(migDir, { recursive: true, force: true });
  }
});

test('seed script populates both body and content for newly seeded notes', () => {
  const dir = makeTempDir('lead-desk-seed-');
  const dbPath = join(dir, 'seed-test.db');
  try {
    execFileSync(process.execPath, [join(ROOT, 'server/seed.js')], {
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });

    const db = openDb(dbPath);
    try {
      const summary = db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN body IS NOT NULL AND body != '' THEN 1 ELSE 0 END) AS with_body,
             SUM(CASE WHEN content IS NOT NULL AND content != '' THEN 1 ELSE 0 END) AS with_content,
             SUM(CASE WHEN body = content THEN 1 ELSE 0 END) AS matching
           FROM notes`,
        )
        .get();

      assert.ok(summary.total > 0);
      assert.equal(summary.with_body, summary.total);
      assert.equal(summary.with_content, summary.total);
      assert.equal(summary.matching, summary.total);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
