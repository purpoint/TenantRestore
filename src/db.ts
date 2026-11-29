import { Pool } from 'pg';

export function openDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('Set DATABASE_URL to a PostgreSQL connection string.');
  }

  return new Pool({ connectionString });
}
