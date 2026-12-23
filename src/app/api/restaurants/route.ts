import { getRequestUser } from '@/lib/core/auth';
import { searchRestaurants, searchRestaurantsSchema } from '@/lib/core/catalogue';
import { badRequest } from '@/lib/core/errors';
import { errorJsonNoStore, jsonNoStore } from '@/lib/core/http';

function parseOptionalInt(value: string | null): number | undefined {
  if (value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function parseOptionalFloat(value: string | null): number | undefined {
  if (value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const url = new URL(request.url);
    const sp = url.searchParams;

    const excludeAllergensRaw = sp.get('excludeAllergens');
    const excludeAllergens = excludeAllergensRaw
      ? excludeAllergensRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    const parsed = searchRestaurantsSchema.safeParse({
      query: sp.get('q') ?? undefined,
      cuisine: sp.get('cuisine') ?? undefined,
      city: sp.get('city') ?? undefined,
      maxPrice: parseOptionalInt(sp.get('maxPrice')),
      minRating: parseOptionalFloat(sp.get('minRating')),
      maxEtaMinutes: parseOptionalInt(sp.get('maxEta')),
      spiceMin: parseOptionalInt(sp.get('spiceMin')),
      spiceMax: parseOptionalInt(sp.get('spiceMax')),
      category: sp.get('category') ?? undefined,
      excludeAllergens,
      includeClosed: sp.get('includeClosed') === 'true' ? true : undefined,
      limit: parseOptionalInt(sp.get('limit')) ?? 15,
      dishesPerRestaurant: parseOptionalInt(sp.get('dishesPerRestaurant')) ?? 8,
    });

    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid search query parameters.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const result = await searchRestaurants(userId, parsed.data);
    return jsonNoStore(result);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
