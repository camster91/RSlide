const { test } = require('node:test');
const assert = require('node:assert/strict');
const { workerRuntime, sqlStorage } = require('./worker-runtime.cjs');

function questionFixture(t, settings = {}) {
  const runtime = workerRuntime();
  const room = Object.create(runtime.Room.prototype);
  room.sql = sqlStorage();
  t.after(() => room.sql.db.close());
  room.migrate();
  room.ev = { settings: { ...runtime.settings, moderation: true, profanity: 'off', ...settings }, rooms: [], api: { webhook: null } };
  room.prints = new Map();
  room.dirtyQ = new Set();
  room.scheduleFlush = () => {};
  room.sql.exec("INSERT INTO questions(id,text,pid,ts,status) VALUES(?,?,?,?,?)", 'q1', 'Original question', 'author', 1, 'pending');
  return room;
}

function edit(room, role = 'attendee', text = 'Replacement question') {
  room.handleAudience({ type: 'editQuestion', id: 'q1', text }, 'author', role);
  return room.sql.exec('SELECT * FROM questions WHERE id = ?', 'q1').one();
}

test('approved attendee replacement requires approval and disappears from other attendees', t => {
  const room = questionFixture(t);
  room.handleModeration({ type: 'approve', id: 'q1' });
  const q = edit(room);
  assert.equal(q.text, 'Replacement question');
  assert.equal(q.status, 'pending');
  assert.equal(q.edited, 1);
  assert.equal(room.questionVisible(q, 'attendee', 'other'), false);
  assert.equal(room.questionVisible(q, 'attendee', 'author'), true);
  assert.equal(room.questionVisible(q, 'mod'), true);
  assert.equal(room.dirtyQ.has(q.id), true);
  room.handleModeration({ type: 'approve', id: q.id });
  assert.equal(room.questionVisible(room.sql.exec('SELECT * FROM questions WHERE id = ?', q.id).one(), 'attendee', 'other'), true);
});

for (const role of ['host', 'mod']) test(`${role} can edit their own approved question without reapproval`, t => {
  const room = questionFixture(t, { profanity: 'review', blockedWords: ['replacement'] });
  room.handleModeration({ type: 'approve', id: 'q1' });
  assert.equal(edit(room, role).status, 'live');
});

test('unmoderated approved attendee edit stays live', t => {
  const room = questionFixture(t, { moderation: false });
  room.handleModeration({ type: 'approve', id: 'q1' });
  assert.equal(edit(room).status, 'live');
});

test('profanity review still returns an unmoderated edited question to pending', t => {
  const room = questionFixture(t, { moderation: false, profanity: 'review', blockedWords: ['replacement'] });
  room.handleModeration({ type: 'approve', id: 'q1' });
  assert.equal(edit(room).status, 'pending');
});

test('pending question stays pending when moderation was subsequently disabled', t => {
  const room = questionFixture(t, { moderation: false });
  assert.equal(edit(room).status, 'pending');
});

test('question author check is retained', t => {
  const room = questionFixture(t);
  assert.throws(() => room.handleAudience({ type: 'editQuestion', id: 'q1', text: 'Other text' }, 'other', 'attendee'), /own questions/);
  assert.equal(room.sql.exec('SELECT text FROM questions WHERE id = ?', 'q1').one().text, 'Original question');
});

async function workspaceFixture(t, role = 'editor', plan = 'pro') {
  const runtime = workerRuntime();
  const sql = sqlStorage();
  t.after(() => sql.db.close());
  const ws = new runtime.Ws({ storage: { sql } }, {});
  const id = '1111111111111111';
  await ws.create(id, 'My workspace', 'owner@example.com');
  sql.exec('INSERT INTO members(email,role,added_at) VALUES(?,?,?)', 'member@example.com', role, 1);
  await ws.setPlan(plan);
  const effects = [];
  const env = {
    WORKSPACES: { getByName: () => ws },
    EVENTS: { getByName: code => ({ setPlan: async plan => effects.push({ code, plan }) }) },
  };
  runtime.session = async () => ({ email: 'member@example.com', stub: { setWorkspace: async () => true } });
  const remove = code => {
    const parts = ['api', 'workspaces', id, 'events', code];
    const url = new URL(`https://rslide.example/${parts.join('/')}`);
    return runtime.routes(new Request(url, { method: 'DELETE' }), env, url, parts);
  };
  return { ws, sql, effects, remove };
}

