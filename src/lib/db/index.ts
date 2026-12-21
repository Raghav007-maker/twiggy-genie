import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';

let pool: Pool | null = null;

/**
 * Returns a Drizzle instance backed by Neon's WebSocket Pool driver,
 * which supports interactive SQL transactions needed for confirmation IDs.
 */
export function getDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured');
  }
  if (!pool) {
    pool = new Pool({ connectionString });
  }
  return drizzle(pool);
}
