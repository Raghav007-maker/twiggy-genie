import { getRequestUser } from '@/lib/core/auth';
import { getMenu, getMenuFiltersSchema } from '@/lib/core/catalogue';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';

function parseOptionalInt(value: string | null): number | undefined {
  if (value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await getRequestUser(request);
    const { id } = await context.params;
    const sp = new URL(request.url).searchParams;

    const excludeAllergensRaw = sp.get('excludeAllergens');
    const excludeAllergens = excludeAllergensRaw
      ? excludeAllergensRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    const parsed = getMenuFiltersSchema.safeParse({
      query: sp.get('q') ?? undefined,
      maxPrice: parseOptionalInt(sp.get('maxPrice')),
      spiceMin: parseOptionalInt(sp.get('spiceMin')),
      spiceMax: parseOptionalInt(sp.get('spiceMax')),
      category: sp.get('category') ?? undefined,
      excludeAllergens,
      includeBlocked: sp.get('includeBlocked') === 'true',
    });

    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid menu filter parameters.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const result = await getMenu(userId, id, parsed.data);
    return jsonNoStore(result);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
