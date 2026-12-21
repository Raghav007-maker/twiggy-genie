import { sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/** Health check endpoint verifying app uptime and Postgres connectivity. */
export async function GET() {
  if (!process.env.DATABASE_URL) {
    console.error('[health] DATABASE_URL is not configured');
    return NextResponse.json(
      { ok: false, db: 'unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const db = getDb();
    await db.execute(sql`SELECT 1`);
    return NextResponse.json(
      { ok: true, db: 'connected' },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.error('[health] database check failed:', error);
    return NextResponse.json(
      { ok: false, db: 'error' },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
