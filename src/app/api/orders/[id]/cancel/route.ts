import { getRequestUser } from '@/lib/core/auth';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';
import { cancelOrder } from '@/lib/core/orders';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await getRequestUser(request);
    const { id } = await context.params;
    const order = await cancelOrder(userId, id);
    return jsonNoStore(order);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
