import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getAuth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import {
  addresses,
  apiTokens,
  carts,
  cityCentroids,
  profiles,
  rateLimits,
  user,
} from '@/lib/db/schema';
import { DIET_VALUES } from './categories';
import { badRequest, conflict, forbidden, notFound, unauthorized } from './errors';
import { normalizeAllergens } from './rules';

export const evalTokenInputSchema = z.object({
  diet: z.enum(DIET_VALUES),
  allergens: z.array(z.string().min(1).max(60)).max(30).default([]),
  city: z.string().trim().min(1).max(60),
  budget: z.number().int().positive().max(1_000_000).optional(),
});

export type EvalTokenInput = z.infer<typeof evalTokenInputSchema>;

/** Generates a high-entropy Bearer token and its SHA-256 hash. Raw token is never stored. */
export function generateApiToken(): { raw: string; hash: string } {
  const raw = `twg_${crypto.randomBytes(24).toString('base64url')}`;
  return { raw, hash: hashApiToken(raw) };
}

export function hashApiToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

/**
 * Extracts client IP on Vercel: prefers `x-vercel-forwarded-for`, then `x-real-ip`.
 * Never trusts spoofable `x-forwarded-for`.
 */
export function extractClientIp(request: Request): string {
  const vercelForwarded = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwarded) {
    const first = vercelForwarded.split(',')[0]?.trim();
    if (first) return first.slice(0, 80);
  }
  const realIp = request.headers.get('x-real-ip')?.trim();
  return realIp ? realIp.slice(0, 80) : 'unknown';
}

function getAllowedOrigins(request: Request): Set<string> {
  const origins = new Set<string>();
  try {
    origins.add(new URL(request.url).origin);
  } catch {
    // ignore malformed URL
  }
  for (const envUrl of [process.env.BETTER_AUTH_URL, process.env.NEXT_PUBLIC_APP_URL]) {
    if (!envUrl) continue;
    try {
      origins.add(new URL(envUrl).origin);
    } catch {
      // ignore malformed env URL
    }
  }
  return origins;
}

/**
 * Enforces same-origin CSRF protection ONLY for cookie-authenticated non-GET requests.
 * Never applied to `/api/auth/*`, Bearer-token requests, or `POST /api/eval/token`.
 */
export function assertSameOrigin(request: Request): void {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return;
  }

  const allowed = getAllowedOrigins(request);
  const originHeader = request.headers.get('origin');
  if (originHeader) {
    let parsedOrigin: string | null = null;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      parsedOrigin = null;
    }
    if (!parsedOrigin || !allowed.has(parsedOrigin)) {
      throw forbidden('CSRF_ORIGIN_MISMATCH', 'Cross-origin cookie request blocked.');
    }
    return;
  }

  const refererHeader = request.headers.get('referer');
  if (refererHeader) {
    let refererOrigin: string | null = null;
    try {
      refererOrigin = new URL(refererHeader).origin;
    } catch {
      refererOrigin = null;
    }
    if (!refererOrigin || !allowed.has(refererOrigin)) {
      throw forbidden('CSRF_ORIGIN_MISMATCH', 'Cross-origin cookie request blocked.');
    }
    return;
  }

  throw forbidden('CSRF_ORIGIN_MISSING', 'Origin header required for cookie-authenticated mutations.');
}

/**
 * Simple Postgres-backed fixed-window rate limiter safe across serverless instances.
 */
export async function checkRateLimit(
  namespace: string,
  identifier: string,
  maxRequests: number,
  windowMs: number,
  now: Date = new Date(),
): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> {
  const windowBucket = Math.floor(now.getTime() / windowMs);
  const windowStart = new Date(windowBucket * windowMs);
  const resetAt = new Date((windowBucket + 1) * windowMs);
  const key = `${namespace}:${identifier}:${windowBucket}`;

  const db = getDb();
  const [row] = await db
    .insert(rateLimits)
    .values({
      key,
      count: 1,
      windowStart,
      expiresAt: resetAt,
    })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`${rateLimits.count} + 1`,
      },
    })
    .returning({ count: rateLimits.count });

  const count = row?.count ?? 1;

  // Opportunistically prune expired rate-limit buckets (best-effort, never blocks request).
  void db
    .delete(rateLimits)
    .where(lt(rateLimits.expiresAt, now))
    .catch(() => undefined);

  return {
    allowed: count <= maxRequests,
    remaining: Math.max(0, maxRequests - count),
    resetAt,
  };
}

/**
 * Creates a fresh isolated eval user, profile, city-centroid address, empty cart,
 * and hashed MCP Bearer token in one transaction.
 */
