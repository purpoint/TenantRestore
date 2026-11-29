import { parse } from 'csv-parse/sync';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';

interface TaskSnapshot {
  task_id: string;
  previous_title: string;
  previous_completed: boolean;
  previous_version: number;
  imported_version: number;
}

interface ImportResult {
  batch_id: string;
  snapshots: TaskSnapshot[];
}

interface CsvRow {
  task_id: string;
  title?: string;
  completed?: boolean;
}

function parseCsv(body: string): CsvRow[] {
  const [header, ...records] = parse(body, {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count_less: true,
  });
  if (!header || records.length === 0) {
    throw new Error('CSV must have a header row and at least one data row.');
  }

  const idIndex = header.indexOf('task_id');
  if (idIndex === -1) throw new Error('CSV header must include task_id.');
  const titleIndex = header.indexOf('title');
  const completedIndex = header.indexOf('completed');
  if (titleIndex === -1 && completedIndex === -1) {
    throw new Error('CSV header must include title, completed, or both.');
  }

  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const taskIds = new Set<string>();
  const rows: CsvRow[] = [];

  for (const [index, cols] of records.entries()) {
    const rowNumber = index + 1;
    const taskId = cols[idIndex];
    if (!taskId || !uuidPattern.test(taskId)) {
      throw new Error(`Row ${rowNumber}: invalid task_id.`);
    }
    const normalizedId = taskId.toLowerCase();
    if (taskIds.has(normalizedId)) {
      throw new Error(`Row ${rowNumber}: duplicate task_id.`);
    }
    taskIds.add(normalizedId);

    const row: CsvRow = { task_id: taskId };
    const title = cols[titleIndex];
    if (title !== undefined && title !== '') {
      if (!/\S/.test(title) || title.includes('\0') || [...title].length > 200) {
        throw new Error(`Row ${rowNumber}: title must be nonblank, at most 200 characters, and contain no NUL characters.`);
      }
      row.title = title;
    }
    const completed = cols[completedIndex];
    if (completed !== undefined && completed !== '') {
      const val = completed.toLowerCase();
      if (val !== 'true' && val !== 'false') {
        throw new Error(`Row ${rowNumber}: completed must be true or false.`);
      }
      row.completed = val === 'true';
    }

    if (row.title === undefined && row.completed === undefined) {
      throw new Error(`Row ${rowNumber}: no fields to update.`);
    }
    rows.push(row);
  }

  return rows;
}

async function lockTasks(client: PoolClient, companyId: string, taskIds: string[]) {
  // Imports and restores acquire row locks in UUID order before processing request order.
  const { rows } = await client.query<{
    id: string; title: string; completed: boolean; version: number;
  }>(
    `SELECT id, title, completed, version
     FROM tasks
     WHERE company_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id
     FOR NO KEY UPDATE`,
    [companyId, taskIds],
  );
  return rows;
}

