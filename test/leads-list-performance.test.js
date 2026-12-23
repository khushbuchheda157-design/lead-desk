import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function instrumentQueryCounter(db) {
  let counting = false;
  let count = 0;
  const origPrepare = db.prepare.bind(db);

  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    for (const method of ['get', 'all', 'run']) {
      const orig = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        if (counting) count += 1;
        return orig(...args);
      };
    }
    return stmt;
  };

  return {
    start() {
      count = 0;
      counting = true;
    },
    stop() {
      counting = false;
      return count;
    },
    restore() {
      db.prepare = origPrepare;
    },
  };
}

function seedLeads(db, total = 200) {
  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const baseTime = Date.parse('2026-06-15T12:00:00.000Z');

  for (let i = 0; i < total; i++) {
    const team = i % 3 === 0 ? 'accounts' : 'sales';
    const ownerId = i % 4 === 0 ? null : team === 'sales' ? 2 : 3;
    const createdAt = new Date(baseTime - i * 60_000).toISOString();
    const { lastInsertRowid } = insertLead.run(
      `Lead ${i}`,
      `lead${i}@mail.example`,
      `980000${String(i).padStart(4, '0')}`,
      `Message ${i}`,
      team,
      ownerId,
      createdAt,
    );
    const noteCount = i % 3;
    for (let n = 0; n < noteCount; n++) {
      insertNote.run(lastInsertRowid, team === 'sales' ? 2 : 3, `Note ${n}`, `Note ${n}`, createdAt);
    }
  }
}

test('GET /api/leads executes a constant number of SQL queries with 200+ leads', async () => {
  const t = await startTestServer();
  const counter = instrumentQueryCounter(t.db);
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
    seedLeads(t.db, 200);

    counter.start();
    const res = await t.request('/api/leads', { userId: 1 });
    const executedQueries = counter.stop();

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 200);
    // 1 query for requireUser + 1 query for GET /api/leads (constant, not O(N)).
    assert.ok(
      executedQueries <= 2,
      `Expected <= 2 executed SQL queries for 200 leads, got ${executedQueries}`,
    );
  } finally {
    counter.restore();
    await t.close();
  }
});

test('GET /api/leads returns exact fields, sorting, owner names, and note counts', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, phone, message, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const oldest = insertLead.run(
      'Oldest',
      'oldest@mail.example',
      '9800000001',
      'First enquiry',
      'sales',
      null,
      'sub-1',
      '2026-06-14T10:00:00.000Z',
    );
    const middle = insertLead.run(
      'Middle',
      'middle@mail.example',
      null,
      'Second enquiry',
      'sales',
      2,
      'sub-2',
      '2026-06-15T10:00:00.000Z',
    );
    const newest = insertLead.run(
      'Newest',
      'newest@mail.example',
      '9800000003',
      'Third enquiry',
      'accounts',
      1,
      null,
      '2026-06-16T10:00:00.000Z',
    );

    insertNote.run(middle.lastInsertRowid, 2, 'Call 1', 'Call 1', '2026-06-15T11:00:00.000Z');
    insertNote.run(middle.lastInsertRowid, 2, 'Call 2', 'Call 2', '2026-06-15T12:00:00.000Z');
    insertNote.run(oldest.lastInsertRowid, 2, 'Call 0', 'Call 0', '2026-06-14T11:00:00.000Z');

    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [
      {
        id: Number(newest.lastInsertRowid),
        name: 'Newest',
        email: 'newest@mail.example',
        phone: '9800000003',
        message: 'Third enquiry',
        source: 'website',
        team: 'accounts',
        owner_id: 1,
        submission_id: null,
        created_at: '2026-06-16T10:00:00.000Z',
        owner_name: 'User 1',
        notes_count: 0,
      },
      {
        id: Number(middle.lastInsertRowid),
        name: 'Middle',
        email: 'middle@mail.example',
        phone: null,
        message: 'Second enquiry',
        source: 'website',
        team: 'sales',
        owner_id: 2,
        submission_id: 'sub-2',
        created_at: '2026-06-15T10:00:00.000Z',
        owner_name: 'User 2',
        notes_count: 2,
      },
      {
        id: Number(oldest.lastInsertRowid),
        name: 'Oldest',
        email: 'oldest@mail.example',
        phone: '9800000001',
        message: 'First enquiry',
        source: 'website',
        team: 'sales',
        owner_id: null,
        submission_id: 'sub-1',
        created_at: '2026-06-14T10:00:00.000Z',
        owner_name: null,
        notes_count: 1,
      },
    ]);
  } finally {
    await t.close();
  }
});

test('GET /api/leads preserves existing member access restrictions', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'member', team: 'sales' });
    addUser(t.db, { id: 2, role: 'member', team: 'sales' });
    addUser(t.db, { id: 3, role: 'member', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare(
      'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );

    const mine = insertLead.run('Mine', 'mine@mail.example', 'Hi', 'sales', 1, '2026-06-15T12:00:00.000Z');
    insertLead.run('Unassigned Sales', 'un@mail.example', 'Hi', 'sales', null, '2026-06-15T11:00:00.000Z');
    insertLead.run('Teammate Sales', 'other@mail.example', 'Hi', 'sales', 2, '2026-06-15T10:00:00.000Z');
    insertLead.run('Accounts Unassigned', 'acc@mail.example', 'Hi', 'accounts', null, '2026-06-15T09:00:00.000Z');
    insertNote.run(mine.lastInsertRowid, 1, 'Follow up', 'Follow up', '2026-06-15T13:00:00.000Z');

    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((l) => ({ name: l.name, owner_name: l.owner_name, notes_count: l.notes_count })),
      [
        { name: 'Mine', owner_name: 'User 1', notes_count: 1 },
        { name: 'Unassigned Sales', owner_name: null, notes_count: 0 },
      ],
    );
  } finally {
    await t.close();
  }
});
