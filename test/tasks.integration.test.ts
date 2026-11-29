import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { buildApp } from '../src/app';
import { migrate } from '../src/migrate';
import { localIdentities, seedLocalCompanies } from '../src/seed';

interface Task {
  id: string;
  title: string;
  completed: boolean;
  version: number;
}

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error('Set TEST_DATABASE_URL to a PostgreSQL test database.');
}

// Each run owns its schema, including when several runs share the same database.
const schema = 'tasks_test_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString });
const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
const app = buildApp(db);
let schemaCreated = false;

before(async () => {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  await migrate(db);
  await seedLocalCompanies(db);
});

after(async () => {
  try {
    await app.close();
    await db.end();
    if (schemaCreated) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  } finally {
    await admin.end();
  }
});

function headers(company: keyof typeof localIdentities) {
  return { authorization: `Bearer ${localIdentities[company].token}` };
}

async function createTask(company: keyof typeof localIdentities, title: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/tasks',
    headers: headers(company),
    payload: { title },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json<Task>();
}

async function listTasks(company: keyof typeof localIdentities) {
  const response = await app.inject({
    method: 'GET',
    url: '/tasks',
    headers: headers(company),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<Task[]>();
}

test('requires a recognized local identity', async () => {
  const missing = await app.inject({ method: 'GET', url: '/tasks' });
  assert.equal(missing.statusCode, 401);

  const unknown = await app.inject({
    method: 'GET',
    url: '/tasks',
    headers: { authorization: 'Bearer unknown' },
  });
  assert.equal(unknown.statusCode, 401);
});

test('starts tasks at version 1 and lists only the authenticated company’s tasks', async () => {
  const acme = await createTask('acme', 'Acme planning');
  const globex = await createTask('globex', 'Globex planning');
  assert.deepEqual(acme, { id: acme.id, title: 'Acme planning', completed: false, version: 1 });
  assert.deepEqual(await listTasks('acme'), [acme]);
  assert.deepEqual(await listTasks('globex'), [globex]);
});

test('Acme can edit its own task and the persisted version increments', async () => {
  const original = await createTask('acme', 'Review the backlog');
  const response = await app.inject({
    method: 'PATCH',
    url: `/tasks/${original.id}`,
    headers: headers('acme'),
    payload: { title: 'Review the sprint backlog', completed: true },
  });

  const expected = {
    ...original,
    title: 'Review the sprint backlog',
    completed: true,
    version: original.version + 1,
  };
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), expected);
  assert.deepEqual((await listTasks('acme')).find(({ id }) => id === original.id), expected);
});

test('Acme gets 404 when editing a Globex task and the task remains unchanged', async () => {
  const original = await createTask('globex', 'Draft the Globex budget');
  const response = await app.inject({
    method: 'PATCH',
    url: `/tasks/${original.id}`,
    headers: headers('acme'),
    payload: { title: 'Revised budget', completed: true },
  });

  assert.equal(response.statusCode, 404, response.body);
  assert.deepEqual(response.json(), { error: 'Task not found' });
  assert.deepEqual((await listTasks('globex')).find(({ id }) => id === original.id), original);
});

test('simultaneous edits each increment the version and preserve both changes', async () => {
  const original = await createTask('acme', 'Arrange team meeting');
  const changes = [{ title: 'Arrange Monday team meeting' }, { completed: true }];
  const responses = await Promise.all(changes.map((payload) => app.inject({
    method: 'PATCH',
    url: `/tasks/${original.id}`,
    headers: headers('acme'),
    payload,
  })));

  for (const response of responses) {
    assert.equal(response.statusCode, 200, response.body);
  }
  const versions = responses.map((response) => response.json<Task>().version).sort((a, b) => a - b);
  assert.deepEqual(versions, [2, 3]);
  assert.deepEqual((await listTasks('acme')).find(({ id }) => id === original.id), {
    ...original,
    title: 'Arrange Monday team meeting',
    completed: true,
    version: 3,
  });
});

// --- Milestone 2: CSV import tests ---

interface ImportResult {
  batch_id: string;
  snapshots: Array<{
    task_id: string;
    previous_title: string;
    previous_completed: boolean;
    previous_version: number;
    imported_version: number;
  }>;
}

async function importCsv(company: keyof typeof localIdentities, csv: string) {
  return app.inject({
    method: 'POST',
    url: '/imports',
    headers: { ...headers(company), 'content-type': 'text/csv' },
    payload: csv,
  });
}

