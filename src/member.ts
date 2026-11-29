import { openDatabase } from './db';
import { claimDatabaseMode, deploymentMode, publicOrigin } from './deployment';
import { discoverIdentityProvider } from './oidc';

async function main() {
  const [slug, name, subject, role] = process.argv.slice(2);
  if (!slug || !/^[a-z0-9-]+$/.test(slug) || !name?.trim() || !subject || (role !== 'viewer' && role !== 'admin')) {
    throw new Error('Usage: npm run auth:member -- company-slug "Company Name" "OIDC subject" viewer|admin');
  }
  if (deploymentMode() !== 'company') throw new Error('Set APP_MODE=company to provision a member.');

  const provider = await discoverIdentityProvider(publicOrigin());
  const db = openDatabase();
  try {
    await claimDatabaseMode(db, 'company');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO companies (slug, name) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING', [slug, name]);
      const result = await client.query(
        `INSERT INTO company_members (issuer, subject, company_id, role)
         SELECT $1, $2, id, $3 FROM companies WHERE slug = $4
         ON CONFLICT (issuer, subject) DO UPDATE SET role = EXCLUDED.role
         WHERE company_members.company_id = EXCLUDED.company_id`,
        [provider.issuer, subject, role, slug],
      );
      if (!result.rowCount) throw new Error('This identity already belongs to a different company.');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await db.end();
  }
  console.log(`Saved ${role} membership for ${slug}.`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
