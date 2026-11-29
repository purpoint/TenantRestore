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
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) {
    throw new Error('CSV must have a header row and at least one data row.');
  }

  const header = lines[0].split(',').map((h) => h.trim());
  const idIndex = header.indexOf('task_id');
  if (idIndex === -1) throw new Error('CSV header must include task_id.');
  const titleIndex = header.indexOf('title');
  const completedIndex = header.indexOf('completed');
  if (titleIndex === -1 && completedIndex === -1) {
    throw new Error('CSV header must include title, completed, or both.');
  }

  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const rows: CsvRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const taskId = cols[idIndex];
    if (!taskId || !uuidPattern.test(taskId)) {
      throw new Error(`Row ${i}: invalid task_id.`);
    }

    const row: CsvRow = { task_id: taskId };
    if (titleIndex !== -1 && cols[titleIndex] !== undefined && cols[titleIndex] !== '') {
      row.title = cols[titleIndex];
    }
    if (completedIndex !== -1 && cols[completedIndex] !== undefined && cols[completedIndex] !== '') {
      const val = cols[completedIndex].toLowerCase();
      if (val !== 'true' && val !== 'false') {
        throw new Error(`Row ${i}: completed must be true or false.`);
      }
      row.completed = val === 'true';
    }

    if (row.title === undefined && row.completed === undefined) {
      throw new Error(`Row ${i}: no fields to update.`);
    }
    rows.push(row);
  }

  return rows;
}

async function applyImport(client: PoolClient, companyId: string, rows: CsvRow[]): Promise<ImportResult> {
  const { rows: [batch] } = await client.query<{ id: string }>(
    'INSERT INTO import_batches (company_id) VALUES ($1) RETURNING id',
    [companyId],
  );

  const snapshots: TaskSnapshot[] = [];

  for (const row of rows) {
    const { rows: [task] } = await client.query<{
      title: string; completed: boolean; version: number;
    }>(
      'SELECT title, completed, version FROM tasks WHERE company_id = $1 AND id = $2 FOR UPDATE',
      [companyId, row.task_id],
    );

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

export function registerImportRoutes(app: FastifyInstance, db: Pool) {
  app.addContentTypeParser('text/csv', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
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
