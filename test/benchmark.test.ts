import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { localIdentities, seedLocalCompanies } from '../src/seed.js';

const COMPANY_COUNT = 50;
const TASK_COUNT = 10_000;
const BYSTANDER_TASKS_PER_COMPANY = 200;
const CONFLICT_COUNT = 500;
const RESTORES_BEFORE_CRASH = 100;

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error('Set TEST_DATABASE_URL to a PostgreSQL test database.');
}

const workerDatabase = new URL(connectionString);
const schema = 'bench_' + randomUUID().replaceAll('-', '');
const admin = new Pool({ connectionString });
const db = new Pool({ connectionString, options: `-c search_path=${schema}` });
const app = buildApp(db);
let schemaCreated = false;
let targetCompanyId: string;

interface Task {
  id: string;
  company_id: string;
  title: string;
  completed: boolean;
  version: number;
}

interface Outcome {
  task_id: string;
  status: 'restored' | 'conflict';
  restored_version: number | null;
}

function headers(company: keyof typeof localIdentities) {
  return { authorization: `Bearer ${localIdentities[company].token}` };
}

before(async () => {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemaCreated = true;
  await migrate(db);
  await seedLocalCompanies(db);

  const { rows: [acme] } = await db.query<{ id: string }>(
    "SELECT id FROM companies WHERE slug = 'acme'",
  );
  targetCompanyId = acme.id;

  await db.query(
    `INSERT INTO companies (slug, name)
     SELECT 'bench-co-' || n, 'Bench Company ' || n FROM generate_series(1, $1::int) n`,
    [COMPANY_COUNT - Object.keys(localIdentities).length],
  );
  await db.query(
    `INSERT INTO tasks (company_id, title, completed)
     SELECT id, 'Target task ' || n, n % 2 = 0 FROM companies
     CROSS JOIN generate_series(1, $2::int) n WHERE id = $1`,
    [targetCompanyId, TASK_COUNT],
  );
  await db.query(
    `INSERT INTO tasks (company_id, title, completed)
     SELECT id, slug || ' task ' || n, n % 2 = 0 FROM companies
     CROSS JOIN generate_series(1, $2::int) n WHERE id <> $1`,
    [targetCompanyId, BYSTANDER_TASKS_PER_COMPANY],
  );
});

after(async () => {
  try {
    await app.close();
    await db.end();
    if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  } finally {
    await admin.end();
  }
});

function startWorker(jobId: string, applicationName: string) {
  const url = new URL(workerDatabase);
  url.searchParams.set('options', `-c search_path=${schema}`);
  url.searchParams.set('application_name', applicationName);
  const child = spawn(process.execPath, [resolve(__dirname, '../src/worker.js'), jobId], {
    env: { ...process.env, DATABASE_URL: url.href },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolveExit({ code, signal, stdout, stderr }));
    },
  );
  return { child, exited };
}

async function waitForWorkerLock(applicationName: string, worker: ReturnType<typeof startWorker>) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const { rows: [backend] } = await admin.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      [applicationName],
    );
    if (backend) return backend.pid;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      const result = await worker.exited;
      assert.fail(`Worker exited before its restore reached the crash gate: ${result.stderr}`);
    }
    await delay(20);
  }
  assert.fail('Timed out waiting for the worker to reach the crash gate');
}

async function batchOutcomes(batchId: string) {
  const { rows } = await db.query<Outcome>(
    'SELECT task_id, status, restored_version FROM restore_outcomes WHERE batch_id = $1 ORDER BY task_id',
    [batchId],
  );
  return rows;
}

async function companyTasks(companyId: string) {
  const { rows } = await db.query<Task>(
    'SELECT id, company_id, title, completed, version FROM tasks WHERE company_id = $1 ORDER BY id',
    [companyId],
  );
  return rows;
}

async function bystanderTasks() {
  const { rows } = await db.query<Task>(
    'SELECT id, company_id, title, completed, version FROM tasks WHERE company_id <> $1 ORDER BY id',
    [targetCompanyId],
  );
  return rows;
}

