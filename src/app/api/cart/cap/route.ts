import { getRequestUser } from '@/lib/core/auth';
import { raiseCartCapSchema, updateCartMaxTotalFromUi } from '@/lib/core/cart';
import { badRequest, unauthorized } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseJsonBody } from '@/lib/core/http';

/**
 * UI-only endpoint to raise or clear the cart's `max_total` cap.
 * Requires a browser session cookie (never callable with an MCP Bearer token).
 */
export async function PATCH(request: Request) {
  try {
    const { userId, authType } = await getRequestUser(request);
    if (authType !== 'session') {
      throw unauthorized('Raising the cart cap is only allowed from the web app session.');
    }

    const body = await parseJsonBody(request);
    const parsed = raiseCartCapSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid maxTotal value.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const cart = await updateCartMaxTotalFromUi(userId, parsed.data.maxTotal);
    return jsonNoStore(cart);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
