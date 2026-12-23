import { getRequestUser } from '@/lib/core/auth';
import { clearCart, viewCart } from '@/lib/core/cart';
import { unauthorized } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const sp = new URL(request.url).searchParams;
    const addressId = sp.get('addressId') ?? undefined;
    const cart = await viewCart(userId, { addressId });
    return jsonNoStore(cart);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

/**
 * UI "Clear cart" endpoint: resets items, restaurant_id, excluded_allergens, and max_total.
 * Requires a browser session cookie so external Bearer clients cannot wipe user limits.
 */
export async function DELETE(request: Request) {
  try {
    const { userId, authType } = await getRequestUser(request);
    if (authType !== 'session') {
      throw unauthorized('Clearing all cart limits is only allowed from the web app session.');
    }
    const cart = await clearCart(userId);
    return jsonNoStore(cart);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
