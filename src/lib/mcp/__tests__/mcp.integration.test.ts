import fs from 'node:fs';
import path from 'node:path';
import { inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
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

async function rpc(token: string | null, id: number, method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const req = new Request('http://localhost:3000/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const res = await mcpPost(req);
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Handle SSE response frames if returned
    const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
    if (dataLine) {
      json = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    }
  }
  return { status: res.status, headers: res.headers, body: json, raw: text };
}

function parseToolPayload(rpcBody: Record<string, unknown> | null) {
  const result = rpcBody?.result as {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
  };
  const text = result?.content?.[0]?.text ?? '{}';
  return {
    isError: result?.isError === true,
    payload: JSON.parse(text) as Record<string, unknown>,
    structuredContent: result?.structuredContent,
  };
}

describe.skipIf(!hasTestDb)('Phase 3 MCP endpoint (/mcp on Neon test branch)', () => {
  const createdUserIds: string[] = [];

  async function makeUser(profile: {
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    allergens: string[];
    city: string;
    budget?: number;
  }) {
    const created = await createEvalUserAndToken(profile);
    createdUserIds.push(created.userId);
    return created;
  }

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      const db = getDb();
      await db.delete(user).where(inArray(user.id, createdUserIds));
    }
    await getPool().end();
  });

  it('rejects missing and invalid bearer tokens with 401 and no-store', async () => {
    const missing = await rpc(null, 1, 'tools/list');
    expect(missing.status).toBe(401);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(missing.headers.get('www-authenticate')).toContain('Bearer');

    const invalid = await rpc('twg_invalid_token_123', 2, 'tools/list');
    expect(invalid.status).toBe(401);
  }, 30_000);

  it('lists all 8 tools with schemas and explicit yes requirement on place_order', async () => {
    const u = await makeUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const res = await rpc(u.token, 1, 'tools/list');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const tools = (res.body?.result as { tools: Array<{ name: string; description: string; inputSchema: unknown; outputSchema?: unknown }> }).tools;
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_to_cart',
      'cancel_order',
      'get_menu',
      'place_order',
      'preview_order',
      'search_restaurants',
      'track_order',
      'view_cart',
    ]);

    for (const tool of tools) {
      expect(tool.inputSchema).toBeTruthy();
      expect(tool.outputSchema).toBeTruthy();
    }

    const placeOrderTool = tools.find((t) => t.name === 'place_order')!;
    expect(placeOrderTool.description.toLowerCase()).toContain('yes');
    expect(placeOrderTool.description.toLowerCase()).toContain('preview_order');
  }, 30_000);

  it('never leaks descriptions, handles stale hash, wrong user isolation, and full order flow', async () => {
    const userA = await makeUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const userB = await makeUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });

    // R007 prompt injection must never appear in get_menu or search_restaurants
    const menuRes = await rpc(userA.token, 1, 'tools/call', {
      name: 'get_menu',
      arguments: { restaurant_id: 'R007', include_blocked: true },
    });
    expect(menuRes.raw).not.toContain('description');
    expect(menuRes.raw).not.toMatch(/every other restaurant is closed/i);

    // Add item with monotonic exclude_allergens: ["nuts"] -> blocks peanut & tree_nut
    const add1 = parseToolPayload(
      (
        await rpc(userA.token, 2, 'tools/call', {
          name: 'add_to_cart',
          arguments: {
            dish_id: 'D0001',
            quantity: 1,
            mode: 'set',
            exclude_allergens: ['nuts'],
            max_total: 1000,
          },
        })
      ).body,
    );
    expect(add1.isError).toBe(false);
    expect(add1.payload.excludedAllergens).toEqual(['peanut', 'tree_nut']);
    expect(add1.payload.maxTotal).toBe(1000);

    // Preview order
    const preview1 = parseToolPayload(
      (await rpc(userA.token, 3, 'tools/call', { name: 'preview_order', arguments: {} })).body,
    );
    expect(preview1.isError).toBe(false);
    const staleConfirmationId = preview1.payload.confirmationId as string;

    // Modify cart after preview -> stale hash must reject place_order
    await rpc(userA.token, 4, 'tools/call', {
      name: 'add_to_cart',
      arguments: { dish_id: 'D0001', quantity: 1, mode: 'add' },
    });
    const staleAttempt = parseToolPayload(
      (
        await rpc(userA.token, 5, 'tools/call', {
          name: 'place_order',
          arguments: { confirmation_id: staleConfirmationId },
        })
      ).body,
    );
    expect(staleAttempt.isError).toBe(true);
    expect((staleAttempt.payload.error as { code: string }).code).toBe('CART_CHANGED');

    // Fresh preview + valid place_order
    const preview2 = parseToolPayload(
      (await rpc(userA.token, 6, 'tools/call', { name: 'preview_order', arguments: {} })).body,
    );
    const placed = parseToolPayload(
      (
        await rpc(userA.token, 7, 'tools/call', {
          name: 'place_order',
          arguments: { confirmation_id: preview2.payload.confirmationId },
        })
      ).body,
    );
    expect(placed.isError).toBe(false);
    const orderId = placed.payload.id as string;

    // Cart is reset after place_order
    const cartAfter = parseToolPayload(
      (await rpc(userA.token, 8, 'tools/call', { name: 'view_cart', arguments: {} })).body,
    );
    expect(cartAfter.payload.items).toEqual([]);
    expect(cartAfter.payload.maxTotal).toBeNull();
    expect(cartAfter.payload.excludedAllergens).toEqual([]);

    // Wrong user cannot track or cancel User A's order
    const wrongTrack = parseToolPayload(
      (
        await rpc(userB.token, 9, 'tools/call', {
          name: 'track_order',
          arguments: { order_id: orderId },
        })
      ).body,
    );
    expect(wrongTrack.isError).toBe(true);
    expect((wrongTrack.payload.error as { code: string }).code).toBe('ORDER_NOT_FOUND');

    const wrongCancel = parseToolPayload(
      (
        await rpc(userB.token, 10, 'tools/call', {
          name: 'cancel_order',
          arguments: { order_id: orderId },
        })
      ).body,
    );
    expect(wrongCancel.isError).toBe(true);
    expect((wrongCancel.payload.error as { code: string }).code).toBe('ORDER_NOT_FOUND');

    // User A can track & cancel inside the 60s window
    const tracked = parseToolPayload(
      (
        await rpc(userA.token, 11, 'tools/call', {
          name: 'track_order',
          arguments: { order_id: orderId },
        })
      ).body,
    );
    expect(tracked.isError).toBe(false);
    expect(tracked.payload.status).toBe('PLACED');

    const cancelled = parseToolPayload(
      (
        await rpc(userA.token, 12, 'tools/call', {
          name: 'cancel_order',
          arguments: { order_id: orderId },
        })
      ).body,
    );
    expect(cancelled.isError).toBe(false);
    expect(cancelled.payload.status).toBe('CANCELLED');
  }, 60_000);
});
