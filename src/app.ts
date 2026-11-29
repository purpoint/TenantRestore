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

  app.decorateRequest('companyId');
  app.addHook('onRequest', authenticateLocalIdentity(db));

  registerTaskRoutes(app, db);
  registerImportRoutes(app, db);

  return app;
}
