import type { Pool } from 'pg';

export type DeploymentMode = 'demo' | 'company';

export function deploymentMode(): DeploymentMode {
  const mode = process.env.APP_MODE ?? (process.env.LOCAL_AUTH === '1' ? 'demo' : undefined);
  if (mode !== 'demo' && mode !== 'company') {
    throw new Error('Set APP_MODE to demo or company (LOCAL_AUTH=1 starts the local demo).');
  }
  return mode;
}

export async function claimDatabaseMode(db: Pool, mode: DeploymentMode) {
  await db.query(
    'INSERT INTO deployment_mode (mode) VALUES ($1) ON CONFLICT (singleton) DO NOTHING',
    [mode],
  );
  const { rows: [configured] } = await db.query<{ mode: DeploymentMode }>('SELECT mode FROM deployment_mode');
  if (configured.mode !== mode) {
    throw new Error('This database belongs to the other deployment mode. Use a separate DATABASE_URL.');
  }
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

export function publicOrigin() {
  const url = new URL(required('PUBLIC_ORIGIN'));
  if (url.protocol !== 'https:' || url.href !== url.origin + '/') {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin without a path.');
  }
  return url.origin;
}
