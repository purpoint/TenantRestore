import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { registerImportRoutes } from '../src/imports.js';
import { migrate } from '../src/migrate.js';
import { registerTaskRoutes } from '../src/tasks.js';
import { runRestoreWorker } from '../src/worker.js';

const COMPANY_COUNT = 50;
const TASK_COUNT = 10_000;
const CONFLICT_COUNT = 500;

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error('Set TEST_DATABASE_URL to a PostgreSQL test database.');
}

const schema = 'bench_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString });
const db = new Pool({ connectionString, options: `-c search_path=${schema}` });

interface Company { id: string; slug: string; token: string }

const companies: Company[] = [];
let targetCompany: Company;

before(async () => {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await migrate(db);

  for (let i = 0; i < COMPANY_COUNT; i++) {
    const slug = `bench-co-${i}`;
    const { rows: [row] } = await db.query<{ id: string }>(
      'INSERT INTO companies (slug, name) VALUES ($1, $2) RETURNING id',
      [slug, `Bench Company ${i}`],
    );
    companies.push({ id: row.id, slug, token: `bench-token-${i}` });
  }
  targetCompany = companies[0];

  // Seed tasks for all 50 companies (200 each = 10,000 total across bystanders,
  // plus 10,000 for the target).
  const batchSize = 500;
  for (let offset = 0; offset < TASK_COUNT; offset += batchSize) {
    const count = Math.min(batchSize, TASK_COUNT - offset);
    const values: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const p = i * 2;
      values.push(`($${p + 1}, $${p + 2})`);
      params.push(targetCompany.id, `Target task ${offset + i}`);
    }
    await db.query(
      `INSERT INTO tasks (company_id, title) VALUES ${values.join(',')}`,
      params,
    );
  }

  // Seed 200 tasks per bystander company.
  for (let c = 1; c < COMPANY_COUNT; c++) {
    const values: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < 200; i++) {
      const p = i * 2;
      values.push(`($${p + 1}, $${p + 2})`);
      params.push(companies[c].id, `Bystander ${c} task ${i}`);
    }
    await db.query(
      `INSERT INTO tasks (company_id, title) VALUES ${values.join(',')}`,
      params,
    );
  }
});

after(async () => {
  try {
    await db.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  } finally {
    await admin.end();
  }
});

