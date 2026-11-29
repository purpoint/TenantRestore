import { buildApp } from './app';
import { registerDashboard } from './dashboard';
import { openDatabase } from './db';

async function main() {
  if (process.env.LOCAL_AUTH !== '1') {
    throw new Error('Set LOCAL_AUTH=1 to enable seeded local authentication.');
  }

  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const db = openDatabase();
  const app = buildApp(db, true);
  registerDashboard(app);
  app.addHook('onClose', () => db.end());

  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (error) {
    await app.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
