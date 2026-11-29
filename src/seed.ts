import type { Pool } from 'pg';
import { openDatabase } from './db';
import { claimDatabaseMode } from './deployment';

export const localIdentities = {
  acme: { companyName: 'Acme', token: 'local-acme-task-token' },
  globex: { companyName: 'Globex', token: 'local-globex-task-token' },
};

export async function seedLocalCompanies(db: Pool) {
  await db.query(
    `INSERT INTO companies (slug, name)
     VALUES ('acme', $1), ('globex', $2)
     ON CONFLICT (slug) DO NOTHING`,
    [localIdentities.acme.companyName, localIdentities.globex.companyName],
  );
}

if (require.main === module) {
  async function main() {
    const db = openDatabase();
    try {
      await claimDatabaseMode(db, 'demo');
      await seedLocalCompanies(db);
    } finally {
      await db.end();
    }
  }

  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
