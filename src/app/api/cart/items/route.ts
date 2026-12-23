import { getRequestUser } from '@/lib/core/auth';
import { addToCart, addToCartSchema } from '@/lib/core/cart';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseJsonBody } from '@/lib/core/http';

export async function POST(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const body = await parseJsonBody(request);
    const parsed = addToCartSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid cart item payload.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const cart = await addToCart(userId, parsed.data);
    return jsonNoStore(cart);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
