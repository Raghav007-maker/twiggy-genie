import { z } from 'zod';
import { getRequestUser, listUserTokens, mintUserToken } from '@/lib/core/auth';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseOptionalJsonBody } from '@/lib/core/http';

const mintTokenSchema = z.object({
  label: z.string().trim().min(1).max(80).default('default'),
});

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const tokens = await listUserTokens(userId);
    return jsonNoStore({ tokens });
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

export async function POST(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const body = await parseOptionalJsonBody(request);
    const parsed = mintTokenSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid token label.');
    }
    const created = await mintUserToken(userId, parsed.data.label);
    return jsonNoStore(created, 201);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
