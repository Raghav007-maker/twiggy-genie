import fs from 'node:fs';
import path from 'node:path';
import { inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { POST as previewPost } from '@/app/api/orders/preview/route';
import { GET as restaurantsGet } from '@/app/api/restaurants/route';
import { GET as menuGet } from '@/app/api/restaurants/[id]/menu/route';
import { POST as tokensPost } from '@/app/api/tokens/route';
import { DELETE as tokenDelete } from '@/app/api/tokens/[id]/route';
import { POST as mcpPost } from '@/app/mcp/route';
import { createEvalUserAndToken } from '@/lib/core/auth';
import { getDb, getPool } from '@/lib/db';
import { user } from '@/lib/db/schema';

function loadTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    return;
  }
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  const match = content.match(/^TEST_DATABASE_URL=(.+)$/m);
  if (match) {
    const testUrl = match[1].trim().replace(/^["']|["']$/g, '');
    process.env.TEST_DATABASE_URL = testUrl;
    process.env.DATABASE_URL = testUrl;
  }
}

loadTestDatabaseUrl();
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasTestDb)('Batch 3 route error codes and strict input validation', () => {
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      const db = getDb();
      await db.delete(user).where(inArray(user.id, createdUserIds));
    }
    await getPool().end();
  });

  it('rejects malformed JSON on /api/orders/preview and /api/tokens with 400 instead of defaulting to {} (Finding 10)', async () => {
    const created = await createEvalUserAndToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    createdUserIds.push(created.userId);

    const previewRes = await previewPost(
      new Request('http://localhost:3000/api/orders/preview', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.token}`,
        },
        body: '{bad json',
      }),
    );
    expect(previewRes.status).toBe(400);
    const previewJson = (await previewRes.json()) as { error?: { code?: string } };
    expect(previewJson.error?.code).toBe('INVALID_JSON');

    const tokensRes = await tokensPost(
      new Request('http://localhost:3000/api/tokens', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.token}`,
        },
        body: '{bad json',
      }),
    );
    expect(tokensRes.status).toBe(400);
    const tokensJson = (await tokensRes.json()) as { error?: { code?: string } };
    expect(tokensJson.error?.code).toBe('INVALID_JSON');
  }, 30_000);

  it('rejects invalid numeric and boolean query params on /api/restaurants and /menu with 400 (Finding 10)', async () => {
    const created = await createEvalUserAndToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    createdUserIds.push(created.userId);

    const authHeaders = { authorization: `Bearer ${created.token}` };

    const badAlpha = await restaurantsGet(
      new Request('http://localhost:3000/api/restaurants?maxPrice=abc', { headers: authHeaders }),
    );
    expect(badAlpha.status).toBe(400);

    const badFloat = await restaurantsGet(
      new Request('http://localhost:3000/api/restaurants?maxPrice=12.5', { headers: authHeaders }),
    );
    expect(badFloat.status).toBe(400);

    const badBool = await restaurantsGet(
      new Request('http://localhost:3000/api/restaurants?includeClosed=banana', { headers: authHeaders }),
    );
    expect(badBool.status).toBe(400);

    const badMenuParam = await menuGet(
      new Request('http://localhost:3000/api/restaurants/R001/menu?spiceMin=abc', {
        headers: authHeaders,
      }),
      { params: Promise.resolve({ id: 'R001' }) },
    );
    expect(badMenuParam.status).toBe(400);
  }, 30_000);

  it('returns 500 (not 401) from /mcp when DB/internal auth fails unexpectedly (Finding 9)', async () => {
    const prevDbUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const res = await mcpPost(
        new Request('http://localhost:3000/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer twg_valid_looking_token',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('INTERNAL_ERROR');
    } finally {
      process.env.DATABASE_URL = prevDbUrl;
    }
  }, 30_000);

  it('blocks Bearer-token and unauthenticated calls to session-only DELETE /api/tokens/[id]', async () => {
    const prevSecret = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = prevSecret || 'test-secret-for-vitest-only-0123456789';
    try {
      const u = await createEvalUserAndToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      createdUserIds.push(u.userId);

      const noAuth = await tokenDelete(
        new Request('http://localhost:3000/api/tokens/tok_123', { method: 'DELETE' }),
        { params: Promise.resolve({ id: 'tok_123' }) },
      );
      expect(noAuth.status).toBe(401);

      const bearerAuth = await tokenDelete(
        new Request('http://localhost:3000/api/tokens/tok_123', {
          method: 'DELETE',
          headers: { authorization: `Bearer ${u.token}` },
        }),
        { params: Promise.resolve({ id: 'tok_123' }) },
      );
      expect(bearerAuth.status).toBe(401);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.BETTER_AUTH_SECRET;
      } else {
        process.env.BETTER_AUTH_SECRET = prevSecret;
      }
    }
  }, 30_000);
});