test('CSV import updates tasks and records pre-import snapshots', async () => {
  const task1 = await createTask('acme', 'Ship v2');
  const task2 = await createTask('acme', 'Write docs');

  const csv = [
    'task_id,title,completed',
    `${task1.id},Ship v2 final,true`,
    `${task2.id},Write full docs,false`,
  ].join('\n');

  const response = await importCsv('acme', csv);
  assert.equal(response.statusCode, 201, response.body);

  const result = response.json<ImportResult>();
  assert.equal(result.snapshots.length, 2);

  const snap1 = result.snapshots.find((s) => s.task_id === task1.id)!;
  assert.equal(snap1.previous_title, 'Ship v2');
  assert.equal(snap1.previous_completed, false);
  assert.equal(snap1.previous_version, 1);
  assert.equal(snap1.imported_version, 2);

  const snap2 = result.snapshots.find((s) => s.task_id === task2.id)!;
  assert.equal(snap2.previous_title, 'Write docs');
  assert.equal(snap2.previous_completed, false);
  assert.equal(snap2.previous_version, 1);
  assert.equal(snap2.imported_version, 2);

  const tasks = await listTasks('acme');
  const updated1 = tasks.find(({ id }) => id === task1.id)!;
  assert.equal(updated1.title, 'Ship v2 final');
  assert.equal(updated1.completed, true);
  assert.equal(updated1.version, 2);

  const updated2 = tasks.find(({ id }) => id === task2.id)!;
  assert.equal(updated2.title, 'Write full docs');
  assert.equal(updated2.completed, false);
  assert.equal(updated2.version, 2);
});

test('CSV import leaves other companies\' tasks untouched', async () => {
  const globexTask = await createTask('globex', 'Globex quarterly');
  const acmeTask = await createTask('acme', 'Acme quarterly');

  const csv = [
    'task_id,title',
    `${acmeTask.id},Acme quarterly updated`,
  ].join('\n');

  const response = await importCsv('acme', csv);
  assert.equal(response.statusCode, 201, response.body);

  const globexTasks = await listTasks('globex');
  const unchanged = globexTasks.find(({ id }) => id === globexTask.id)!;
  assert.equal(unchanged.title, 'Globex quarterly');
  assert.equal(unchanged.version, 1);
});

test('CSV import returns 404 when a task belongs to another company', async () => {
  const globexTask = await createTask('globex', 'Secret project');
  const csv = `task_id,title\n${globexTask.id},Stolen`;

  const response = await importCsv('acme', csv);
  assert.equal(response.statusCode, 404, response.body);
  assert.match(response.json<{ error: string }>().error, /not found/);

  const globexTasks = await listTasks('globex');
  const unchanged = globexTasks.find(({ id }) => id === globexTask.id)!;
  assert.equal(unchanged.title, 'Secret project');
  assert.equal(unchanged.version, 1);
});

test('CSV import snapshots reflect a previously edited task', async () => {
  const task = await createTask('acme', 'Original title');

  await app.inject({
    method: 'PATCH',
    url: `/tasks/${task.id}`,
    headers: headers('acme'),
    payload: { title: 'Edited title', completed: true },
  });

  const csv = `task_id,title\n${task.id},Imported title`;
  const response = await importCsv('acme', csv);
  assert.equal(response.statusCode, 201, response.body);

  const result = response.json<ImportResult>();
  const snap = result.snapshots[0];
  assert.equal(snap.previous_title, 'Edited title');
  assert.equal(snap.previous_completed, true);
  assert.equal(snap.previous_version, 2);
  assert.equal(snap.imported_version, 3);
});

test('CSV import preserves commas, escaped quotes, and line breaks in quoted titles', async () => {
  const task = await createTask('acme', 'Before quoted import');
  const title = 'Draft, review "plan"\r\nthen ship';
  const csv = `task_id,title,completed\r\n${task.id},"Draft, review ""plan""\r\nthen ship",true\r\n`;

  const response = await importCsv('acme', csv);

  assert.equal(response.statusCode, 201, response.body);
  assert.deepEqual((await listTasks('acme')).find(({ id }) => id === task.id), {
    ...task, title, completed: true, version: 2,
  });
});

test('CSV import rejects duplicate task IDs regardless of letter case', async () => {
  const task = await createTask('acme', 'Before duplicate import');
  const csv = `task_id,title\n${task.id},First change\n${task.id.toUpperCase()},Second change`;

  const response = await importCsv('acme', csv);

  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json<{ error: string }>().error, /Row 2: duplicate task_id/);
  assert.deepEqual((await listTasks('acme')).find(({ id }) => id === task.id), task);
});

test('CSV import rejects invalid titles without applying earlier rows', async () => {
  const first = await createTask('acme', 'Before valid row');
  const second = await createTask('acme', 'Before invalid row');

  for (const invalidTitle of ['x'.repeat(201), '"   "', 'With\0NUL']) {
    const csv = `task_id,title\n${first.id},Valid change\n${second.id},${invalidTitle}`;
    const response = await importCsv('acme', csv);

    assert.equal(response.statusCode, 400, response.body);
    assert.match(response.json<{ error: string }>().error, /Row 2: title must/);
    const tasks = await listTasks('acme');
    assert.deepEqual(tasks.find(({ id }) => id === first.id), first);
    assert.deepEqual(tasks.find(({ id }) => id === second.id), second);
  }
});
