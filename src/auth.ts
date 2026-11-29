import type { onRequestHookHandler } from 'fastify';
import type { Pool } from 'pg';
import { localIdentities } from './seed';

declare module 'fastify' {
  interface FastifyRequest {
    companyId: string;
  }
}

export function authenticateLocalIdentity(db: Pool): onRequestHookHandler {
  return async (request, reply) => {
    const token = request.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    const identity = Object.entries(localIdentities).find(([, entry]) => entry.token === token);

    if (identity) {
      const { rows: [company] } = await db.query<{ id: string }>(
        'SELECT id FROM companies WHERE slug = $1',
        [identity[0]],
      );
      if (company) {
        request.companyId = company.id;
        return;
      }
    }

    return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'Unauthorized' });
  };
}
