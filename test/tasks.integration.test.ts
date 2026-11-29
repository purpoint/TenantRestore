import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { buildApp } from '../src/app';
import { migrate } from '../src/migrate';
import { localIdentities, seedLocalCompanies } from '../src/seed';
import { runRestoreWorker } from '../src/worker';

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

// --- Milestone 3: restore preview tests ---

interface PreviewResult {
  batch_id: string;
  tasks: Array<{
    task_id: string;
    previous_title: string;
    previous_completed: boolean;
    previous_version: number;
    imported_version: number;
    current_version: number;
    status: 'eligible' | 'conflict';
  }>;
}

test('restore preview shows eligible task when version unchanged after import', async () => {
  const task = await createTask('acme', 'Preview eligible');
  const csv = `task_id,title\n${task.id},Imported preview`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const response = await app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: headers('acme'),
  });
  assert.equal(response.statusCode, 200, response.body);

  const preview = response.json<PreviewResult>();
  assert.equal(preview.batch_id, batchId);
  assert.equal(preview.tasks.length, 1);
  const entry = preview.tasks[0];
  assert.equal(entry.task_id, task.id);
  assert.equal(entry.previous_title, 'Preview eligible');
  assert.equal(entry.previous_completed, false);
  assert.equal(entry.previous_version, 1);
  assert.equal(entry.imported_version, 2);
  assert.equal(entry.current_version, 2);
  assert.equal(entry.status, 'eligible');
});

test('restore preview flags conflict when task was edited after import', async () => {
  const task = await createTask('acme', 'Preview conflict');
  const csv = `task_id,title\n${task.id},Imported conflict`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  await app.inject({
    method: 'PATCH',
    url: `/tasks/${task.id}`,
    headers: headers('acme'),
    payload: { title: 'Post-import edit' },
  });

  const response = await app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: headers('acme'),
  });
  const preview = response.json<PreviewResult>();
  const entry = preview.tasks[0];
  assert.equal(entry.imported_version, 2);
  assert.equal(entry.current_version, 3);
  assert.equal(entry.status, 'conflict');
});

test('restore preview returns 404 for another company\'s batch', async () => {
  const task = await createTask('globex', 'Globex preview');
  const csv = `task_id,title\n${task.id},Imported globex`;
  const importRes = await importCsv('globex', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const response = await app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: headers('acme'),
  });
  assert.equal(response.statusCode, 404, response.body);
});

