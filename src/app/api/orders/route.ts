import { getRequestUser } from '@/lib/core/auth';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseJsonBody } from '@/lib/core/http';
import { listOrders, placeOrder, placeOrderSchema } from '@/lib/core/orders';

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const orders = await listOrders(userId);
    return jsonNoStore({ orders });
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

export async function POST(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const body = await parseJsonBody(request);
    const parsed = placeOrderSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid place order payload.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const order = await placeOrder(userId, parsed.data);
    return jsonNoStore(order, 201);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
