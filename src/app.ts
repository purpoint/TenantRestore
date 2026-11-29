import Fastify from 'fastify';
import type { Pool } from 'pg';
import { authenticateLocalIdentity } from './auth';
import { registerImportRoutes } from './imports';
import { registerTaskRoutes } from './tasks';

export function buildApp(db: Pool, logger = false) {
  const app = Fastify({
    logger,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });

  app.register(async (api) => {
    api.decorateRequest('companyId');
    api.addHook('onRequest', authenticateLocalIdentity(db));
    registerTaskRoutes(api, db);
    registerImportRoutes(api, db);
  });

  return app;
}
