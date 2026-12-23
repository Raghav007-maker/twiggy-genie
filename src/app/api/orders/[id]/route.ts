import { getRequestUser } from '@/lib/core/auth';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';
import { trackOrder } from '@/lib/core/orders';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await getRequestUser(request);
    const { id } = await context.params;
    const order = await trackOrder(userId, id);
    return jsonNoStore(order);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