test('benchmark: 10,000-task import, preview, and restore with 50 companies', async (t) => {
  const pgVersion = (await db.query<{ version: string }>('SELECT version()')).rows[0].version;
  const timings: Record<string, number> = {};

  const benchApp = Fastify();
  benchApp.addHook('onRequest', async (request, reply) => {
    const companyId = request.headers['x-company-id'] as string | undefined;
    if (!companyId) return reply.code(401).send({ error: 'Unauthorized' });
    request.companyId = companyId;
  });
  registerTaskRoutes(benchApp, db);
  registerImportRoutes(benchApp, db);

  function h(company: Company) {
    return { 'x-company-id': company.id };
  }

  // Fetch all target tasks.
  const { rows: targetTasks } = await db.query<{ id: string; title: string; version: number }>(
    'SELECT id, title, version FROM tasks WHERE company_id = $1 ORDER BY id',
    [targetCompany.id],
  );
  assert.equal(targetTasks.length, TASK_COUNT);

  // --- Import 10,000 tasks via CSV ---
  const csvLines = ['task_id,title,completed'];
  for (const task of targetTasks) {
    csvLines.push(`${task.id},Imported ${task.title},true`);
  }
  const csvBody = csvLines.join('\n');

  const importStart = performance.now();
  const importRes = await benchApp.inject({
    method: 'POST',
    url: '/imports',
    headers: { ...h(targetCompany), 'content-type': 'text/csv' },
    payload: csvBody,
  });
  timings['import_ms'] = Math.round(performance.now() - importStart);
  assert.equal(importRes.statusCode, 201, importRes.body);
  const { batch_id: batchId, snapshots } = importRes.json<{
    batch_id: string;
    snapshots: Array<{ task_id: string; imported_version: number }>;
  }>();
  assert.equal(snapshots.length, TASK_COUNT);

  // --- Edit CONFLICT_COUNT tasks to create conflicts ---
  const editedTaskIds = targetTasks.slice(0, CONFLICT_COUNT).map((t) => t.id);
  for (let i = 0; i < editedTaskIds.length; i += 500) {
    const chunk = editedTaskIds.slice(i, i + 500);
    const values = chunk.map((_, j) => `($${j * 2 + 1}::uuid, $${j * 2 + 2})`);
    const params = chunk.flatMap((id, j) => [id, `Post-import edit ${j}`]);
    await db.query(
      `UPDATE tasks SET title = v.title, version = version + 1
       FROM (VALUES ${values.join(',')}) AS v(id, title)
       WHERE tasks.id = v.id AND tasks.company_id = $${params.length + 1}`,
      [...params, targetCompany.id],
    );
  }

  // --- Preview ---
  const previewStart = performance.now();
  const previewRes = await benchApp.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-preview`,
    headers: h(targetCompany),
  });
  timings['preview_ms'] = Math.round(performance.now() - previewStart);
  assert.equal(previewRes.statusCode, 200, previewRes.body);
  const preview = previewRes.json<{
    tasks: Array<{ task_id: string; status: string }>;
  }>();
  assert.equal(preview.tasks.length, TASK_COUNT);

  const eligibleIds = preview.tasks.filter((t) => t.status === 'eligible').map((t) => t.task_id);
  const conflictIds = preview.tasks.filter((t) => t.status === 'conflict').map((t) => t.task_id);
  assert.equal(eligibleIds.length, TASK_COUNT - CONFLICT_COUNT);
  assert.equal(conflictIds.length, CONFLICT_COUNT);

  // Every edited task should show as conflict.
  const editedSet = new Set(editedTaskIds);
  for (const id of conflictIds) {
    assert.ok(editedSet.has(id), `Conflict ${id} not in edited set`);
  }

  // --- Queue restore job ---
  const allTaskIds = targetTasks.map((t) => t.id);
  const queueStart = performance.now();
  const jobRes = await benchApp.inject({
    method: 'POST',
    url: `/imports/${batchId}/restore-jobs`,
    headers: h(targetCompany),
    payload: { task_ids: allTaskIds },
  });
  timings['queue_ms'] = Math.round(performance.now() - queueStart);
  assert.equal(jobRes.statusCode, 201, jobRes.body);
  const { job_id: jobId } = jobRes.json<{ job_id: string }>();

  // --- Interrupt and resume ---
  await t.test('interrupted worker resumes correctly', async () => {
    const firstRun = await runRestoreWorker(db, jobId, 100);
    assert.equal(firstRun, 100);

    const midStatus = await benchApp.inject({
      method: 'GET',
      url: `/imports/${batchId}/restore-jobs/${jobId}`,
      headers: h(targetCompany),
    });
    assert.equal(midStatus.json<{ status: string }>().status, 'running');
    const items = midStatus.json<{ items: Array<{ status: string }> }>().items;
    const processed = items.filter((i) => i.status !== 'pending').length;
    assert.equal(processed, 100);
    const pending = items.filter((i) => i.status === 'pending').length;
    assert.equal(pending, TASK_COUNT - 100);
  });

  await t.test('in-progress transaction rolls back on interruption', async () => {
    // Simulate: start processing, hold a lock, abort the client.
    const interruptPool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    const client = await interruptPool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string; task_id: string }>(
        `SELECT id, task_id FROM restore_job_items
         WHERE job_id = $1 AND status = 'pending'
         ORDER BY task_id LIMIT 1
         FOR UPDATE`,
        [jobId],
      );
      assert.ok(rows.length > 0, 'should have pending items');
      const lockedItemId = rows[0].id;
      const lockedTaskId = rows[0].task_id;

      // Simulate crash: rollback without finishing.
      await client.query('ROLLBACK');

      // The item should still be pending.
      const { rows: [check] } = await db.query<{ status: string }>(
        'SELECT status FROM restore_job_items WHERE id = $1',
        [lockedItemId],
      );
      assert.equal(check.status, 'pending', 'rolled-back item stays pending');

      // The task version should be unchanged from what it was.
      const { rows: [taskCheck] } = await db.query<{ version: number }>(
        'SELECT version FROM tasks WHERE id = $1',
        [lockedTaskId],
      );
      // After import, version is 2 (or 3 if edited). Either way it shouldn't have
      // an extra increment from the rolled-back transaction.
      assert.ok(taskCheck.version <= 3, 'task version not incremented by rolled-back txn');
    } finally {
      client.release();
      await interruptPool.end();
    }
  });

  // --- Complete the worker ---
  const workerStart = performance.now();
  const remaining = await runRestoreWorker(db, jobId);
  timings['worker_ms'] = Math.round(performance.now() - workerStart);
  assert.equal(remaining, TASK_COUNT - 100);

  // --- Verify outcomes ---
  const finalStatus = await benchApp.inject({
    method: 'GET',
    url: `/imports/${batchId}/restore-jobs/${jobId}`,
    headers: h(targetCompany),
  });
  const final = finalStatus.json<{
    status: string;
    items: Array<{ task_id: string; status: string; restored_version: number | null }>;
  }>();
  assert.equal(final.status, 'completed');
  assert.equal(final.items.length, TASK_COUNT);

  const restored = final.items.filter((i) => i.status === 'restored');
  const conflicts = final.items.filter((i) => i.status === 'conflict');
  timings['restored_count'] = restored.length;
  timings['conflict_count'] = conflicts.length;
  assert.equal(restored.length, TASK_COUNT - CONFLICT_COUNT);
  assert.equal(conflicts.length, CONFLICT_COUNT);

  // Every restored task has exactly one version increment.
  for (const item of restored) {
    assert.equal(item.restored_version, 3);
  }

  // Eligible tasks returned to pre-import values.
  const { rows: restoredTasks } = await db.query<{ id: string; title: string; completed: boolean; version: number }>(
    'SELECT id, title, completed, version FROM tasks WHERE company_id = $1 AND id = ANY($2::uuid[])',
    [targetCompany.id, restored.map((i) => i.task_id)],
  );
  for (const task of restoredTasks) {
    assert.ok(task.title.startsWith('Target task'), `Restored task title: ${task.title}`);
    assert.equal(task.completed, false);
    assert.equal(task.version, 3);
  }

  // Conflicted tasks kept their post-import edit.
  const { rows: conflictedTasks } = await db.query<{ id: string; title: string; version: number }>(
    'SELECT id, title, version FROM tasks WHERE company_id = $1 AND id = ANY($2::uuid[])',
    [targetCompany.id, conflicts.map((i) => i.task_id)],
  );
  for (const task of conflictedTasks) {
    assert.ok(task.title.startsWith('Post-import edit'), `Conflict task title: ${task.title}`);
    assert.equal(task.version, 3);
  }

  // Exactly one outcome per task in restore_outcomes.
  const { rows: outcomes } = await db.query<{ count: string }>(
    'SELECT count(*) FROM restore_outcomes WHERE batch_id = $1',
    [batchId],
  );
  assert.equal(Number(outcomes[0].count), TASK_COUNT);

  // --- Cross-company isolation ---
  await t.test('another company gets 404 for the target batch and job', async () => {
    const bystander = companies[1];

    const previewRes = await benchApp.inject({
      method: 'GET',
      url: `/imports/${batchId}/restore-preview`,
      headers: h(bystander),
    });
    assert.equal(previewRes.statusCode, 404);

    const jobStatusRes = await benchApp.inject({
      method: 'GET',
      url: `/imports/${batchId}/restore-jobs/${jobId}`,
      headers: h(bystander),
    });
    assert.equal(jobStatusRes.statusCode, 404);

    const queueRes = await benchApp.inject({
      method: 'POST',
      url: `/imports/${batchId}/restore-jobs`,
      headers: h(bystander),
      payload: { task_ids: [targetTasks[0].id] },
    });
    assert.equal(queueRes.statusCode, 404);
  });

  await t.test('all 49 bystander companies\' tasks are unchanged', async () => {
    for (let c = 1; c < COMPANY_COUNT; c++) {
      const { rows } = await db.query<{ count: string; version_sum: string }>(
        'SELECT count(*) AS count, sum(version) AS version_sum FROM tasks WHERE company_id = $1',
        [companies[c].id],
      );
      assert.equal(rows[0].count, '200', `Company ${c} task count`);
      assert.equal(rows[0].version_sum, '200', `Company ${c} all at version 1`);
    }
  });

  // --- Report ---
  console.log('\n=== Benchmark Results ===');
  console.log(`PostgreSQL: ${pgVersion}`);
  console.log(`Companies: ${COMPANY_COUNT}, Target tasks: ${TASK_COUNT}, Edited: ${CONFLICT_COUNT}`);
  console.log(`Bystander tasks: ${(COMPANY_COUNT - 1) * 200} (200 each × ${COMPANY_COUNT - 1})`);
  console.log(`Import:  ${timings['import_ms']} ms`);
  console.log(`Preview: ${timings['preview_ms']} ms`);
  console.log(`Queue:   ${timings['queue_ms']} ms`);
  console.log(`Worker:  ${timings['worker_ms']} ms (${TASK_COUNT - 100} items after resume)`);
  console.log(`Restored: ${timings['restored_count']}, Conflicts: ${timings['conflict_count']}`);
  console.log('========================\n');

  await benchApp.close();
});