async function applyImport(client: PoolClient, companyId: string, rows: CsvRow[]): Promise<ImportResult> {
  const { rows: [batch] } = await client.query<{ id: string }>(
    'INSERT INTO import_batches (company_id) VALUES ($1) RETURNING id',
    [companyId],
  );

  const lockedTasks = await lockTasks(client, companyId, rows.map((row) => row.task_id));
  const tasksById = new Map(lockedTasks.map((task) => [task.id, task]));
  const snapshots: TaskSnapshot[] = [];

  for (const row of rows) {
    const task = tasksById.get(row.task_id.toLowerCase());
    if (!task) {
      throw new Error(`Task ${row.task_id} not found for this company.`);
    }

    const newTitle = row.title ?? task.title;
    const newCompleted = row.completed ?? task.completed;

    const { rows: [updated] } = await client.query<{ version: number }>(
      `UPDATE tasks
       SET title = $3, completed = $4, version = version + 1
       WHERE company_id = $1 AND id = $2
       RETURNING version`,
      [companyId, row.task_id, newTitle, newCompleted],
    );

    await client.query(
      `INSERT INTO task_snapshots (batch_id, task_id, previous_title, previous_completed, previous_version, imported_version)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [batch.id, row.task_id, task.title, task.completed, task.version, updated.version],
    );

    snapshots.push({
      task_id: row.task_id,
      previous_title: task.title,
      previous_completed: task.completed,
      previous_version: task.version,
      imported_version: updated.version,
    });
  }

  return { batch_id: batch.id, snapshots };
}

interface RestoreOutcome {
  task_id: string;
  status: 'restored' | 'conflict';
  restored_version?: number;
}

const snapshotSubquery = `
  SELECT DISTINCT ON (task_id)
    task_id, previous_title, previous_completed, previous_version,
    MAX(imported_version) OVER (PARTITION BY task_id) AS imported_version
  FROM task_snapshots
  WHERE batch_id = $1
  ORDER BY task_id, previous_version`;

interface PreviewEntry {
  task_id: string;
  previous_title: string;
  previous_completed: boolean;
  previous_version: number;
  imported_version: number;
  current_version: number;
  status: 'eligible' | 'conflict';
}

export function registerImportRoutes(app: FastifyInstance, db: Pool) {
  app.addContentTypeParser('text/csv', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  app.get<{ Params: { batchId: string } }>('/imports/:batchId/restore-preview', {
    schema: {
      params: {
        type: 'object',
        properties: { batchId: { type: 'string', format: 'uuid' } },
        required: ['batchId'],
      },
    },
  }, async (request, reply) => {
    const { rows: [batch] } = await db.query<{ id: string }>(
      'SELECT id FROM import_batches WHERE id = $1 AND company_id = $2',
      [request.params.batchId, request.companyId],
    );

    if (!batch) {
      return reply.code(404).send({ error: 'Import batch not found' });
    }

    const { rows } = await db.query<PreviewEntry>(
      `SELECT
         s.task_id,
         s.previous_title,
         s.previous_completed,
         s.previous_version,
         s.imported_version,
         t.version AS current_version,
         CASE WHEN t.version = s.imported_version THEN 'eligible' ELSE 'conflict' END AS status
       FROM (${snapshotSubquery}) s
       JOIN tasks t ON t.id = s.task_id AND t.company_id = $2`,
      [request.params.batchId, request.companyId],
    );

    return { batch_id: batch.id, tasks: rows };
  });

  app.post<{ Params: { batchId: string }; Body: { task_ids: string[] } }>('/imports/:batchId/restore', {
    schema: {
      params: {
        type: 'object',
        properties: { batchId: { type: 'string', format: 'uuid' } },
        required: ['batchId'],
      },
      body: {
        type: 'object',
        properties: {
          task_ids: {
            type: 'array',
            items: { type: 'string', format: 'uuid' },
            minItems: 1,
          },
        },
        required: ['task_ids'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { batchId } = request.params;
    const requestedIds = [...new Set(request.body.task_ids.map((id) => id.toLowerCase()))];

    const client = await db.connect();
    try {
      await client.query('BEGIN');

      const { rows: [batch] } = await client.query<{ id: string }>(
        'SELECT id FROM import_batches WHERE id = $1 AND company_id = $2',
        [batchId, request.companyId],
      );
      if (!batch) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Import batch not found' });
      }

      const { rows: snapshots } = await client.query<{
        task_id: string;
        previous_title: string;
        previous_completed: boolean;
        imported_version: number;
      }>(
        `SELECT s.task_id, s.previous_title, s.previous_completed, s.imported_version
         FROM (${snapshotSubquery}) s
         JOIN tasks t ON t.id = s.task_id AND t.company_id = $2`,
        [batchId, request.companyId],
      );

      const snapshotMap = new Map(snapshots.map((s) => [s.task_id, s]));
      for (const id of requestedIds) {
        if (!snapshotMap.has(id)) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: `Task ${id} is not in this import batch.` });
        }
      }

      await lockTasks(client, request.companyId, requestedIds);
      const outcomes: RestoreOutcome[] = [];

      for (const id of requestedIds) {
        const snap = snapshotMap.get(id)!;
        const { rows: [updated] } = await client.query<{ version: number }>(
          `UPDATE tasks
           SET title = $3, completed = $4, version = version + 1
           WHERE company_id = $1 AND id = $2 AND version = $5
           RETURNING version`,
          [request.companyId, id, snap.previous_title, snap.previous_completed, snap.imported_version],
        );

        if (updated) {
          await client.query(
            `INSERT INTO restore_outcomes (batch_id, task_id, status, restored_version)
             VALUES ($1, $2, 'restored', $3)`,
            [batchId, id, updated.version],
          );
          outcomes.push({ task_id: id, status: 'restored', restored_version: updated.version });
        } else {
          await client.query(
            `INSERT INTO restore_outcomes (batch_id, task_id, status)
             VALUES ($1, $2, 'conflict')`,
            [batchId, id],
          );
          outcomes.push({ task_id: id, status: 'conflict' });
        }
      }

      await client.query('COMMIT');
      return reply.code(200).send({ batch_id: batchId, outcomes });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { batchId: string }; Body: { task_ids: string[] } }>('/imports/:batchId/restore-jobs', {
    schema: {
      params: {
        type: 'object',
        properties: { batchId: { type: 'string', format: 'uuid' } },
        required: ['batchId'],
      },
      body: {
        type: 'object',
        properties: {
          task_ids: {
            type: 'array',
            items: { type: 'string', format: 'uuid' },
            minItems: 1,
          },
        },
        required: ['task_ids'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { batchId } = request.params;
    const approvedIds = [...new Set(request.body.task_ids.map((id) => id.toLowerCase()))];

    const { rows: [batch] } = await db.query<{ id: string }>(
      'SELECT id FROM import_batches WHERE id = $1 AND company_id = $2',
      [batchId, request.companyId],
    );
    if (!batch) {
      return reply.code(404).send({ error: 'Import batch not found' });
    }

    const { rows: snapshots } = await db.query<{ task_id: string }>(
      `SELECT s.task_id FROM (${snapshotSubquery}) s
       JOIN tasks t ON t.id = s.task_id AND t.company_id = $2`,
      [batchId, request.companyId],
    );
    const batchTaskIds = new Set(snapshots.map((s) => s.task_id));
    for (const id of approvedIds) {
      if (!batchTaskIds.has(id)) {
        return reply.code(400).send({ error: `Task ${id} is not in this import batch.` });
      }
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [job] } = await client.query<{ id: string }>(
        'INSERT INTO restore_jobs (batch_id, company_id) VALUES ($1, $2) RETURNING id',
        [batchId, request.companyId],
      );
      for (const taskId of approvedIds) {
        await client.query(
          'INSERT INTO restore_job_items (job_id, task_id) VALUES ($1, $2)',
          [job.id, taskId],
        );
      }
      await client.query('COMMIT');
      return reply.code(201).send({ job_id: job.id, batch_id: batchId, status: 'pending', items: approvedIds.length });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  app.get<{ Params: { batchId: string; jobId: string } }>('/imports/:batchId/restore-jobs/:jobId', {
    schema: {
      params: {
        type: 'object',
        properties: {
          batchId: { type: 'string', format: 'uuid' },
          jobId: { type: 'string', format: 'uuid' },
        },
        required: ['batchId', 'jobId'],
      },
    },
  }, async (request, reply) => {
    const { rows: [job] } = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM restore_jobs WHERE id = $1 AND batch_id = $2 AND company_id = $3',
      [request.params.jobId, request.params.batchId, request.companyId],
    );
    if (!job) {
      return reply.code(404).send({ error: 'Restore job not found' });
    }

    const { rows: items } = await db.query<{
      task_id: string; status: string; restored_version: number | null;
    }>(
      'SELECT task_id, status, restored_version FROM restore_job_items WHERE job_id = $1 ORDER BY task_id',
      [job.id],
    );

    return { job_id: job.id, status: job.status, items };
  });

  app.post('/imports', async (request, reply) => {
    if (typeof request.body !== 'string') {
      return reply.code(400).send({ error: 'Send a text/csv body.' });
    }

    let rows: CsvRow[];
    try {
      rows = parseCsv(request.body);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const result = await applyImport(client, request.companyId, rows);
      await client.query('COMMIT');
      return reply.code(201).send(result);
    } catch (err) {
      await client.query('ROLLBACK');
      const message = (err as Error).message;
      if (message.startsWith('Task ') && message.endsWith('not found for this company.')) {
        return reply.code(404).send({ error: message });
      }
      throw err;
    } finally {
      client.release();
    }
  });
}