test('restore preview deduplicates snapshots using earliest pre-import values', async () => {
  const task = await createTask('acme', 'First value');

  const csv1 = `task_id,title\n${task.id},Second value`;
  const importRes1 = await importCsv('acme', csv1);
  const batchId = importRes1.json<ImportResult>().batch_id;

  const csv2 = `task_id,title\n${task.id},Third value`;
  const importRes2 = await importCsv('acme', csv2);

  // Insert a second snapshot into the FIRST batch to simulate an older batch
  // that touched the same task twice (e.g. a re-import into the same batch).
  const snap2 = importRes2.json<ImportResult>().snapshots[0];
  await db.query(
    `INSERT INTO task_snapshots (batch_id, task_id, previous_title, previous_completed, previous_version, imported_version)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [batchId, task.id, snap2.previous_title, snap2.previous_completed, snap2.previous_version, snap2.imported_version],
  );

  const response = await app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: headers('acme'),
  });
  const preview = response.json<PreviewResult>();
  assert.equal(preview.tasks.length, 1);
  assert.equal(preview.tasks[0].previous_title, 'First value');
  assert.equal(preview.tasks[0].previous_version, 1);
  assert.equal(preview.tasks[0].imported_version, snap2.imported_version);
});

test('restore preview does not modify task values or versions', async () => {
  const task = await createTask('acme', 'Immutable preview');
  const csv = `task_id,title\n${task.id},Imported immutable`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const before = (await listTasks('acme')).find(({ id }) => id === task.id)!;

  await app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: headers('acme'),
  });

  const after = (await listTasks('acme')).find(({ id }) => id === task.id)!;
  assert.deepEqual(after, before);
});

// --- Milestone 4: restore tests ---

interface RestoreResult {
  batch_id: string;
  outcomes: Array<{
    task_id: string;
    status: 'restored' | 'conflict';
    restored_version?: number;
  }>;
}

async function restoreTasks(company: keyof typeof localIdentities, batchId: string, taskIds: string[]) {
  return app.inject({
    method: 'POST',
    url: `/imports/${batchId}/restore`,
    headers: headers(company),
    payload: { task_ids: taskIds },
  });
}

test('restore reverts a task to pre-import values and increments version', async () => {
  const task = await createTask('acme', 'Original restore');
  const csv = `task_id,title,completed\n${task.id},Imported restore,true`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const response = await restoreTasks('acme', batchId, [task.id]);
  assert.equal(response.statusCode, 200, response.body);

  const result = response.json<RestoreResult>();
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].task_id, task.id);
  assert.equal(result.outcomes[0].status, 'restored');
  assert.equal(result.outcomes[0].restored_version, 3);

  const restored = (await listTasks('acme')).find(({ id }) => id === task.id)!;
  assert.equal(restored.title, 'Original restore');
  assert.equal(restored.completed, false);
  assert.equal(restored.version, 3);
});

test('restore accepts uppercase UUIDs and deduplicates case variants', async () => {
  const task = await createTask('acme', 'Before uppercase restore');
  const imported = await importCsv('acme', `task_id,title\n${task.id},Imported`);
  assert.equal(imported.statusCode, 201, imported.body);
  const batchId = imported.json<ImportResult>().batch_id;

  const response = await restoreTasks('acme', batchId, [task.id.toUpperCase(), task.id]);

  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json<RestoreResult>().outcomes, [
    { task_id: task.id, status: 'restored', restored_version: 3 },
  ]);
  const { rows } = await db.query('SELECT status FROM restore_outcomes WHERE batch_id = $1', [batchId]);
  assert.deepEqual(rows, [{ status: 'restored' }]);
});

test('overlapping imports and restores lock tasks in a consistent order', async (t) => {
  // Hold the first row lock long enough for the other request to reach its first update.
  await db.query(`
    CREATE FUNCTION delay_task_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_sleep(0.25);
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER delay_task_update BEFORE UPDATE ON tasks
    FOR EACH ROW WHEN (NEW.version >= 3) EXECUTE FUNCTION delay_task_update();
  `);
  t.after(async () => {
    await db.query('DROP TRIGGER delay_task_update ON tasks; DROP FUNCTION delay_task_update()');
  });

  await t.test('two restores with reversed approval order both complete', async () => {
    const first = await createTask('acme', 'First overlapping restore');
    const second = await createTask('acme', 'Second overlapping restore');
    const ids = [first.id, second.id].sort();
    const reversedIds = [...ids].reverse();
    const imported = await importCsv('acme', `task_id,title\n${ids[0]},Imported first\n${ids[1]},Imported second`);
    assert.equal(imported.statusCode, 201, imported.body);
    const batchId = imported.json<ImportResult>().batch_id;

    const [forward, reverse] = await Promise.all([
      restoreTasks('acme', batchId, ids),
      restoreTasks('acme', batchId, reversedIds),
    ]);

    assert.equal(forward.statusCode, 200, forward.body);
    assert.equal(reverse.statusCode, 200, reverse.body);
    const forwardOutcomes = forward.json<RestoreResult>().outcomes;
    const reverseOutcomes = reverse.json<RestoreResult>().outcomes;
    assert.deepEqual(forwardOutcomes.map(({ task_id }) => task_id), ids);
    assert.deepEqual(reverseOutcomes.map(({ task_id }) => task_id), reversedIds);
    assert.deepEqual([...forwardOutcomes, ...reverseOutcomes].map(({ status }) => status).sort(),
      ['conflict', 'conflict', 'restored', 'restored']);
    const tasks = await listTasks('acme');
    for (const task of [first, second]) {
      assert.deepEqual(tasks.find(({ id }) => id === task.id), { ...task, version: 3 });
    }
  });

  await t.test('a restore and a reversed import both complete', async () => {
    const first = await createTask('acme', 'First overlapping import');
    const second = await createTask('acme', 'Second overlapping import');
    const ids = [first.id, second.id].sort();
    const imported = await importCsv('acme', `task_id,title\n${ids[0]},First import\n${ids[1]},First import`);
    assert.equal(imported.statusCode, 201, imported.body);
    const batchId = imported.json<ImportResult>().batch_id;

    const [restored, reimported] = await Promise.all([
      restoreTasks('acme', batchId, ids),
      importCsv('acme', `task_id,title\n${ids[1]},Second import\n${ids[0]},Second import`),
    ]);

    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(reimported.statusCode, 201, reimported.body);
    const outcomes = restored.json<RestoreResult>().outcomes;
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[0].status, outcomes[1].status);
    const snapshots = reimported.json<ImportResult>().snapshots;
    assert.deepEqual(snapshots.map(({ task_id }) => task_id), [...ids].reverse());
    const expectedVersion = outcomes[0].status === 'restored' ? 4 : 3;
    const tasks = await listTasks('acme');
    for (const task of [first, second]) {
      assert.deepEqual(tasks.find(({ id }) => id === task.id), {
        ...task, title: 'Second import', version: expectedVersion,
      });
    }
  });
});

test('restore records conflict when task was edited after import', async () => {
  const task = await createTask('acme', 'Pre-edit restore');
  const csv = `task_id,title\n${task.id},Imported edit`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  await app.inject({
    method: 'PATCH',
    url: `/tasks/${task.id}`,
    headers: headers('acme'),
    payload: { title: 'Post-import manual edit' },
  });

  const response = await restoreTasks('acme', batchId, [task.id]);
  assert.equal(response.statusCode, 200, response.body);

  const result = response.json<RestoreResult>();
  assert.equal(result.outcomes[0].status, 'conflict');
  assert.equal(result.outcomes[0].restored_version, undefined);

  const unchanged = (await listTasks('acme')).find(({ id }) => id === task.id)!;
  assert.equal(unchanged.title, 'Post-import manual edit');
  assert.equal(unchanged.version, 3);
});

test('restore handles mixed restored and conflicted tasks in one batch', async () => {
  const eligible = await createTask('acme', 'Will restore');
  const conflicted = await createTask('acme', 'Will conflict');
  const csv = `task_id,title\n${eligible.id},Imported eligible\n${conflicted.id},Imported conflicted`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  await app.inject({
    method: 'PATCH',
    url: `/tasks/${conflicted.id}`,
    headers: headers('acme'),
    payload: { title: 'Edited after import' },
  });

  const response = await restoreTasks('acme', batchId, [eligible.id, conflicted.id]);
  const result = response.json<RestoreResult>();

  const restoredOutcome = result.outcomes.find((o) => o.task_id === eligible.id)!;
  assert.equal(restoredOutcome.status, 'restored');
  assert.equal(restoredOutcome.restored_version, 3);

  const conflictOutcome = result.outcomes.find((o) => o.task_id === conflicted.id)!;
  assert.equal(conflictOutcome.status, 'conflict');

  const tasks = await listTasks('acme');
  assert.equal(tasks.find(({ id }) => id === eligible.id)!.title, 'Will restore');
  assert.equal(tasks.find(({ id }) => id === conflicted.id)!.title, 'Edited after import');
});

test('restore returns 404 for another company\'s batch', async () => {
  const task = await createTask('globex', 'Globex restore');
  const csv = `task_id,title\n${task.id},Imported globex`;
  const importRes = await importCsv('globex', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const response = await restoreTasks('acme', batchId, [task.id]);
  assert.equal(response.statusCode, 404, response.body);
});

test('repeated restore cannot restore a task twice', async () => {
  const task = await createTask('acme', 'Restore once');
  const csv = `task_id,title\n${task.id},Imported once`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const first = await restoreTasks('acme', batchId, [task.id]);
  assert.equal(first.json<RestoreResult>().outcomes[0].status, 'restored');

  const second = await restoreTasks('acme', batchId, [task.id]);
  assert.equal(second.json<RestoreResult>().outcomes[0].status, 'conflict');

  const task2 = (await listTasks('acme')).find(({ id }) => id === task.id)!;
  assert.equal(task2.title, 'Restore once');
  assert.equal(task2.version, 3);
});

test('restore outcomes are persisted in the database', async () => {
  const task = await createTask('acme', 'Persist outcome');
  const csv = `task_id,title\n${task.id},Imported persist`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  await restoreTasks('acme', batchId, [task.id]);

  const { rows } = await db.query<{ task_id: string; status: string; restored_version: number }>(
    'SELECT task_id, status, restored_version FROM restore_outcomes WHERE batch_id = $1',
    [batchId],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_id, task.id);
  assert.equal(rows[0].status, 'restored');
  assert.equal(rows[0].restored_version, 3);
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

// --- Milestone 5: restore worker tests ---

interface JobResult {
  job_id: string;
  batch_id: string;
  status: string;
  items: number;
}

interface JobStatus {
  job_id: string;
  status: string;
  items: Array<{ task_id: string; status: string; restored_version: number | null }>;
}

async function createJob(company: keyof typeof localIdentities, batchId: string, taskIds: string[]) {
  return app.inject({
    method: 'POST',
    url: `/imports/${batchId}/restore-jobs`,
    headers: headers(company),
    payload: { task_ids: taskIds },
  });
}

async function getJobStatus(company: keyof typeof localIdentities, batchId: string, jobId: string) {
  return app.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-jobs/${jobId}`,
    headers: headers(company),
  });
}

