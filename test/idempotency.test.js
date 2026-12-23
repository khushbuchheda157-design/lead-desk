import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer } from './helpers.js';

async function startWithDb(db, { delayMs = 25 } = {}) {
  const app = createApp({ db, mailer: createMailer(db, { delayMs }) });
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

test('sequential duplicate submissions create one lead and one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Riya',
      email: 'riya@mail.example',
      message: 'Need a website',
      submission_id: 'sub-seq-1',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { ...payload, submission_id: '  sub-seq-1  ' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, { id: first.body.id, duplicate: true });
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('concurrent duplicate submissions create one lead and one email', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const server = await startWithDb(db, { delayMs: 25 });
  try {
    const payload = {
      name: 'Arjun',
      email: 'arjun@mail.example',
      message: 'Mobile enquiry',
      submission_id: 'sub-conc-1',
    };

    const [a, b] = await Promise.all([
      server.request('/api/leads', { method: 'POST', body: payload }),
      server.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(a.body.id, b.body.id);

    const dupRes = a.status === 200 ? a : b;
    assert.equal(dupRes.body.duplicate, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await server.close();
    db.close();
  }
});

test('duplicate submissions across two app instances sharing one database create one lead and one email', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const instanceA = await startWithDb(db, { delayMs: 25 });
  const instanceB = await startWithDb(db, { delayMs: 25 });
  try {
    const payload = {
      name: 'Neha',
      email: 'neha@mail.example',
      message: 'Cross-instance retry',
      submission_id: 'sub-multi-1',
    };

    const [a, b] = await Promise.all([
      instanceA.request('/api/leads', { method: 'POST', body: payload }),
      instanceB.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(a.body.id, b.body.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await instanceA.close();
    await instanceB.close();
    db.close();
  }
});

test('different submission IDs create separate leads and emails', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'a@mail.example', message: 'One', submission_id: 'sub-1' },
    });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'B', email: 'b@mail.example', message: 'Two', submission_id: 'sub-2' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('missing, null, and blank submission IDs do not collide', async () => {
  const t = await startTestServer();
  try {
    const base = { name: 'Guest', email: 'guest@mail.example', message: 'Hi' };
    const r1 = await t.request('/api/leads', { method: 'POST', body: base });
    const r2 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: null } });
    const r3 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: '' } });
    const r4 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: '   ' } });

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r3.status, 201);
    assert.equal(r4.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
    assert.equal(t.db.prepare('SELECT COUNT(submission_id) AS n FROM leads').get().n, 0);
  } finally {
    await t.close();
  }
});

test('migration 005 creates and records the unique submission_id index', () => {
  const db = openDb(':memory:');
  try {
    const ran = migrate(db);
    assert.ok(ran.includes('005_unique_submission_id.sql'));

    const applied = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map((r) => r.name);
    assert.ok(applied.includes('005_unique_submission_id.sql'));

    const index = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'leads' AND name = 'idx_leads_submission_id'")
      .get();
    assert.ok(index, 'Expected idx_leads_submission_id index to exist');
    assert.match(index.sql, /UNIQUE INDEX/i);
    assert.match(index.sql, /WHERE\s+submission_id\s+IS\s+NOT\s+NULL/i);
  } finally {
    db.close();
  }
});
