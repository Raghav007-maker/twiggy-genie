import { getRequestUser } from '@/lib/core/auth';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore, parseJsonBody } from '@/lib/core/http';
import {
  getUserProfileAndAddress,
  updateProfileSchema,
  updateUserProfile,
} from '@/lib/core/profile';

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const data = await getUserProfileAndAddress(userId);
    return jsonNoStore(data);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

export async function PUT(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const body = await parseJsonBody(request);
    const parsed = updateProfileSchema.safeParse(body);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid profile update payload.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const updated = await updateUserProfile(userId, parsed.data);
    return jsonNoStore(updated);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}

export const PATCH = PUT;