test('worker resumes an interrupted job without restoring already-processed tasks twice', async () => {
  const task1 = await createTask('acme', 'Worker resume A');
  const task2 = await createTask('acme', 'Worker resume B');
  const csv = `task_id,title\n${task1.id},Imported A\n${task2.id},Imported B`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const jobRes = await createJob('acme', batchId, [task1.id, task2.id]);
  assert.equal(jobRes.statusCode, 201, jobRes.body);
  const { job_id: jobId } = jobRes.json<JobResult>();

  // Process only one item then stop.
  const first = await runRestoreWorker(db, jobId, 1);
  assert.equal(first, 1);

  // Job should still be running.
  const mid = await getJobStatus('acme', batchId, jobId);
  assert.equal(mid.json<JobStatus>().status, 'running');

  // Resume and finish the rest.
  const second = await runRestoreWorker(db, jobId);
  assert.equal(second, 1);

  const done = await getJobStatus('acme', batchId, jobId);
  const status = done.json<JobStatus>();
  assert.equal(status.status, 'completed');
  assert.equal(status.items.filter((i) => i.status === 'restored').length, 2);

  // Versions incremented exactly once each.
  const tasks = await listTasks('acme');
  assert.equal(tasks.find(({ id }) => id === task1.id)!.version, 3);
  assert.equal(tasks.find(({ id }) => id === task2.id)!.version, 3);
});

