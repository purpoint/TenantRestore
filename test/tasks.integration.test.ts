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
