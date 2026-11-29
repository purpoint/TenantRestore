import { buildApp } from './app';
import { companyAuthentication } from './company-auth';
import { registerDashboard } from './dashboard';
import { openDatabase } from './db';
import { claimDatabaseMode, deploymentMode, publicOrigin } from './deployment';
import { discoverIdentityProvider } from './oidc';

async function main() {
  const mode = deploymentMode();
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const origin = mode === 'company' ? publicOrigin() : undefined;
  const provider = origin ? await discoverIdentityProvider(origin) : undefined;
  const db = openDatabase();
  try {
    await claimDatabaseMode(db, mode);
  } catch (error) {
    await db.end();
    throw error;
  }

  const auth = origin && provider ? companyAuthentication(db, origin, provider) : undefined;
  const app = buildApp(db, true, auth);
  registerDashboard(app);
  app.addHook('onClose', () => db.end());

  // LOCAL_AUTH=1 stays loopback-only. Hosted services explicitly select a mode and host.
  const host = process.env.APP_MODE ? process.env.HOST ?? '127.0.0.1' : '127.0.0.1';
  try {
    await app.listen({ host, port });
  } catch (error) {
    await app.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
