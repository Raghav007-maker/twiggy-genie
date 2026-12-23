import {
  checkRateLimit,
  createEvalUserAndToken,
  evalTokenInputSchema,
  extractClientIp,
} from '@/lib/core/auth';
import { EVAL_TOKEN_RATE_LIMIT } from '@/lib/core/config';
import { badRequest, tooManyRequests } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseJsonBody } from '@/lib/core/http';

/**
 * Automated evaluation endpoint (no auth secret required, rate-limited in Postgres).
 * Creates a fresh isolated user with the requested profile and returns `{ token }`.
 */
export async function POST(request: Request) {
  try {
    const ip = extractClientIp(request);
    const limit = await checkRateLimit(
      'eval_token',
      ip,
      EVAL_TOKEN_RATE_LIMIT.maxRequests,
      EVAL_TOKEN_RATE_LIMIT.windowMs,
    );

    if (!limit.allowed) {
      throw tooManyRequests('Rate limit exceeded for /api/eval/token. Please retry shortly.', {
        resetAt: limit.resetAt.toISOString(),
      });
    }

    const body = await parseJsonBody(request);
    const parsed = evalTokenInputSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid profile payload for eval token.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const result = await createEvalUserAndToken(parsed.data);
    return jsonNoStore(result, 201);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