test('absent event is rejected before any unrelated event plan can change', async t => {
  const { remove, effects } = await workspaceFixture(t);
  const response = await remove('VICTIM');
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /isn't in this workspace/);
  assert.deepEqual(effects, []);
});

test('editor can remove a real event exactly once and change only that event', async t => {
  const { ws, remove, effects, sql } = await workspaceFixture(t);
  await ws.addEvent('owner@example.com', { code: 'MINE', title: 'Mine', hostKey: 'host-secret' });
  assert.equal((await remove('MINE')).status, 200);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM events').one().n, 0);
  assert.deepEqual(effects, [{ code: 'MINE', plan: 'free' }]);
  assert.equal((await remove('MINE')).status, 400);
  assert.equal(effects.length, 1);
});

test('viewer cannot remove a listed event or change its plan', async t => {
  const { ws, remove, effects, sql } = await workspaceFixture(t, 'viewer');
  await ws.addEvent('owner@example.com', { code: 'MINE', title: 'Mine', hostKey: 'host-secret' });
  assert.equal((await remove('MINE')).status, 400);
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM events').one().n, 1);
  assert.deepEqual(effects, []);
});

test('removing from a free workspace does not mutate any event plan', async t => {
  const { ws, remove, effects } = await workspaceFixture(t, 'editor', 'free');
  await ws.addEvent('owner@example.com', { code: 'MINE', title: 'Mine', hostKey: 'host-secret' });
  assert.equal((await remove('MINE')).status, 200);
  assert.deepEqual(effects, []);
});

function reportFixture(t) {
  const room = questionFixture(t, { moderation: false });
  room.votesLimit = { take: () => true };
  room.dirtyMe = new Set();
  room.hasJoined = () => true;
  room.handleModeration({ type: 'approve', id: 'q1' });
  room.report = pid => room.handleAudience({ type: 'reportQuestion', id: 'q1' }, pid, 'attendee');
  room.q = () => room.sql.exec('SELECT * FROM questions WHERE id = ?', 'q1').one();
  return room;
}

test('one person can only report a question once, and authors cannot report their own', t => {
  const room = reportFixture(t);
  room.report('p1');
  room.report('p1');
  room.report('author');
  assert.equal(room.q().reports, 1);
  assert.equal(room.q().status, 'live');
});

test('three reports send a question back to review, and approving it settles the reports', t => {
  const room = reportFixture(t);
  for (const pid of ['p1', 'p2', 'p3']) room.report(pid);
  assert.equal(room.q().status, 'pending');
  assert.equal(room.questionVisible(room.q(), 'attendee', 'p4'), false);
  room.handleModeration({ type: 'approve', id: 'q1' });
  for (const pid of ['p4', 'p5', 'p6']) room.report(pid);
  assert.equal(room.q().status, 'live');
  assert.equal(room.q().reports, -1);
});

test('a question the host keeps stays up, but new text can be reported again', t => {
  const room = reportFixture(t);
  room.report('p1');
  room.handleModeration({ type: 'keepQuestion', id: 'q1' });
  room.report('p2');
  assert.equal(room.q().reports, -1);
  assert.equal(edit(room).reports, 0);
  room.report('p3');
  assert.equal(room.q().reports, 1);
});

test('blocking a person takes down their posts and stops new ones until a question is restored', t => {
  const room = reportFixture(t);
  const ask = () => room.requireJoined('author', 'attendee');
  room.sql.exec("INSERT INTO replies(id,qid,text,pid,ts,official) VALUES(?,?,?,?,?,?)", 'r1', 'q1', 'Mine', 'author', 1, 0);
  room.sql.exec("INSERT INTO replies(id,qid,text,pid,ts,official) VALUES(?,?,?,?,?,?)", 'r2', 'q1', 'Theirs', 'p1', 1, 0);
  assert.doesNotThrow(ask);
  room.handleModeration({ type: 'blockAuthor', id: 'q1' });
  assert.equal(room.q().status, 'archived');
  assert.deepEqual(room.sql.exec('SELECT id FROM replies').toArray().map(r => r.id), ['r2']);
  assert.throws(ask, /stopped you from taking part/);
  assert.doesNotThrow(() => room.requireJoined('p1', 'attendee'));
  room.handleModeration({ type: 'archive', id: 'q1' });
  assert.equal(room.q().status, 'live');
  assert.doesNotThrow(ask);
});