export async function createEvalUserAndToken(input: EvalTokenInput) {
  const parsed = evalTokenInputSchema.parse(input);
  const normalizedAllergens = normalizeAllergens(parsed.allergens);
  const db = getDb();

  const [centroid] = await db
    .select({
      city: cityCentroids.city,
      lat: cityCentroids.lat,
      lng: cityCentroids.lng,
    })
    .from(cityCentroids)
    .where(sql`LOWER(${cityCentroids.city}) = LOWER(${parsed.city})`)
    .limit(1);

  if (!centroid) {
    throw badRequest(
      'UNKNOWN_CITY',
      `Unsupported city "${parsed.city}". Choose one of the 6 Twiggy cities.`,
    );
  }

  const userId = `usr_eval_${crypto.randomUUID()}`;
  const addressId = `addr_${crypto.randomUUID()}`;
  const cartId = `cart_${crypto.randomUUID()}`;
  const tokenId = `tok_${crypto.randomUUID()}`;
  const { raw: token, hash: tokenHash } = generateApiToken();

  await db.transaction(async (tx) => {
    await tx.insert(user).values({
      id: userId,
      name: `Eval User (${centroid.city})`,
      email: `${userId}@eval.twiggy.local`,
      emailVerified: true,
    });

    await tx.insert(profiles).values({
      userId,
      diet: parsed.diet,
      allergens: normalizedAllergens,
      city: centroid.city,
      budget: parsed.budget ?? null,
      isEval: true,
    });

    await tx.insert(addresses).values({
      id: addressId,
      userId,
      label: 'Default',
      city: centroid.city,
      line1: `${centroid.city} Central (city centroid)`,
      lat: centroid.lat,
      lng: centroid.lng,
      isDefault: true,
    });

    await tx.insert(carts).values({
      id: cartId,
      userId,
      restaurantId: null,
      version: 1,
      excludedAllergens: [],
      maxTotal: null,
    });

    await tx.insert(apiTokens).values({
      id: tokenId,
      userId,
      tokenHash,
      label: 'eval-token',
    });
  });

  return {
    token,
    userId,
    profile: {
      diet: parsed.diet,
      allergens: normalizedAllergens,
      city: centroid.city,
      budget: parsed.budget ?? null,
    },
    address: {
      id: addressId,
      city: centroid.city,
      lat: centroid.lat,
      lng: centroid.lng,
    },
  };
}

/** Authenticates an `Authorization: Bearer <token>` header against hashed `api_tokens`. */
export async function authenticateBearerToken(authHeader: string | null): Promise<{ userId: string }> {
  const raw = extractBearerToken(authHeader);
  if (!raw) {
    throw unauthorized('Missing Bearer token');
  }
  const hash = hashApiToken(raw);
  const db = getDb();

  const now = new Date();
  const [row] = await db
    .select({ id: apiTokens.id, userId: apiTokens.userId })
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.tokenHash, hash),
        isNull(apiTokens.revokedAt),
        or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
      ),
    )
    .limit(1);

  if (!row) {
    throw unauthorized('Invalid, expired, or revoked Bearer token');
  }

  // Best-effort timestamp update and expired token cleanup; never fail auth if update races.
  void db
    .update(apiTokens)
    .set({ lastUsedAt: now })
    .where(eq(apiTokens.id, row.id))
    .catch(() => undefined);
  void db
    .delete(apiTokens)
    .where(lt(apiTokens.expiresAt, now))
    .catch(() => undefined);

  return { userId: row.userId };
}

/**
 * Resolves the authenticated user from either `Authorization: Bearer <token>`
 * or a Better Auth session cookie. Throws 401 when neither is valid.
 */
export async function getRequestUser(request: Request): Promise<{ userId: string; authType: 'bearer' | 'session' }> {
  const authHeader = request.headers.get('authorization');
  if (authHeader) {
    const { userId } = await authenticateBearerToken(authHeader);
    return { userId, authType: 'bearer' };
  }

  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user?.id) {
    throw unauthorized();
  }
  assertSameOrigin(request);
  return { userId: session.user.id, authType: 'session' };
}

/** Mints a new Bearer token for an authenticated user (never returns hashes). */
export async function mintUserToken(userId: string, label = 'default', expiresAt?: Date) {
  const id = `tok_${crypto.randomUUID()}`;
  const { raw: token, hash: tokenHash } = generateApiToken();
  const db = getDb();
  await db
    .insert(apiTokens)
    .values({ id, userId, tokenHash, label: label.slice(0, 80), expiresAt: expiresAt ?? null });
  return { id, label, token };
}

/** Deletes an ephemeral per-request token owned by `userId`. */
export async function deleteUserTokenById(userId: string, tokenId: string) {
  const db = getDb();
  await db
    .delete(apiTokens)
    .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)));
}

/** Revokes a Bearer token owned by `userId`. Returns 404 for missing or foreign token IDs. */
export async function revokeUserToken(userId: string, tokenId: string) {
  const db = getDb();
  const now = new Date();
  const [updated] = await db
    .update(apiTokens)
    .set({ revokedAt: now })
    .where(
      and(
        eq(apiTokens.id, tokenId),
        eq(apiTokens.userId, userId),
        isNull(apiTokens.revokedAt),
      ),
    )
    .returning({ id: apiTokens.id, revokedAt: apiTokens.revokedAt });

  if (!updated) {
    const [existing] = await db
      .select({ id: apiTokens.id, revokedAt: apiTokens.revokedAt })
      .from(apiTokens)
      .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
      .limit(1);

    if (!existing) {
      throw notFound('TOKEN_NOT_FOUND', 'Token not found.');
    }
    throw conflict('ALREADY_REVOKED', 'Token is already revoked.');
  }

  return {
    id: updated.id,
    revoked: true,
    revokedAt: updated.revokedAt?.toISOString() ?? now.toISOString(),
  };
}

/** Lists active/revoked token metadata for a user without exposing token values or hashes. */
export async function listUserTokens(userId: string) {
  const db = getDb();
  return db
    .select({
      id: apiTokens.id,
      label: apiTokens.label,
      lastUsedAt: apiTokens.lastUsedAt,
      revokedAt: apiTokens.revokedAt,
      createdAt: apiTokens.createdAt,
    })
    .from(apiTokens)
    .where(eq(apiTokens.userId, userId))
    .orderBy(desc(apiTokens.createdAt));
}
