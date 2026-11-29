import type { Pool } from 'pg';
import { openDatabase } from './db';

const snapshotSubquery = `
  SELECT DISTINCT ON (task_id)
    task_id, previous_title, previous_completed, previous_version,
    MAX(imported_version) OVER (PARTITION BY task_id) AS imported_version
  FROM task_snapshots
  WHERE batch_id = $1
  ORDER BY task_id, previous_version`;

export async function runRestoreWorker(db: Pool, jobId: string, limit = Infinity): Promise<number> {
  const { rows: [job] } = await db.query<{
    id: string; batch_id: string; company_id: string; status: string;
  }>(
    'SELECT id, batch_id, company_id, status FROM restore_jobs WHERE id = $1',
    [jobId],
  );
  if (!job) throw new Error(`Job ${jobId} not found.`);
  if (job.status === 'completed') return 0;

  await db.query(
    "UPDATE restore_jobs SET status = 'running' WHERE id = $1 AND status IN ('pending', 'running')",
    [jobId],
  );

  const { rows: snapshots } = await db.query<{
    task_id: string;
    previous_title: string;
    previous_completed: boolean;
    imported_version: number;
  }>(
    `SELECT s.task_id, s.previous_title, s.previous_completed, s.imported_version
     FROM (${snapshotSubquery}) s
     JOIN tasks t ON t.id = s.task_id AND t.company_id = $2`,
    [job.batch_id, job.company_id],
  );
  const snapshotMap = new Map(snapshots.map((s) => [s.task_id, s]));

  let processed = 0;

  while (processed < limit) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');

      const { rows: [item] } = await client.query<{ id: string; task_id: string }>(
        `SELECT id, task_id FROM restore_job_items
         WHERE job_id = $1 AND status = 'pending'
         ORDER BY task_id LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [jobId],
      );

      if (!item) {
        await client.query('ROLLBACK');
        break;
      }

      const snap = snapshotMap.get(item.task_id);
      if (!snap) {
        await client.query(
          "UPDATE restore_job_items SET status = 'conflict' WHERE id = $1",
          [item.id],
        );
        await client.query(
          "INSERT INTO restore_outcomes (batch_id, task_id, status) VALUES ($1, $2, 'conflict')",
          [job.batch_id, item.task_id],
        );
        await client.query('COMMIT');
        processed++;
        continue;
      }

      const { rows: [updated] } = await client.query<{ version: number }>(
        `UPDATE tasks
         SET title = $3, completed = $4, version = version + 1
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING version`,
        [job.company_id, item.task_id, snap.previous_title, snap.previous_completed, snap.imported_version],
      );

      if (updated) {
        await client.query(
          "UPDATE restore_job_items SET status = 'restored', restored_version = $2 WHERE id = $1",
          [item.id, updated.version],
        );
        await client.query(
          "INSERT INTO restore_outcomes (batch_id, task_id, status, restored_version) VALUES ($1, $2, 'restored', $3)",
          [job.batch_id, item.task_id, updated.version],
        );
      } else {
        await client.query(
          "UPDATE restore_job_items SET status = 'conflict' WHERE id = $1",
          [item.id],
        );
        await client.query(
          "INSERT INTO restore_outcomes (batch_id, task_id, status) VALUES ($1, $2, 'conflict')",
          [job.batch_id, item.task_id],
        );
      }

      await client.query('COMMIT');
      processed++;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  const { rows: [remaining] } = await db.query<{ count: string }>(
    "SELECT count(*) FROM restore_job_items WHERE job_id = $1 AND status = 'pending'",
    [jobId],
  );
  if (remaining.count === '0') {
    await db.query("UPDATE restore_jobs SET status = 'completed' WHERE id = $1", [jobId]);
  }

  return processed;
}

if (require.main === module) {
  const jobId = process.argv[2];
  if (!jobId) {
    console.error('Usage: node dist/src/worker.js <job-id>');
    process.exit(1);
  }

  async function main() {
    const db = openDatabase();
    try {
      const count = await runRestoreWorker(db, jobId);
      console.log(`Processed ${count} item(s).`);
    } finally {
      await db.end();
    }
  }

  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
