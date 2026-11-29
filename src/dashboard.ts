import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';

export function registerDashboard(app: FastifyInstance) {
  const dashboardPath = resolve(__dirname, '../../dashboard');

  for (const [url, filename, contentType] of [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/dashboard.css', 'dashboard.css', 'text/css; charset=utf-8'],
    ['/dashboard.js', 'dashboard.js', 'text/javascript; charset=utf-8'],
  ]) {
    app.get(url, async (_request, reply) => {
      const body = await readFile(resolve(dashboardPath, filename));
      return reply
        .header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        .header('X-Content-Type-Options', 'nosniff')
        .type(contentType)
        .send(body);
    });
  }
}