test('competing workers do not process the same item twice', async () => {
  const task1 = await createTask('acme', 'Compete A');
  const task2 = await createTask('acme', 'Compete B');
  const csv = `task_id,title\n${task1.id},Imported compete A\n${task2.id},Imported compete B`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const jobRes = await createJob('acme', batchId, [task1.id, task2.id]);
  const { job_id: jobId } = jobRes.json<JobResult>();

  // Two workers each grab one item.
  const [countA, countB] = await Promise.all([
    runRestoreWorker(db, jobId),
    runRestoreWorker(db, jobId),
  ]);
  assert.equal(countA + countB, 2);

  const done = await getJobStatus('acme', batchId, jobId);
  const status = done.json<JobStatus>();
  assert.equal(status.status, 'completed');
  assert.equal(status.items.filter((i) => i.status === 'restored').length, 2);

  const tasks = await listTasks('acme');
  assert.equal(tasks.find(({ id }) => id === task1.id)!.version, 3);
  assert.equal(tasks.find(({ id }) => id === task2.id)!.version, 3);
});

test('workers wait while the last pending item is locked', async (t) => {
  for (const action of ['rollback', 'commit'] as const) {
    await t.test(`the competing worker handles lock-holder ${action}`, async () => {
      const task = await createTask('acme', 'Before locked restore');
      const imported = await importCsv('acme', `task_id,title\n${task.id},Imported`);
      assert.equal(imported.statusCode, 201, imported.body);
      const batchId = imported.json<ImportResult>().batch_id;
      const queued = await createJob('acme', batchId, [task.id]);
      assert.equal(queued.statusCode, 201, queued.body);
      const jobId = queued.json<JobResult>().job_id;

      const applicationName = `${schema}_${action}`;
      const workerDb = new Pool({
        connectionString,
        application_name: applicationName,
        options: `-c search_path=${schema}`,
        max: 1,
      });
      const lockHolder = await db.connect();
      let worker: Promise<number> | undefined;
      let transactionOpen = false;
      try {
        await lockHolder.query('BEGIN');
        transactionOpen = true;
        await lockHolder.query('SELECT id FROM restore_job_items WHERE job_id = $1 FOR UPDATE', [jobId]);

        let exited = false;
        worker = runRestoreWorker(workerDb, jobId).finally(() => { exited = true; });
        void worker.catch(() => {});
        let checkedPending = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          const { rowCount } = await admin.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE application_name = $1 AND state = 'idle' AND query LIKE '%restore_job_items%'`,
            [applicationName],
          );
          if (rowCount) {
            checkedPending = true;
            break;
          }
          await delay(10);
        }
        assert.ok(checkedPending, 'worker reached the pending-item check while the lock was held');
        assert.equal(exited, false, 'worker stayed active while the item was locked');

        if (action === 'commit') {
          await lockHolder.query('UPDATE tasks SET title = $2, version = 3 WHERE id = $1', [task.id, task.title]);
          await lockHolder.query(
            "UPDATE restore_job_items SET status = 'restored', restored_version = 3 WHERE job_id = $1",
            [jobId],
          );
          await lockHolder.query(
            "INSERT INTO restore_outcomes (batch_id, task_id, status, restored_version) VALUES ($1, $2, 'restored', 3)",
            [batchId, task.id],
          );
        }
        await lockHolder.query(action);
        transactionOpen = false;

        assert.equal(await worker, action === 'rollback' ? 1 : 0);
        const done = await getJobStatus('acme', batchId, jobId);
        assert.equal(done.statusCode, 200, done.body);
        assert.equal(done.json<JobStatus>().status, 'completed');
        assert.deepEqual(done.json<JobStatus>().items, [
          { task_id: task.id, status: 'restored', restored_version: 3 },
        ]);
        const { rows } = await db.query('SELECT status FROM restore_outcomes WHERE batch_id = $1', [batchId]);
        assert.deepEqual(rows, [{ status: 'restored' }]);
      } finally {
        if (transactionOpen) await lockHolder.query('ROLLBACK');
        lockHolder.release();
        try {
          await worker;
        } finally {
          await workerDb.end();
        }
      }
    });
  }
});

test('worker records conflict when task was edited before processing', async () => {
  const task = await createTask('acme', 'Worker conflict');
  const csv = `task_id,title\n${task.id},Imported worker conflict`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  await app.inject({
    method: 'PATCH',
    url: `/tasks/${task.id}`,
    headers: headers('acme'),
    payload: { title: 'Edited before worker' },
  });

  const jobRes = await createJob('acme', batchId, [task.id]);
  const { job_id: jobId } = jobRes.json<JobResult>();

  await runRestoreWorker(db, jobId);

  const done = await getJobStatus('acme', batchId, jobId);
  const status = done.json<JobStatus>();
  assert.equal(status.status, 'completed');
  assert.equal(status.items[0].status, 'conflict');

  const unchanged = (await listTasks('acme')).find(({ id }) => id === task.id)!;
  assert.equal(unchanged.title, 'Edited before worker');
});

test('restore job returns 404 for another company\'s batch', async () => {
  const task = await createTask('globex', 'Globex worker');
  const csv = `task_id,title\n${task.id},Imported globex worker`;
  const importRes = await importCsv('globex', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const jobRes = await createJob('acme', batchId, [task.id]);
  assert.equal(jobRes.statusCode, 404, jobRes.body);
});

test('worker persists outcomes in restore_outcomes table', async () => {
  const task = await createTask('acme', 'Worker outcome persist');
  const csv = `task_id,title\n${task.id},Imported outcome persist`;
  const importRes = await importCsv('acme', csv);
  const batchId = importRes.json<ImportResult>().batch_id;

  const jobRes = await createJob('acme', batchId, [task.id]);
  const { job_id: jobId } = jobRes.json<JobResult>();

  await runRestoreWorker(db, jobId);

  const { rows } = await db.query<{ task_id: string; status: string; restored_version: number }>(
    'SELECT task_id, status, restored_version FROM restore_outcomes WHERE batch_id = $1 ORDER BY task_id',
    [batchId],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].task_id, task.id);
  assert.equal(rows[0].status, 'restored');
  assert.equal(rows[0].restored_version, 3);
});
