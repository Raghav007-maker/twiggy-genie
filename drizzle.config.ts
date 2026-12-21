import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'drizzle-kit';

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL_UNPOOLED) {
    return process.env.DATABASE_URL_UNPOOLED;
  }
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    const unpooled = content.match(/^DATABASE_URL_UNPOOLED=(.+)$/m);
    if (unpooled) {
      return unpooled[1].trim().replace(/^["']|["']$/g, '');
    }
    const pooled = content.match(/^DATABASE_URL=(.+)$/m);
    if (pooled) {
      return pooled[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  throw new Error('DATABASE_URL is not set in environment or .env.local');
}

export default defineConfig({
  schema: './src/lib/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: loadDatabaseUrl(),
  },
});
