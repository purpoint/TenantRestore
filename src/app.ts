import Fastify, { LogController } from 'fastify';
import type { Pool } from 'pg';
import { authenticateLocalIdentity } from './auth';
import type { companyAuthentication } from './company-auth';
import { localIdentities } from './seed';
import { registerImportRoutes } from './imports';
import { registerTaskRoutes } from './tasks';

export function buildApp(db: Pool, logger = false, companyAuth?: ReturnType<typeof companyAuthentication>) {
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: Boolean(companyAuth) }),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  if (companyAuth) {
    companyAuth.register(app);
  } else {
    app.get('/session', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { mode: 'demo', companies: localIdentities };
    });
  }

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  app.register(async (api) => {
    api.decorateRequest('companyId');
    api.addHook('onRequest', companyAuth?.authenticate ?? authenticateLocalIdentity(db));
    registerTaskRoutes(api, db);
    registerImportRoutes(api, db);
  });

  return app;
}
