import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import * as schema from './schema';

let pool: Pool | null = null;

export function getPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured');
  }
  if (!pool) {
    pool = new Pool({ connectionString });
    pool.on('error', (err: unknown) => {
      console.error('[db] unexpected pool client error:', err instanceof Error ? err.message : String(err));
    });
  }
  return pool;
}

/**
 * Returns a Drizzle instance backed by Neon's WebSocket Pool driver,
 * which supports interactive SQL transactions needed for confirmation IDs.
 */
export function getDb() {
  return drizzle(getPool(), { schema });
}

export type Db = ReturnType<typeof getDb>;
