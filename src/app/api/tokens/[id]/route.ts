import { z } from 'zod';
import { getRequestUser, revokeUserToken } from '@/lib/core/auth';
import { badRequest, unauthorized } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';

const tokenIdSchema = z.string().trim().min(1).max(120);

/**
 * UI-only endpoint to revoke an MCP Bearer token owned by the signed-in user.
 * Requires a browser session cookie (never callable with a Bearer token).
 */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { userId, authType } = await getRequestUser(request);
    if (authType !== 'session') {
      throw unauthorized('Revoking tokens is only allowed from the web app session.');
    }

    const { id } = await context.params;
    const parsed = tokenIdSchema.safeParse(id);
    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid token id.');
    }

    const result = await revokeUserToken(userId, parsed.data);
    return jsonNoStore(result);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
