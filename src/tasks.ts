import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

interface Task {
  id: string;
  title: string;
  completed: boolean;
  version: number;
}

interface TaskInput {
  title: string;
  completed?: boolean;
}

const taskProperties = {
  title: { type: 'string', maxLength: 200, pattern: '\\S', not: { pattern: '\\u0000' } },
  completed: { type: 'boolean' },
};

export function registerTaskRoutes(app: FastifyInstance, db: Pool) {
  app.post<{ Body: TaskInput }>('/tasks', {
    schema: {
      body: {
        type: 'object',
        properties: taskProperties,
        required: ['title'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { title, completed = false } = request.body;
    const { rows: [task] } = await db.query<Task>(
      `INSERT INTO tasks (company_id, title, completed)
       VALUES ($1, $2, $3)
       RETURNING id, title, completed, version`,
      [request.companyId, title, completed],
    );

    return reply.code(201).send(task);
  });

  app.get('/tasks', async (request) => {
    const { rows } = await db.query<Task>(
      `SELECT id, title, completed, version
       FROM tasks
       WHERE company_id = $1
       ORDER BY id`,
      [request.companyId],
    );

    return rows;
  });

  app.patch<{ Params: { id: string }; Body: Partial<TaskInput> }>('/tasks/:id', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' } },
        required: ['id'],
      },
      body: {
        type: 'object',
        properties: taskProperties,
        minProperties: 1,
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { title, completed } = request.body;
    const { rows: [task] } = await db.query<Task>(
      `UPDATE tasks
       SET title = COALESCE($3, title),
           completed = COALESCE($4, completed),
           version = version + 1
       WHERE company_id = $1 AND id = $2
       RETURNING id, title, completed, version`,
      [request.companyId, request.params.id, title ?? null, completed ?? null],
    );

    if (!task) {
      return reply.code(404).send({ error: 'Task not found' });
    }

    return task;
  });
}
