import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function seedAccessFixture(db) {
  // 1 = admin (sales)
  // 2 = manager (sales)
  // 3 = manager (accounts)
  // 4 = member (sales)
  // 5 = member (sales)
  // 6 = member (accounts)
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'sales' });
  addUser(db, { id: 6, role: 'member', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );

  return {
    salesMine: Number(insertLead.run('Sales Own (4)', 's4@mail.example', 'Hi', 'sales', 4, '2026-06-15T12:00:00.000Z').lastInsertRowid),
    salesOther: Number(insertLead.run('Sales Teammate (5)', 's5@mail.example', 'Hi', 'sales', 5, '2026-06-15T11:00:00.000Z').lastInsertRowid),
    salesUnassigned: Number(insertLead.run('Sales Unassigned', 'su@mail.example', 'Hi', 'sales', null, '2026-06-15T10:00:00.000Z').lastInsertRowid),
    accountsAssigned: Number(insertLead.run('Accounts Assigned (6)', 'a6@mail.example', 'Hi', 'accounts', 6, '2026-06-15T09:00:00.000Z').lastInsertRowid),
    accountsUnassigned: Number(insertLead.run('Accounts Unassigned', 'au@mail.example', 'Hi', 'accounts', null, '2026-06-15T08:00:00.000Z').lastInsertRowid),
  };
}

test('sales manager sees only sales leads and accounts manager sees only accounts leads', async () => {
  const t = await startTestServer();
  try {
    seedAccessFixture(t.db);

    const salesRes = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesRes.status, 200);
    assert.deepEqual(
      salesRes.body.map((l) => l.name),
      ['Sales Own (4)', 'Sales Teammate (5)', 'Sales Unassigned'],
    );

    const accountsRes = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsRes.status, 200);
    assert.deepEqual(
      accountsRes.body.map((l) => l.name),
      ['Accounts Assigned (6)', 'Accounts Unassigned'],
    );
  } finally {
    await t.close();
  }
});

test('admin retains access to all leads across teams for list, detail, and notes', async () => {
  const t = await startTestServer();
  try {
    const ids = seedAccessFixture(t.db);

    const listRes = await t.request('/api/leads', { userId: 1 });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.length, 5);

    for (const id of [ids.salesMine, ids.accountsAssigned]) {
      const detailRes = await t.request(`/api/leads/${id}`, { userId: 1 });
      assert.equal(detailRes.status, 200);

      const noteRes = await t.request(`/api/leads/${id}/notes`, {
        method: 'POST',
        userId: 1,
        body: { text: 'Admin note' },
      });
      assert.equal(noteRes.status, 201);
    }
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 2);
  } finally {
    await t.close();
  }
});

test('managers cannot read or add notes to leads from another team', async () => {
  const t = await startTestServer();
  try {
    const ids = seedAccessFixture(t.db);

    // Sales manager -> Accounts lead
    const detail = await t.request(`/api/leads/${ids.accountsAssigned}`, { userId: 2 });
    assert.equal(detail.status, 404);
    assert.deepEqual(detail.body, { error: 'Lead not found' });

    const note = await t.request(`/api/leads/${ids.accountsAssigned}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Unauthorized cross-team note' },
    });
    assert.equal(note.status, 404);
    assert.deepEqual(note.body, { error: 'Lead not found' });

    // Accounts manager -> Sales lead
    const revDetail = await t.request(`/api/leads/${ids.salesMine}`, { userId: 3 });
    assert.equal(revDetail.status, 404);
    assert.deepEqual(revDetail.body, { error: 'Lead not found' });

    const revNote = await t.request(`/api/leads/${ids.salesMine}/notes`, {
      method: 'POST',
      userId: 3,
      body: { text: 'Unauthorized cross-team note' },
    });
    assert.equal(revNote.status, 404);
    assert.deepEqual(revNote.body, { error: 'Lead not found' });

    // Verify no unauthorized notes were inserted.
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  } finally {
    await t.close();
  }
});

test('members cannot access another member assigned lead or another team lead', async () => {
  const t = await startTestServer();
  try {
    const ids = seedAccessFixture(t.db);

    for (const forbiddenId of [ids.salesOther, ids.accountsAssigned, ids.accountsUnassigned]) {
      const detail = await t.request(`/api/leads/${forbiddenId}`, { userId: 4 });
      assert.equal(detail.status, 404);
      assert.deepEqual(detail.body, { error: 'Lead not found' });

      const note = await t.request(`/api/leads/${forbiddenId}/notes`, {
        method: 'POST',
        userId: 4,
        body: { text: 'Should not be saved' },
      });
      assert.equal(note.status, 404);
      assert.deepEqual(note.body, { error: 'Lead not found' });
    }

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  } finally {
    await t.close();
  }
});

test('authorized manager and member single-lead access continues working', async () => {
  const t = await startTestServer();
  try {
    const ids = seedAccessFixture(t.db);

    // Sales manager can read & note a teammate's Sales lead.
    assert.equal((await t.request(`/api/leads/${ids.salesOther}`, { userId: 2 })).status, 200);
    assert.equal(
      (await t.request(`/api/leads/${ids.salesOther}/notes`, {
        method: 'POST',
        userId: 2,
        body: { text: 'Manager follow-up' },
      })).status,
      201,
    );

    // Sales member can read & note their own and unassigned Sales leads.
    for (const allowedId of [ids.salesMine, ids.salesUnassigned]) {
      assert.equal((await t.request(`/api/leads/${allowedId}`, { userId: 4 })).status, 200);
      assert.equal(
        (await t.request(`/api/leads/${allowedId}/notes`, {
          method: 'POST',
          userId: 4,
          body: { text: 'Member follow-up' },
        })).status,
        201,
      );
    }

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 3);
  } finally {
    await t.close();
  }
});

test('missing or invalid x-user-id returns 401 on protected lead endpoints', async () => {
  const t = await startTestServer();
  try {
    const ids = seedAccessFixture(t.db);

    for (const badUserId of [undefined, 0, 'abc', 999]) {
      assert.equal((await t.request('/api/leads', { userId: badUserId })).status, 401);
      assert.equal((await t.request(`/api/leads/${ids.salesMine}`, { userId: badUserId })).status, 401);
      assert.equal(
        (await t.request(`/api/leads/${ids.salesMine}/notes`, {
          method: 'POST',
          userId: badUserId,
          body: { text: 'No auth' },
        })).status,
        401,
      );
    }

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  } finally {
    await t.close();
  }
});
