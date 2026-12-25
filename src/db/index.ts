import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });

    global._postgresPool.on('error', (err) => {
      const code = (err as { code?: string })?.code ?? '';
      const msg = (err?.message ?? '').toLowerCase();
      const isExpectedIdleReset =
        code === '57P01' ||
        code === '57P02' ||
        code === '57P03' ||
        code === '08006' ||
        code === '08003' ||
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        code === 'ETIMEDOUT' ||
        msg.includes('terminating connection due to administrator command') ||
        msg.includes('connection terminated unexpectedly');

      if (isExpectedIdleReset) {
        console.info(`[SQL Pool] Recycled idle database connection (${code || 'reset'}).`);
        return;
      }
      console.error('[SQL Pool] Unexpected error on idle client:', err?.message || err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });
