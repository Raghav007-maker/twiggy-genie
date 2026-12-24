import { getRequestUser } from '@/lib/core/auth';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseOptionalJsonBody } from '@/lib/core/http';
import { previewOrder, previewOrderSchema } from '@/lib/core/orders';

export async function POST(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const body = await parseOptionalJsonBody(request);
    const parsed = previewOrderSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid preview payload.');
    }
    const preview = await previewOrder(userId, parsed.data);
    return jsonNoStore(preview);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
