import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { openDatabase } from './db';

const migrationsDirectory = resolve(__dirname, '../../migrations');

export async function migrate(db: Pool) {
  const files = (await readdir(migrationsDirectory))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    // Serialize migration runs before creating or reading the ledger.
    await client.query('SELECT pg_advisory_xact_lock(272099012, 1)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map(({ name }) => name));

    for (const file of files) {
      if (!applied.has(file)) {
        await client.query(await readFile(join(migrationsDirectory, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      }
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  async function main() {
    const db = openDatabase();
    try {
      await migrate(db);
    } finally {
      await db.end();
    }
  }

  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