test('benchmark: 10,000-task import, preview, and restore with 50 companies', async (t) => {
  const { rows: [database] } = await db.query<{ version: string }>('SELECT version()');
  const { rows: [fixture] } = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM companies');
  assert.equal(fixture.count, COMPANY_COUNT);
  const targetTasks = await companyTasks(targetCompanyId);
  const bystandersBefore = await bystanderTasks();
  assert.equal(targetTasks.length, TASK_COUNT);
  assert.equal(bystandersBefore.length, (COMPANY_COUNT - 1) * BYSTANDER_TASKS_PER_COMPANY);

  const csvBody = [
    'task_id,title,completed',
    ...targetTasks.map((task) => `${task.id},Imported ${task.title},true`),
  ].join('\n');
  const importStarted = performance.now();
  const imported = await app.inject({
    method: 'POST',
    url: '/imports',
    headers: { ...headers('acme'), 'content-type': 'text/csv' },
    payload: csvBody,
  });
  const importMs = Math.round(performance.now() - importStarted);
  assert.equal(imported.statusCode, 201, imported.body);
  const { batch_id: batchId, snapshots } = imported.json<{ batch_id: string; snapshots: unknown[] }>();
  assert.equal(snapshots.length, TASK_COUNT);

  // Keep the first tasks in claim order eligible, including the uncommitted restore we interrupt.
  const editedTitles = new Map(targetTasks.slice(-CONFLICT_COUNT).map((task, index) => [
    task.id, `Post-import edit ${index}`,
  ]));
  for (const [id, title] of editedTitles) {
    const edited = await app.inject({
      method: 'PATCH', url: `/tasks/${id}`, headers: headers('acme'), payload: { title },
    });
    assert.equal(edited.statusCode, 200, edited.body);
  }
  const expectedOutcomes = targetTasks.map<Outcome>(({ id }) => ({
    task_id: id,
    status: editedTitles.has(id) ? 'conflict' : 'restored',
    restored_version: editedTitles.has(id) ? null : 3,
  }));

  const previewUrl = `/imports/${batchId}/restore-preview`;
  const previewStarted = performance.now();
  const previewResponse = await app.inject({ method: 'GET', url: previewUrl, headers: headers('acme') });
  const previewMs = Math.round(performance.now() - previewStarted);
  assert.equal(previewResponse.statusCode, 200, previewResponse.body);
  const { tasks: preview } = previewResponse.json<{
    tasks: Array<{ task_id: string; status: 'eligible' | 'conflict' }>;
  }>();
  assert.deepEqual(
    new Map(preview.map(({ task_id, status }) => [task_id, status])),
    new Map(expectedOutcomes.map(({ task_id, status }) => [task_id, status === 'restored' ? 'eligible' : 'conflict'])),
  );
  assert.equal(preview.length, TASK_COUNT);

  const queueUrl = `/imports/${batchId}/restore-jobs`;
  const taskIds = targetTasks.map(({ id }) => id);
  const queueStarted = performance.now();
  const queued = await app.inject({
    method: 'POST', url: queueUrl, headers: headers('acme'), payload: { task_ids: taskIds },
  });
  const queueMs = Math.round(performance.now() - queueStarted);
  assert.equal(queued.statusCode, 201, queued.body);
  const { job_id: jobId } = queued.json<{ job_id: string }>();
  const jobUrl = `${queueUrl}/${jobId}`;

  await t.test('another company gets 404 using bearer authentication', async () => {
    for (const url of [previewUrl, jobUrl]) {
      const response = await app.inject({ method: 'GET', url, headers: headers('globex') });
      assert.equal(response.statusCode, 404, response.body);
    }
    const response = await app.inject({
      method: 'POST', url: queueUrl, headers: headers('globex'), payload: { task_ids: [taskIds[0]] },
    });
    assert.equal(response.statusCode, 404, response.body);
  });

  await t.test('killing a real worker rolls back only its uncommitted restore', async () => {
    const interruptedTask = targetTasks[RESTORES_BEFORE_CRASH];
    const lockKey = randomBytes(8).readBigInt64BE().toString();
    const applicationName = `${schema}_interrupted`;
    const blocker = await db.connect();
    let worker: ReturnType<typeof startWorker> | undefined;
    try {
      await blocker.query('SELECT pg_advisory_lock($1::bigint)', [lockKey]);
      // The gate checks the task and item writes in the worker's own transaction before blocking its audit insert.
      await db.query(`
        CREATE FUNCTION pause_restore_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND version = 3)
             OR NOT EXISTS (
               SELECT 1 FROM restore_job_items WHERE job_id = TG_ARGV[1]::uuid
                 AND task_id = NEW.task_id AND status = 'restored' AND restored_version = 3
             ) THEN
            RAISE EXCEPTION 'Crash gate reached before the task and progress writes';
          END IF;
          PERFORM pg_advisory_xact_lock(TG_ARGV[0]::bigint);
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER pause_restore_outcome BEFORE INSERT ON restore_outcomes
        FOR EACH ROW WHEN (NEW.task_id = '${interruptedTask.id}'::uuid)
        EXECUTE FUNCTION pause_restore_outcome('${lockKey}', '${jobId}');
      `);
      worker = startWorker(jobId, applicationName);
      void worker.exited.catch(() => {});
      const pid = await waitForWorkerLock(applicationName, worker);
      const committedOutcomes = expectedOutcomes.slice(0, RESTORES_BEFORE_CRASH);
      assert.deepEqual(await batchOutcomes(batchId), committedOutcomes);

      assert.ok(worker.child.kill('SIGKILL'));
      assert.equal((await worker.exited).signal, 'SIGKILL');
      // The backend is still waiting on our gate. Terminate that session to release its transaction immediately.
      const { rows: [terminated] } = await admin.query<{ stopped: boolean }>(
        'SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE pid = $1 AND application_name = $2',
        [pid, applicationName],
      );
      if (terminated) assert.equal(terminated.stopped, true);
      const deadline = performance.now() + 5_000;
      for (;;) {
        const { rowCount } = await admin.query(
          'SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND application_name = $2',
          [pid, applicationName],
        );
        if (!rowCount) break;
        assert.ok(performance.now() < deadline, 'worker backend must exit before unlocking the crash gate');
        await delay(20);
      }
    } finally {
      try {
        if (worker && worker.child.exitCode === null && worker.child.signalCode === null) {
          worker.child.kill('SIGKILL');
          await worker.exited;
        }
      } finally {
        try {
          await blocker.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]);
        } finally {
          blocker.release();
        }
      }
    }

    assert.deepEqual(await batchOutcomes(batchId), expectedOutcomes.slice(0, RESTORES_BEFORE_CRASH));
    const midStatus = await app.inject({ method: 'GET', url: jobUrl, headers: headers('acme') });
    assert.equal(midStatus.statusCode, 200, midStatus.body);
    const mid = midStatus.json<{ status: string; items: Array<{ task_id: string; status: string; restored_version: number | null }> }>();
    assert.equal(mid.status, 'running');
    assert.deepEqual(mid.items, expectedOutcomes.map((item, index) => index < RESTORES_BEFORE_CRASH
      ? item
      : { task_id: item.task_id, status: 'pending', restored_version: null }));

    const afterCrash = await companyTasks(targetCompanyId);
    assert.deepEqual(afterCrash, targetTasks.map((task, index) => {
      if (index < RESTORES_BEFORE_CRASH) return { ...task, version: 3 };
      const edited = editedTitles.get(task.id);
      return { ...task, title: edited ?? `Imported ${task.title}`, completed: true, version: edited === undefined ? 2 : 3 };
    }));
  });

  const workerStarted = performance.now();
  const resumed = startWorker(jobId, `${schema}_resumed`);
  const result = await resumed.exited;
  const workerMs = Math.round(performance.now() - workerStarted);
  const remaining = TASK_COUNT - RESTORES_BEFORE_CRASH;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), `Processed ${remaining} item(s).`);

  const finalStatus = await app.inject({ method: 'GET', url: jobUrl, headers: headers('acme') });
  assert.equal(finalStatus.statusCode, 200, finalStatus.body);
  const final = finalStatus.json<{ status: string; items: Outcome[] }>();
  assert.equal(final.status, 'completed');
  assert.deepEqual(final.items, expectedOutcomes);
  assert.deepEqual(await batchOutcomes(batchId), expectedOutcomes);
  assert.deepEqual(await companyTasks(targetCompanyId), targetTasks.map((task) => ({
    ...task,
    title: editedTitles.get(task.id) ?? task.title,
    completed: editedTitles.has(task.id) ? true : task.completed,
    version: 3,
  })));

  await t.test('all 49 bystander companies keep every task value and version', async () => {
    assert.deepEqual(await bystanderTasks(), bystandersBefore);
  });

  console.log(`Benchmark results on ${database.version}`);
  console.log(`Companies: ${COMPANY_COUNT}, imported tasks: ${TASK_COUNT}, bystander tasks: ${bystandersBefore.length}`);
  console.log(`Import: ${importMs} ms, preview: ${previewMs} ms, queue: ${queueMs} ms, resumed worker: ${workerMs} ms (${remaining} items)`);
  console.log(`Restored: ${TASK_COUNT - CONFLICT_COUNT}, conflicts: ${CONFLICT_COUNT}`);
});
